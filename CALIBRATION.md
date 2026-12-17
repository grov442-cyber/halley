# Calibration report

Updated 2026-12-17 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(140 memo commits so far, 13929 forecasts, [latest](https://explorer.solana.com/tx/jyHHNKmsqpN1mHPDmvz2kLp7C2CfL2QryUXKp16gkCkbANgAda4uUzjzJfM2ZQ5pmwMKFE4ofpEnfQ55DmXJ7cx?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 1309 | 0.1% | 0.3% | 0.1% to 0.7% | said too little |
| 2% to 5% | 87 | 3.2% | 5.7% | 2.8% to 11.3% | in range |
| 5% to 10% | 95 | 7.5% | 5.3% | 2.6% to 10.4% | in range |
| 10% to 20% | 151 | 14.4% | 11.9% | 8.2% to 16.9% | in range |
| 20% to 35% | 163 | 27.8% | 23.3% | 18.3% to 29.2% | in range |
| 35% to 50% | 128 | 43.5% | 38.3% | 31.5% to 45.5% | in range |
| 50% to 70% | 208 | 60.2% | 50.0% | 44.3% to 55.7% | said too much |
| 70% to 100% | 84 | 77.8% | 79.8% | 71.7% to 86.0% | in range |

All of them: 2225 forecasts, Brier 0.0703 against 0.0667 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley does not beat it yet; the gap is in the bins marked above.
Separation: positions Halley put at 30%+ were touched in 49.4% of cases, those under 5% in 0.64%; AUC 0.930 on 2225 positions.

### Every number at 30% or more, with its commit

358 forecasts at 30%+, 358 of them in a Solana commit. Settled: 250. Halley said 56.3% on average;
the liquidation price was touched in 49.6%. The venue liquidated 68: a touch is not always a
liquidation, because traders add margin, cut size or close first.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 1096 | 0.4% | 4.3% | 3.4% to 5.4% | said too little |
| 2% to 5% | 374 | 3.4% | 3.5% | 2.2% to 5.4% | in range |
| 5% to 10% | 338 | 7.3% | 13.3% | 10.6% to 16.6% | said too little |
| 10% to 20% | 496 | 14.3% | 9.1% | 7.2% to 11.4% | said too much |
| 20% to 35% | 614 | 27.3% | 21.8% | 19.2% to 24.7% | said too much |
| 35% to 50% | 562 | 42.1% | 29.7% | 26.6% to 33.0% | said too much |
| 50% to 70% | 566 | 59.9% | 51.6% | 48.1% to 55.0% | said too much |
| 70% to 100% | 210 | 75.2% | 61.4% | 55.8% to 66.8% | said too much |

All of them: 4256 forecasts, Brier 0.1330 against 0.1234 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 9 rounds, Brier 0.0768 raw, 0.0818 recalibrated on checks it never saw.
- Price levels: on (anchor). Brier 0.1330 raw, 0.1231 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
