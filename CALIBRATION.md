# Calibration report

Updated 2026-12-18 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(149 memo commits so far, 15232 forecasts, [latest](https://explorer.solana.com/tx/3afCEQJaKwi9Hqdr9DXV5TbqQKACJxY9HJbaVGyv8oVQCoMsavXbuyEQXcETurwsn9zCBUi9MyPGT4CMv4EbYwPQ?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 1453 | 0.1% | 0.3% | 0.1% to 0.6% | said too little |
| 2% to 5% | 101 | 3.2% | 5.9% | 3.1% to 11.1% | in range |
| 5% to 10% | 106 | 7.6% | 4.7% | 2.3% to 9.4% | in range |
| 10% to 20% | 162 | 14.4% | 13.6% | 9.7% to 18.6% | in range |
| 20% to 35% | 185 | 27.6% | 24.3% | 19.5% to 29.9% | in range |
| 35% to 50% | 152 | 43.4% | 37.5% | 31.3% to 44.1% | in range |
| 50% to 70% | 225 | 60.1% | 51.6% | 46.1% to 57.0% | said too much |
| 70% to 100% | 107 | 77.9% | 75.7% | 68.3% to 81.8% | in range |

All of them: 2491 forecasts, Brier 0.0725 against 0.0702 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley does not beat it yet; the gap is in the bins marked above.
Separation: positions Halley put at 30%+ were touched in 50.0% of cases, those under 5% in 0.64%; AUC 0.928 on 2491 positions.

### Every number at 30% or more, with its commit

440 forecasts at 30%+. 391 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 49 are left out because the trader acted in those minutes.
Of those that count, 277 are settled. Halley said 55.9% on average; the liquidation price was touched in
48.0%. The venue liquidated 72 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 1132 | 0.4% | 4.2% | 3.3% to 5.2% | said too little |
| 2% to 5% | 400 | 3.4% | 4.8% | 3.3% to 6.8% | in range |
| 5% to 10% | 348 | 7.3% | 12.9% | 10.3% to 16.2% | said too little |
| 10% to 20% | 524 | 14.3% | 9.0% | 7.1% to 11.2% | said too much |
| 20% to 35% | 652 | 27.2% | 23.0% | 20.4% to 25.8% | said too much |
| 35% to 50% | 592 | 42.1% | 29.4% | 26.4% to 32.6% | said too much |
| 50% to 70% | 608 | 60.0% | 51.6% | 48.3% to 55.0% | said too much |
| 70% to 100% | 224 | 75.0% | 62.1% | 56.6% to 67.2% | said too much |

All of them: 4480 forecasts, Brier 0.1348 against 0.1253 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 10 rounds, Brier 0.0755 raw, 0.0773 recalibrated on checks it never saw.
- Price levels: on (anchor). Brier 0.1348 raw, 0.1254 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
