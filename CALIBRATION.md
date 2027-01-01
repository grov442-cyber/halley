# Calibration report

Updated 2027-01-01 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(296 memo commits so far, 38199 forecasts, [latest](https://explorer.solana.com/tx/5FukLv31xmfYJYr31cznPm9ExvLDaBuZx1DM4ACHUQFL8MiFEhea33fCxvKAskuhnajvcAtWiVsFU8n3QM1274h9?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 5462 | 0.1% | 0.2% | 0.1% to 0.3% | said too little |
| 2% to 5% | 348 | 3.3% | 3.4% | 2.2% to 5.5% | in range |
| 5% to 10% | 362 | 7.3% | 5.0% | 3.4% to 7.2% | said too much |
| 10% to 20% | 489 | 14.7% | 12.3% | 10.0% to 14.9% | in range |
| 20% to 35% | 517 | 27.4% | 21.9% | 19.0% to 25.0% | said too much |
| 35% to 50% | 468 | 42.7% | 36.8% | 33.2% to 40.5% | said too much |
| 50% to 70% | 595 | 59.9% | 53.6% | 50.2% to 57.0% | said too much |
| 70% to 100% | 323 | 78.0% | 72.4% | 68.2% to 76.3% | said too much |

All of them: 8564 forecasts, Brier 0.0591 against 0.0599 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 49.2% of cases, those under 5% in 0.38%; AUC 0.942 on 8564 positions.

### Every number at 30% or more, with its commit

1411 forecasts at 30%+. 1339 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 72 are left out because the trader acted in those minutes.
Of those that count, 1267 are settled. Halley said 54.8% on average; the liquidation price was touched in
47.8%. The venue liquidated 309 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 2896 | 0.3% | 2.1% | 1.7% to 2.6% | said too little |
| 2% to 5% | 924 | 3.4% | 3.1% | 2.3% to 4.2% | in range |
| 5% to 10% | 836 | 7.3% | 12.4% | 10.7% to 14.4% | said too little |
| 10% to 20% | 1168 | 14.2% | 6.3% | 5.2% to 7.5% | said too much |
| 20% to 35% | 1640 | 27.8% | 20.0% | 18.4% to 21.7% | said too much |
| 35% to 50% | 1500 | 41.7% | 30.9% | 29.0% to 32.9% | said too much |
| 50% to 70% | 1256 | 61.2% | 53.6% | 51.3% to 55.9% | said too much |
| 70% to 100% | 532 | 73.4% | 67.9% | 64.4% to 71.1% | said too much |

All of them: 10752 forecasts, Brier 0.1197 against 0.1141 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: on. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 31 rounds, Brier 0.0562 raw, 0.0550 recalibrated on checks it never saw.
- Price levels: on (platt). Brier 0.1199 raw, 0.1184 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
