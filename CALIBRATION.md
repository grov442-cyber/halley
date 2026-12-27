# Calibration report

Updated 2026-12-27 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(245 memo commits so far, 29822 forecasts, [latest](https://explorer.solana.com/tx/284KTjwYopc8vuXxaiJs67qGiMdNCnA95nSn621SmmDXdjizQwpKtTab2DrKeAfJd5dNnyNAVUFJL45ao2rHc1ta?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 3937 | 0.1% | 0.3% | 0.2% to 0.4% | said too little |
| 2% to 5% | 265 | 3.3% | 3.8% | 2.3% to 6.2% | in range |
| 5% to 10% | 273 | 7.3% | 4.0% | 2.5% to 6.5% | said too much |
| 10% to 20% | 359 | 14.6% | 13.1% | 10.4% to 16.3% | in range |
| 20% to 35% | 375 | 27.5% | 23.5% | 20.1% to 27.2% | said too much |
| 35% to 50% | 348 | 42.7% | 38.8% | 34.6% to 43.2% | in range |
| 50% to 70% | 467 | 59.9% | 55.0% | 51.2% to 58.8% | said too much |
| 70% to 100% | 248 | 78.3% | 73.8% | 69.0% to 78.1% | said too much |

All of them: 6272 forecasts, Brier 0.0618 against 0.0628 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 51.3% of cases, those under 5% in 0.48%; AUC 0.941 on 6272 positions.

### Every number at 30% or more, with its commit

1028 forecasts at 30%+. 957 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 71 are left out because the trader acted in those minutes.
Of those that count, 894 are settled. Halley said 55.1% on average; the liquidation price was touched in
50.1%. The venue liquidated 235 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 2232 | 0.4% | 2.3% | 1.9% to 2.9% | said too little |
| 2% to 5% | 692 | 3.3% | 2.7% | 1.9% to 4.0% | in range |
| 5% to 10% | 676 | 7.3% | 13.6% | 11.6% to 15.9% | said too little |
| 10% to 20% | 980 | 14.2% | 6.8% | 5.6% to 8.3% | said too much |
| 20% to 35% | 1236 | 27.7% | 21.8% | 19.9% to 23.8% | said too much |
| 35% to 50% | 1220 | 41.8% | 32.0% | 29.8% to 34.2% | said too much |
| 50% to 70% | 1028 | 60.7% | 54.3% | 51.7% to 56.8% | said too much |
| 70% to 100% | 448 | 73.7% | 67.6% | 63.9% to 71.2% | said too much |

All of them: 8512 forecasts, Brier 0.1243 against 0.1178 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 25 rounds, Brier 0.0573 raw, 0.0574 recalibrated on checks it never saw.
- Price levels: off. Brier 0.1248 raw, 0.1215 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
