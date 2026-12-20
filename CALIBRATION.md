# Calibration report

Updated 2026-12-20 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(167 memo commits so far, 18429 forecasts, [latest](https://explorer.solana.com/tx/5CoTSLYdjdVDxC1bXpijJKEV6o8LVa3QA2vzNigxrzc8M9yKjkSj1P69dkukupQmhi199ypyhBgGJGH6uPcAPqNn?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 2024 | 0.1% | 0.4% | 0.2% to 0.7% | said too little |
| 2% to 5% | 158 | 3.2% | 4.4% | 2.4% to 8.0% | in range |
| 5% to 10% | 161 | 7.4% | 3.1% | 1.5% to 6.2% | said too much |
| 10% to 20% | 222 | 14.6% | 10.4% | 7.5% to 14.2% | said too much |
| 20% to 35% | 236 | 27.5% | 24.2% | 19.9% to 29.0% | in range |
| 35% to 50% | 205 | 42.9% | 39.5% | 34.1% to 45.2% | in range |
| 50% to 70% | 295 | 59.8% | 53.2% | 48.4% to 57.9% | said too much |
| 70% to 100% | 153 | 78.9% | 79.7% | 73.9% to 84.5% | in range |

All of them: 3454 forecasts, Brier 0.0670 against 0.0691 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 52.5% of cases, those under 5% in 0.69%; AUC 0.937 on 3454 positions.

### Every number at 30% or more, with its commit

565 forecasts at 30%+. 497 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 68 are left out because the trader acted in those minutes.
Of those that count, 437 are settled. Halley said 55.2% on average; the liquidation price was touched in
51.0%. The venue liquidated 108 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 1312 | 0.4% | 3.7% | 2.9% to 4.6% | said too little |
| 2% to 5% | 492 | 3.3% | 3.9% | 2.7% to 5.6% | in range |
| 5% to 10% | 400 | 7.3% | 12.0% | 9.6% to 14.9% | said too little |
| 10% to 20% | 648 | 14.5% | 8.5% | 6.9% to 10.5% | said too much |
| 20% to 35% | 784 | 27.3% | 22.3% | 20.0% to 24.9% | said too much |
| 35% to 50% | 720 | 42.3% | 28.7% | 26.1% to 31.6% | said too much |
| 50% to 70% | 736 | 60.0% | 52.7% | 49.7% to 55.7% | said too much |
| 70% to 100% | 284 | 74.5% | 65.8% | 61.1% to 70.3% | said too much |

All of them: 5376 forecasts, Brier 0.1313 against 0.1214 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 15 rounds, Brier 0.0656 raw, 0.0658 recalibrated on checks it never saw.
- Price levels: on (anchor). Brier 0.1313 raw, 0.1235 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
