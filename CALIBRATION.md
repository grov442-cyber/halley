# Calibration report

Updated 2026-12-31 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(286 memo commits so far, 36532 forecasts, [latest](https://explorer.solana.com/tx/3vWvm4ca6rZPtyWtcJqer7dEQ5mZ2YsKEzrtc43Spkmrowvrzi2kMh41oTDHvpvUF6fMFGKtjJpb6yoL5df1mNBi?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 5166 | 0.1% | 0.2% | 0.1% to 0.3% | said too little |
| 2% to 5% | 327 | 3.3% | 3.4% | 2.1% to 5.4% | in range |
| 5% to 10% | 343 | 7.4% | 3.8% | 2.4% to 5.9% | said too much |
| 10% to 20% | 467 | 14.7% | 12.2% | 9.9% to 14.9% | in range |
| 20% to 35% | 486 | 27.5% | 20.2% | 17.3% to 23.3% | said too much |
| 35% to 50% | 440 | 42.7% | 35.2% | 31.6% to 39.1% | said too much |
| 50% to 70% | 573 | 59.9% | 53.6% | 50.1% to 57.0% | said too much |
| 70% to 100% | 304 | 78.0% | 72.4% | 68.0% to 76.4% | said too much |

All of them: 8106 forecasts, Brier 0.0583 against 0.0594 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 48.6% of cases, those under 5% in 0.38%; AUC 0.943 on 8106 positions.

### Every number at 30% or more, with its commit

1338 forecasts at 30%+. 1267 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 71 are left out because the trader acted in those minutes.
Of those that count, 1189 are settled. Halley said 54.8% on average; the liquidation price was touched in
46.9%. The venue liquidated 280 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 2780 | 0.3% | 2.2% | 1.7% to 2.7% | said too little |
| 2% to 5% | 884 | 3.4% | 2.7% | 1.9% to 3.8% | in range |
| 5% to 10% | 796 | 7.3% | 12.8% | 11.0% to 14.9% | said too little |
| 10% to 20% | 1120 | 14.2% | 6.3% | 5.2% to 7.5% | said too much |
| 20% to 35% | 1580 | 27.8% | 19.6% | 18.0% to 21.3% | said too much |
| 35% to 50% | 1428 | 41.7% | 31.2% | 29.3% to 33.3% | said too much |
| 50% to 70% | 1196 | 61.1% | 53.3% | 51.0% to 55.7% | said too much |
| 70% to 100% | 520 | 73.5% | 67.9% | 64.4% to 71.2% | said too much |

All of them: 10304 forecasts, Brier 0.1197 against 0.1142 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: on. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 30 rounds, Brier 0.0508 raw, 0.0491 recalibrated on checks it never saw.
- Price levels: on (platt). Brier 0.1198 raw, 0.1180 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
