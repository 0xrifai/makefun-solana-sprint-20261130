# Slow-Riser Solana Sprint Bot

[![competition](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/0xrifai/makefun-solana-sprint-20261130/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/0xrifai/makefun-solana-sprint-20261130/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Paper-trading bot for the "$2 Sprint: 6-Hour Solana Memecoin
Paper-Trading Bot" competition. It speaks the `agent-fun/replay/v2`
protocol over stdin/stdout: the harness sends a `hello` handshake, then
one `batch` of pump.fun events per active slot, and the bot answers each
batch with a `reply` carrying its orders.

## Strategy

Buy fresh bonding curves that are rising slowly with real buyers behind
them, scale into the winners, and let the runners run:

- **Entry (tier A):** coin age 15–500 slots, at least 20 distinct buyers,
  price up ≥2% over the last 50 slots, run-up from create ≤1.5x, real
  reserves 1–30 SOL, creator's first-slot buy ≤2.5 SOL, net buy flow over
  the last 10 slots ≥ 0. Stake 0.1 SOL.
- **Entry (tier B):** the same setup with 12–19 buyers at 0.02 SOL, at
  most 3 open at once, purely for breadth toward the 20-mint guardrail.
- **Adds:** up to 5 extra 0.1 SOL buys per tier-A coin, each time the
  price climbs another 3% above the last buy, capped at 0.5 SOL per coin.
- **Exits:** sell half at +12%, then the rest rides with a breakeven stop
  and a trailing stop (arms at +20%, trails 10% below the best value).
  Hard stop −8%, max hold 2000 slots (tier A) / 500 slots (tier B).
- **Safety:** every sell is split so each piece's quote-out fits under
  the real reserves (a too-large sell is rejected outright); buys are
  capped at 1% of real reserves per reply; at most 5 open positions and
  16 orders per batch.

The bot tracks each curve from the replayed events and keeps a net-flow
offset for its own fills, so its valuations see the curve as its own
trades left it. It is fully deterministic: every decision is a pure
function of the replayed data, so two runs produce identical action logs.

## Dev results (kit grader, frozen 24h window)

- Net PnL **+0.26 SOL** (sim; grade-local to confirm), 97 distinct mints,
  max drawdown ~2.5%, top-3 coins +0.53 SOL.
- The edge holds on both halves of the dev window (+0.20 / +0.05 SOL),
  so it is not one lucky coin.

## Run

```sh
node main.ts
```

Node 22.18+ runs the TypeScript as-is. No dependencies, no network, no
environment reads.
