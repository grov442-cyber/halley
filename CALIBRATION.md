# Calibration report

Updated 2026-12-26 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(235 memo commits so far, 28160 forecasts, [latest](https://explorer.solana.com/tx/2jB5z8fiRmp9zc6u9S6gxbj1E5SSjJ4d5Z7HbAK62kL35pDLJhDBpSNTx9zfhz6gepNQo9QxQZWsHeJvitQ9MoFj?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 3650 | 0.1% | 0.3% | 0.2% to 0.5% | said too little |
| 2% to 5% | 238 | 3.3% | 4.2% | 2.5% to 6.9% | in range |
| 5% to 10% | 257 | 7.4% | 4.3% | 2.6% to 6.9% | said too much |
| 10% to 20% | 339 | 14.5% | 13.9% | 11.1% to 17.2% | in range |
| 20% to 35% | 346 | 27.5% | 25.4% | 21.8% to 29.5% | in range |
| 35% to 50% | 327 | 42.6% | 39.4% | 35.1% to 44.0% | in range |
| 50% to 70% | 448 | 59.9% | 55.4% | 51.5% to 59.2% | said too much |
| 70% to 100% | 234 | 78.4% | 73.5% | 68.5% to 78.0% | said too much |

All of them: 5839 forecasts, Brier 0.0638 against 0.0646 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 51.8% of cases, those under 5% in 0.51%; AUC 0.939 on 5839 positions.

### Every number at 30% or more, with its commit

963 forecasts at 30%+. 894 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 69 are left out because the trader acted in those minutes.
Of those that count, 833 are settled. Halley said 55.2% on average; the liquidation price was touched in
50.8%. The venue liquidated 220 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 2096 | 0.4% | 2.5% | 2.0% to 3.1% | said too little |
| 2% to 5% | 660 | 3.4% | 2.9% | 2.0% to 4.2% | in range |
| 5% to 10% | 632 | 7.3% | 14.4% | 12.3% to 16.8% | said too little |
| 10% to 20% | 944 | 14.2% | 7.1% | 5.8% to 8.6% | said too much |
| 20% to 35% | 1156 | 27.6% | 22.4% | 20.5% to 24.5% | said too much |
| 35% to 50% | 1164 | 41.9% | 32.0% | 29.8% to 34.3% | said too much |
| 50% to 70% | 984 | 60.6% | 54.2% | 51.5% to 56.8% | said too much |
| 70% to 100% | 428 | 73.8% | 68.9% | 65.1% to 72.5% | said too much |

All of them: 8064 forecasts, Brier 0.1259 against 0.1197 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 24 rounds, Brier 0.0581 raw, 0.0578 recalibrated on checks it never saw.
- Price levels: off. Brier 0.1264 raw, 0.1234 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
