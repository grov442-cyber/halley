# Calibration report

Updated 2026-12-30 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(274 memo commits so far, 34858 forecasts, [latest](https://explorer.solana.com/tx/3GrWofcCzRkpsdHhFHoAKWGNv7cboUYRBYEqBEZ52uW5gCzBgcXSyn16VFPvpQq27WT9mhXY6HngQQam2e41Yp9i?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 4864 | 0.1% | 0.2% | 0.1% to 0.3% | said too little |
| 2% to 5% | 309 | 3.3% | 3.2% | 1.9% to 5.3% | in range |
| 5% to 10% | 323 | 7.3% | 3.4% | 2.1% to 5.5% | said too much |
| 10% to 20% | 440 | 14.7% | 12.0% | 9.7% to 14.8% | in range |
| 20% to 35% | 457 | 27.5% | 20.4% | 17.4% to 23.6% | said too much |
| 35% to 50% | 415 | 42.7% | 36.6% | 32.8% to 40.6% | said too much |
| 50% to 70% | 548 | 59.8% | 53.3% | 49.8% to 56.8% | said too much |
| 70% to 100% | 284 | 78.1% | 72.9% | 68.3% to 77.0% | said too much |

All of them: 7640 forecasts, Brier 0.0585 against 0.0599 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 48.9% of cases, those under 5% in 0.39%; AUC 0.943 on 7640 positions.

### Every number at 30% or more, with its commit

1260 forecasts at 30%+. 1189 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 71 are left out because the trader acted in those minutes.
Of those that count, 1109 are settled. Halley said 54.7% on average; the liquidation price was touched in
47.2%. The venue liquidated 273 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 2648 | 0.3% | 2.0% | 1.6% to 2.5% | said too little |
| 2% to 5% | 840 | 3.4% | 2.7% | 2.0% to 3.8% | in range |
| 5% to 10% | 764 | 7.2% | 12.4% | 10.6% to 14.5% | said too little |
| 10% to 20% | 1080 | 14.2% | 6.2% | 5.1% to 7.5% | said too much |
| 20% to 35% | 1508 | 27.8% | 20.1% | 18.4% to 21.8% | said too much |
| 35% to 50% | 1360 | 41.8% | 31.3% | 29.2% to 33.4% | said too much |
| 50% to 70% | 1152 | 61.0% | 53.6% | 51.1% to 56.0% | said too much |
| 70% to 100% | 504 | 73.5% | 67.5% | 63.9% to 70.8% | said too much |

All of them: 9856 forecasts, Brier 0.1196 against 0.1141 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 29 rounds, Brier 0.0535 raw, 0.0527 recalibrated on checks it never saw.
- Price levels: on (platt). Brier 0.1197 raw, 0.1174 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
