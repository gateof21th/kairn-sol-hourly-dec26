[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/gateof21th/kairn-sol-hourly-dec26/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/gateof21th/kairn-sol-hourly-dec26/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

# kairn-sol-hourly-dec26

A defensive, deterministic TypeScript trading bot for the make.fun
bars-replay/v1 hourly Solana sprint (FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF). Cash is the default position; exposure has to be earned by
confirmed momentum.

## Strategy

- **Breadth-scaled exposure.** Gross target depends on how many symbols
  have a positive 6-hour return: under 3 of 7 means 0% (stay in cash),
  rising through 35% / 55% / 75% to a 90% cap at 6 of 7 or better. A
  non-positive median 6h return halves the target.
- **Confirmed momentum only.** Candidates need a volatility-normalised
  momentum score (blend of 3h/6h/12h returns) above 0.5, a close above
  EMA12, no 3h rollover, hourly volatility at most 4%, and no >8% range
  bar just printed. The top 3 by score get capital, inverse-volatility
  weighted, hard-capped at 25% of equity per symbol (the kit cap).
- **Exits every bar, entries every 6.** A position exits on a -6% hard
  stop vs cost, a trailing stop of max(4%, 3x hourly vol) off its peak
  close, or a soft exit where momentum and trend agree the move is over
  (score below -0.5 and close under 99% of EMA12). Re-entry is blocked
  for 12 bars after an exit. Rebalances under 2.5% of equity are skipped
  so 15bps-per-side friction is never paid for noise, and buys that would
  pay over 40bps of pool price impact are skipped outright.
- **Guardrail floor.** The kit requires at least 8 trades. If breadth
  never confirms and the bot is deep into the window with almost no
  fills, it takes small probe positions (12% gross, 3% in a broad crash)
  in the least-bad names instead of failing the minimum on pristine cash.
- **Deterministic.** No clock, no randomness, no network, sorted
  iteration; two runs produce byte-identical replies.

No shorts, no leverage, nothing beyond the kit's caps.

## Run it

The bot speaks the bars-replay/v1 protocol on stdin/stdout via the
vendored shim in `vendor/makefun-bars.ts`:

```sh
node main.ts   # reads hello/batch JSON lines, writes reply lines
```

Synthetic protocol tests (flat, uptrend, crash, gaps, warm-up,
determinism):

```sh
node tests/synthetic.mjs
```

With the competition kit unpacked beside this repo, grade locally on the
dev window:

```sh
cd ../kit && node cli/makefun.mjs grade-local --kit . --bot ../repo --driver process
```

## Local check

On the kit's dev window (136 hourly bars, `--driver process`) the bot
finished both executions byte-identically, met every guardrail
(20 trades, 3.9% max drawdown, 0 rejected orders), and netted
-386.65 USDC on 10,000 USDC capital in a falling dev market — the
breadth gate kept average exposure near 44% instead of fully invested.
That is a sanity check, not a promise: the final window is built after
entries close and no parameter here was tuned to the dev bars beyond
cutting obvious churn (fees fell from 121 to 51 USDC when rebalancing
slowed from every 3 bars to every 6).

## Layout

- `main.ts` — the strategy (entrypoint the grader runs)
- `vendor/makefun-bars.ts` — the kit's bars-replay/v1 shim, unmodified
- `tests/synthetic.mjs` — synthetic-bar protocol tests
