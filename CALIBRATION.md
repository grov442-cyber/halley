# Calibration report

Updated 2026-12-29 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(264 memo commits so far, 33176 forecasts, [latest](https://explorer.solana.com/tx/5bwdBXm69mw5tM6FjPU9q1UaweLB378T6VXP6eZWiM5kppf28EHwsSMpoXAgmS3pQbFMz5GfJVcL2Fx9kLr854MZ?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 4557 | 0.1% | 0.2% | 0.1% to 0.4% | said too little |
| 2% to 5% | 290 | 3.3% | 3.4% | 2.1% to 5.7% | in range |
| 5% to 10% | 300 | 7.4% | 3.7% | 2.3% to 5.9% | said too much |
| 10% to 20% | 406 | 14.6% | 13.1% | 10.5% to 16.1% | in range |
| 20% to 35% | 428 | 27.4% | 21.7% | 18.6% to 25.2% | said too much |
| 35% to 50% | 390 | 42.7% | 38.5% | 34.5% to 42.6% | said too much |
| 50% to 70% | 515 | 59.8% | 55.3% | 51.7% to 58.9% | said too much |
| 70% to 100% | 279 | 78.2% | 73.1% | 68.5% to 77.2% | said too much |

All of them: 7165 forecasts, Brier 0.0596 against 0.0612 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 50.8% of cases, those under 5% in 0.41%; AUC 0.943 on 7165 positions.

### Every number at 30% or more, with its commit

1180 forecasts at 30%+. 1109 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 71 are left out because the trader acted in those minutes.
Of those that count, 1034 are settled. Halley said 55.0% on average; the liquidation price was touched in
49.5%. The venue liquidated 266 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 2516 | 0.3% | 2.1% | 1.6% to 2.6% | said too little |
| 2% to 5% | 792 | 3.4% | 2.5% | 1.8% to 3.6% | in range |
| 5% to 10% | 724 | 7.2% | 13.0% | 11.1% to 15.2% | said too little |
| 10% to 20% | 1044 | 14.2% | 6.4% | 5.3% to 7.8% | said too much |
| 20% to 35% | 1428 | 27.7% | 20.2% | 18.5% to 22.0% | said too much |
| 35% to 50% | 1300 | 41.8% | 31.3% | 29.2% to 33.5% | said too much |
| 50% to 70% | 1116 | 60.9% | 53.9% | 51.5% to 56.4% | said too much |
| 70% to 100% | 488 | 73.6% | 67.4% | 63.8% to 70.8% | said too much |

All of them: 9408 forecasts, Brier 0.1204 against 0.1144 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 28 rounds, Brier 0.0539 raw, 0.0538 recalibrated on checks it never saw.
- Price levels: on (platt). Brier 0.1204 raw, 0.1173 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
