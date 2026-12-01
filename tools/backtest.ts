import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import { loadDataset, makeHello, phaseSeed, simulate } from './sim.ts';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { Batch } from '../vendor/agentfun-bot.ts';

const kit = process.argv[2];
if (!kit) throw new Error('Usage: node tools/backtest.ts <kit-dir> [params-json]');

const dataset = loadDataset(kit);
const hello = makeHello(phaseSeed(
  'u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05', 'dev', dataset.sha256,
), dataset.universe);
const argument = process.argv[3];
const params: Params = { ...DEFAULT_PARAMS, ...JSON.parse(argument?.startsWith('--') ? process.argv[4] ?? '{}' : argument ?? '{}') };
const qualifyingCoins = (trips: ReturnType<typeof simulate>['trips']) =>
  new Set(trips.filter(trip => trip.bought >= 10_000_000n && trip.sold >= 10_000_000n)
    .map(trip => trip.mint)).size;
if (argument === '--windows') {
  const first = dataset.batches[0]!.slot;
  const length = Math.ceil((dataset.endSlot - first + 1) / 4);
  for (let index = 0; index < 4; index++) {
    const start = first + index * length;
    const endSlot = Math.min(start + length - 1, dataset.endSlot);
    const members = new Set<string>();
    const batches = [];
    for (const batch of dataset.batches) {
      if (batch.slot < start || batch.slot > endSlot) continue;
      const events = batch.events.filter(event => {
        if (event.event === 'CreateEvent') members.add(event.mint);
        return members.has(event.mint);
      });
      if (events.length) batches.push({ slot: batch.slot, events });
    }
    const result = simulate({ ...dataset, batches, endSlot }, hello, createStrategy(params));
    console.log(JSON.stringify({
      window: index + 1, netSol: Number(result.netPnl) / 1e9,
      trips: result.trips.length, qualifyingCoins: qualifyingCoins(result.trips),
    }));
  }
  process.exit(0);
}
if (argument === '--sweep') {
  const ranges = {
    stakeSol: [0.15, 0.24, 0.40, 0.50],
    buyShare: [0.55, 0.58, 0.66, 0.72],
    takeProfit: [0.08, 0.10, 0.15, 0.20],
    stopLoss: [0.12, 0.14, 0.16, 0.18],
    holdSlots: [60, 100, 150, 300],
    minReserve: [16, 20, 22, 24],
    minDip: [0.035, 0.045, 0.055, 0.07],
    minNetBuy: [3, 4, 4.5, 6],
    flowSlots: [18, 21, 28, 36],
    buySlipBps: [250, 650, 1100],
    secondaryStakeSol: [0.018, 0.020, 0.024, 0.040],
    secondaryReserve: [7, 8, 9, 11],
  };
  const score = (name: string, overrides: Partial<Params>) => {
    const result = simulate(dataset, hello, createStrategy({ ...params, ...overrides }));
    return { name, pnl: Number(result.netPnl) / 1e9, trips: result.trips.length, dd: result.maxDrawdown };
  };
  const profiles: Partial<Params>[] = [];
  if (process.argv[5] === 'nearby') {
    for (const minReserve of [16, 18, 21, 24]) {
      for (const flowSlots of [24, 36]) {
        for (const minNetBuy of [4, 5]) profiles.push({ minReserve, flowSlots, minNetBuy });
      }
    }
  } else {
    for (const [name, values] of Object.entries(ranges)) {
      for (const value of values) profiles.push({ [name]: value });
    }
  }
  const scores = [score('center', {})];
  for (const profile of profiles) scores.push(score(JSON.stringify(profile), profile));
  for (const row of scores.sort((a, b) => b.pnl - a.pnl).slice(0, 16)) console.log(JSON.stringify(row));
  process.exit(0);
}
const run = (options?: Parameters<typeof simulate>[3]) =>
  simulate(dataset, hello, createStrategy(params), options);
const sol = (lamports: bigint) => (Number(lamports) / 1e9).toFixed(6);
const replyLine = (seq: number, orders: unknown) => JSON.stringify({ type: 'reply', seq, orders }) + '\n';
if (argument === '--wire') {
  if (process.stdout.isTTY) throw new Error('Pipe --wire to node main.ts');
  const batches: Batch[] = [];
  const result = run({ onReply(batch) { batches.push(batch); } });
  const write = async (message: unknown) => {
    if (!process.stdout.write(JSON.stringify(message) + '\n')) await once(process.stdout, 'drain');
  };
  await write(hello);
  for (const batch of batches) await write(batch);
  const cash = BigInt(hello.capital.lamports) + result.netPnl;
  await write({ type: 'done', seq: batches.length, account: { cash_lamports: cash.toString(), positions: [] } });
  process.exitCode = 0;
} else if (argument === '--verify') {
  const first: string[] = [];
  let orderCount = 0;
  const a = run({ onReply(batch, orders) {
    first.push(replyLine(batch.seq, orders));
    orderCount += orders.length;
  } });
  const second: string[] = [];
  const b = run({ onReply(batch, orders) {
    second.push(replyLine(batch.seq, orders));
  } });
  const log = Buffer.from(first.join(''));
  if (!log.equals(Buffer.from(second.join(''))) || a.netPnl !== b.netPnl) {
    throw new Error('Independent simulations disagreed');
  }
  console.log(JSON.stringify({
    netSol: sol(a.netPnl), identicalActionBytes: log.length, replies: first.length,
    actionSha256: createHash('sha256').update(log).digest('hex'),
    orders: orderCount,
  }));
}
if (argument !== '--wire' && argument !== '--verify') report();

function report() {
  const actions = createHash('sha256');
  const result = run({ onReply(batch, orders) {
    actions.update(replyLine(batch.seq, orders));
  } });
  const wins = result.trips.filter(trip => trip.pnl > 0n).length;
  const topThree = [...result.perMint.values()].sort((a, b) => a > b ? -1 : a < b ? 1 : 0)
    .slice(0, 3).reduce((total, pnl) => total + pnl, 0n);
  console.log(JSON.stringify({
    netSol: sol(result.netPnl), fills: result.fills, coins: result.mints,
    roundTrips: result.trips.length, wins, winRate: result.trips.length ? wins / result.trips.length : 0,
    drawdown: result.maxDrawdown,
    rejected: result.rejectReasons, failed: result.failed,
    noFailedTxSol: sol(run({ failKey: null }).netPnl),
    doubleFeeSol: sol(run({ feeMultiplier: 2n }).netPnl),
    qualifyingCoins: qualifyingCoins(result.trips),
    topThreeSol: sol(topThree), excludingTopThreeSol: sol(result.netPnl - topThree),
    actionSha256: actions.digest('hex'),
  }));
}
