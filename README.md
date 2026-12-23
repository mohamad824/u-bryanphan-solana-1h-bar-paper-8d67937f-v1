# Breadth-Gated Momentum Rotation

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/mohamad824/u-bryanphan-solana-1h-bar-paper-8d67937f-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/mohamad824/u-bryanphan-solana-1h-bar-paper-8d67937f-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic, market-making-free rotation strategy for the Solana 1H bar replay protocol. It holds at most four liquid tokens, sizes them by inverse recent volatility, and stays in cash or a single defensive name when market breadth is weak.

## Approach

Every batch, the strategy updates per-symbol close histories and scores each symbol with a blend of 8h and 24h log returns divided by the stdev of the last 24 hourly log returns (floored). Breadth is the fraction of symbols with a positive 12h return.

- Breadth >= 0.55: target the top four positive-score names, inverse-vol weights capped at 24% of equity, about 96% exposure.
- Breadth 0.40-0.55: same basket at about 60% exposure.
- Breadth < 0.40: hold only the single best name at 25% when its score is strongly positive, otherwise stay in cash.

Rebalances occur every six batches once at least four bars of history exist (earlier, using whatever history is available). Positions outside the target or more than six points overweight are sold; underweight targets are bought. A 4.5% stop-loss versus cost exits a position between rebalances, and an 8% portfolio drawdown from peak sells everything except the strongest name and caps exposure for twelve bars. If fewer than eight exits exist by bar 48, forced rotations add trades. Orders are never emitted while a prior order for that symbol is still pending, buys stay within 98% of cash, and sells use the exact account quantity.

## How it runs

Run the entrypoint with the protocol on stdin/stdout:

```
node main.ts
```

The harness sends one JSON `hello` line followed by newline-delimited `batch` lines. The program replies immediately with exactly one `{"type":"reply","seq":<seq>,"orders":[...]}` line per batch, ignores `hello`/`done` for ordering, and exits cleanly on `done` or EOF. It uses no network, no file paths, and no environment overrides; defaults require no configuration.

## Determinism and correctness

No randomness, no clocks, no network, and no floating-point-dependent ordering: symbols and orders are sorted deterministically, and replies are byte-identical for identical input. Quantities are passed through as the exact account strings, so large scaled integers are not rounded. Pending buys/sells are tracked by deterministic `client_id` and cleared when fills arrive, preventing duplicate exposure. Buys are capped at 24% per symbol and 98% of cash, sells exit full positions, and missing bars freeze a symbol for up to three batches before falling back to its last valid price. Invalid or zero closes are skipped rather than traded. The strategy never shorts, never levers, and does not liquidate on a guessed end; it keeps positions for the harness to value and close.
