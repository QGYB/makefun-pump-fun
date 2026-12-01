import type { Bot, OrderInput } from './vendor/agentfun-bot.ts';

const SOL = 1_000_000_000;

export const DEFAULT_PARAMS = {
  stakeSol: 0.32,
  buyShare: 0.62,
  takeProfit: 0.12,
  stopLoss: 0.15,
  holdSlots: 200,
  launchSlots: 700,
  flowSlots: 24,
  minTrades: 3,
  minBuyers: 2,
  minReserve: 18,
  maxRunup: 14,
  minDip: 0.05,
  maxDip: 0.38,
  minNetBuy: 5,
  maxReserve: 82,
  buySlipBps: 450,
  secondaryStakeSol: 0.022,
  secondaryReserve: 7.5,
  secondaryHold: 90,
  secondaryTakeProfit: 0.09,
  secondaryStopLoss: 0.09,
};
export type Params = typeof DEFAULT_PARAMS;

interface Tick {
  slot: number;
  signedSol: number;
  buyer: string | null;
}

interface Launch {
  slot: number;
  initial: number;
  high: number;
  ticks: Tick[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const launches = new Map<string, Launch>();
  const entered = new Set<string>();
  const opened = new Map<string, number>();
  const cooldown = new Map<string, number>();
  const stake = BigInt(Math.round(params.stakeSol * SOL));
  const secondaryStake = BigInt(Math.round(params.secondaryStakeSol * SOL));

  return {
    onBatch(state, batch) {
      const changed = new Set<string>();
      for (const fill of batch.fills) {
        if (fill.side === 'buy' && fill.status === 'filled') {
          entered.add(fill.mint);
          opened.set(fill.mint, fill.slot);
          launches.delete(fill.mint);
          cooldown.delete(fill.mint);
        } else if (fill.side === 'buy') {
          cooldown.set(fill.mint, batch.slot + 5);
        } else if (fill.status === 'filled' && !state.positions.has(fill.mint)) {
          opened.delete(fill.mint);
        }
      }
      for (const event of batch.events) {
        if (event.event === 'CreateEvent') {
          const price = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
          launches.set(event.mint, { slot: event.slot, initial: price, high: price, ticks: [] });
          continue;
        }
        const launch = launches.get(event.mint);
        if (!launch) continue;
        if (event.event === 'CompleteEvent' || event.slot - launch.slot > params.launchSlots) {
          launches.delete(event.mint);
          continue;
        }
        const price = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
        launch.high = Math.max(launch.high, price);
        launch.ticks = launch.ticks.filter(tick => tick.slot > event.slot - params.flowSlots);
        launch.ticks.push({
          slot: event.slot,
          signedSol: Number(event.sol_amount) / SOL * (event.is_buy ? 1 : -1),
          buyer: event.is_buy ? event.user : null,
        });
        changed.add(event.mint);
      }

      const orders: OrderInput[] = [];
      const pending = new Set<string>();
      for (const id of [...state.pending.keys()].sort()) pending.add(state.pending.get(id)!.order.mint);
      const txFee = state.txFeeLamports();
      const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
      const orderLimit = state.hello.caps.max_orders_per_batch;
      for (const mint of [...state.positions.keys()].sort()) {
        if (orders.length === orderLimit) break;
        const position = state.positions.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pending.has(mint)) continue;
        const gross = curve.virtual_quote_reserves * position.token_amount
          / (curve.virtual_token_reserves + position.token_amount);
        if (gross > curve.real_quote_reserves || gross <= txFee) continue;
        const proceeds = gross * BigInt(10_000 - feeBps) / 10_000n - txFee;
        const change = Number(proceeds) / Number(position.cost_lamports + txFee) - 1;
        const age = batch.slot - (opened.get(mint) ?? batch.slot);
        // The reserve floor keeps the normal stake above the smaller position size.
        const small = position.cost_lamports <= secondaryStake;
        const takeProfit = small ? params.secondaryTakeProfit : params.takeProfit;
        const stopLoss = small ? params.secondaryStopLoss : params.stopLoss;
        const holdSlots = small ? params.secondaryHold : params.holdSlots;
        if (change >= takeProfit || change <= -stopLoss || age >= holdSlots) {
          orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
        }
      }

      const candidates: { mint: string; amount: bigint; strength: number }[] = [];
      for (const mint of [...changed].sort()) {
        if (entered.has(mint) || pending.has(mint) || batch.slot < (cooldown.get(mint) ?? 0)) continue;
        const launch = launches.get(mint);
        const curve = state.curves.get(mint);
        if (!launch || !curve || curve.complete || launch.ticks.length < params.minTrades) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        const secondary = reserve < params.minReserve;
        if (reserve > params.maxReserve || (secondary && (secondaryStake === 0n || reserve < params.secondaryReserve))) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const minDip = secondary ? Math.max(params.minDip, 0.10) : params.minDip;
        if (price > launch.initial * (1 + params.maxRunup) || price > launch.high * (1 - minDip)) continue;
        if (price < launch.high * (1 - params.maxDip) || launch.ticks.at(-1)!.buyer === null) continue;

        let buy = 0;
        let sell = 0;
        const buyers = new Set<string>();
        for (const tick of launch.ticks) {
          if (tick.buyer === null) {
            sell -= tick.signedSol;
          } else {
            buy += tick.signedSol;
            buyers.add(tick.buyer);
          }
        }
        const share = buy / (buy + sell);
        const minNetBuy = secondary ? params.minNetBuy * 0.7 : params.minNetBuy;
        if (buyers.size < params.minBuyers || buy < 1 || share < params.buyShare || buy - sell < minNetBuy) continue;
        const cap = state.maxBuyLamports(mint);
        const target = secondary ? secondaryStake : stake;
        const amount = cap < target ? cap : target;
        if (amount < 11_000_000n) continue;
        candidates.push({ mint, amount, strength: (buy - sell) / Math.sqrt(buy + sell) });
      }

      candidates.sort((a, b) => b.strength - a.strength || (a.mint < b.mint ? -1 : 1));
      let room = state.hello.caps.max_open_positions - state.committedPositionCount();
      let cash = state.freeCashLamports();
      for (const { mint, amount } of candidates) {
        if (room <= 0 || orders.length === orderLimit) break;
        if (cash < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: params.buySlipBps });
        cash -= amount + txFee;
        room--;
      }
      return orders;
    },
  };
}
