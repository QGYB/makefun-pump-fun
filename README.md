# Pump.fun launch-flow paper trader

![Competition](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)
![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/QGYB/makefun-pump-fun/rank.svg)
![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/QGYB/makefun-pump-fun/reward.svg)

[Make.fun](https://make.fun)

## Why this strategy works

A new curve must pull back from its observed high before a fresh buy triggers consideration. Recent volume and distinct buyers help identify a recovery. At 18 SOL of real reserves or more, the bot requires 5 SOL of net buying over 24 slots and stakes up to 0.32 SOL. Curves with 7.5 to 18 SOL in reserves require a deeper pullback and receive a much smaller 0.022 SOL stake. Each order respects the 1% reserve cap.

The bot compares estimated net sell proceeds with acquisition cost. The larger position exits at a 12% profit, a 15% loss, or 200 slots after the fill. The smaller position exits at a 9% profit or loss, or after 90 slots.

## Local replay

Run `node tools/backtest.ts <kit-dir>` for the after-fee score, trade counts, rejected orders, and fee sensitivity.

- `node tools/backtest.ts <kit-dir> --sweep` varies the defaults one parameter at a time.
- `node tools/backtest.ts <kit-dir> --windows` starts fresh in four approximately six-hour slices.
- `node tools/backtest.ts <kit-dir> --verify` compares two complete simulator action logs byte for byte.
- `node tools/backtest.ts <kit-dir> --wire | node main.ts | sha256sum` runs the entrypoint on the same wire input and prints its action-log hash for comparison.
