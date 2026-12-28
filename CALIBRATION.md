# Calibration report

Updated 2026-12-28 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(256 memo commits so far, 31485 forecasts, [latest](https://explorer.solana.com/tx/4VRVVTHrCURGD26mjRe3dr3xmRGSxb2PAbxrTqE6vsaX1gk8tZqbPwa7NUmTZn3cqjCBqdoqg5iwAHvPb1HG68Uy?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 4258 | 0.1% | 0.2% | 0.1% to 0.4% | said too little |
| 2% to 5% | 276 | 3.3% | 3.6% | 2.2% to 6.0% | in range |
| 5% to 10% | 282 | 7.4% | 3.9% | 2.4% to 6.3% | said too much |
| 10% to 20% | 378 | 14.6% | 12.4% | 9.9% to 15.5% | in range |
| 20% to 35% | 407 | 27.4% | 21.6% | 18.5% to 25.2% | said too much |
| 35% to 50% | 363 | 42.6% | 38.0% | 33.9% to 42.3% | said too much |
| 50% to 70% | 487 | 59.9% | 54.8% | 51.1% to 58.5% | said too much |
| 70% to 100% | 267 | 78.2% | 73.0% | 68.4% to 77.3% | said too much |

All of them: 6718 forecasts, Brier 0.0600 against 0.0614 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 50.6% of cases, those under 5% in 0.44%; AUC 0.943 on 6718 positions.

### Every number at 30% or more, with its commit

1105 forecasts at 30%+. 1034 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 71 are left out because the trader acted in those minutes.
Of those that count, 957 are settled. Halley said 55.1% on average; the liquidation price was touched in
49.2%. The venue liquidated 245 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 2384 | 0.4% | 2.2% | 1.7% to 2.7% | said too little |
| 2% to 5% | 736 | 3.3% | 2.6% | 1.8% to 3.7% | in range |
| 5% to 10% | 692 | 7.2% | 13.3% | 11.3% to 15.6% | said too little |
| 10% to 20% | 1016 | 14.2% | 6.6% | 5.4% to 8.0% | said too much |
| 20% to 35% | 1336 | 27.6% | 20.4% | 18.6% to 22.2% | said too much |
| 35% to 50% | 1256 | 41.8% | 31.4% | 29.3% to 33.6% | said too much |
| 50% to 70% | 1072 | 60.8% | 54.0% | 51.5% to 56.5% | said too much |
| 70% to 100% | 468 | 73.7% | 67.1% | 63.4% to 70.6% | said too much |

All of them: 8960 forecasts, Brier 0.1218 against 0.1155 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 27 rounds, Brier 0.0531 raw, 0.0527 recalibrated on checks it never saw.
- Price levels: on (platt). Brier 0.1218 raw, 0.1183 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
