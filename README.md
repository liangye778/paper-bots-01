# Patient Sniper — paper-bots-01

[![Competition](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/liangye778/paper-bots-01/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/liangye778/paper-bots-01/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

TypeScript paper-trading bot for the make.fun pump.fun replay competition
("Two Dollars, One Replay"). It trades 10 SOL of paper money on replayed
pump.fun chain data, fully deterministically (no clock, no randomness).

## Strategy

- **Patient sniper (main book):** buys at most 0.1 SOL per coin, only when a
  coin is 5–30 slots old, holds 0.3–30 SOL of real reserves, its creator bought
  at most 2.5 SOL and has not sold, at most 2 distinct outside buyers have
  bought in, and outside selling has not outrun outside buying. Exits on
  +15% take-profit, −12% stop-loss, a 10-slot max hold, or a creator sell
  after entry. One buy per mint, never re-buys after an exit.
- **Probe pacing (guardrail insurance):** buys tiny 0.01 SOL tickets, paced
  toward 30 distinct coins over the 6-hour window, selling each probe whole
  on the next batch. This guarantees the 20-distinct-coins round-trip bar
  even when the strict main filter fires rarely, for ~0.0005 SOL per probe.
- **Guardrails:** at most 5 open positions, at most 16 orders per batch,
  no shorts, no leverage.

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
