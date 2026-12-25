# Calibration report

Updated 2026-12-25 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(223 memo commits so far, 26511 forecasts, [latest](https://explorer.solana.com/tx/2fFHcCbJa4XpmrX81Gu63yKVhDbikcWUD6FFewx31BosAGSfYKsr8roTa5WVSqAJAiNknFzCzhrsdx4LSqyC28jj?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 3368 | 0.1% | 0.3% | 0.2% to 0.5% | said too little |
| 2% to 5% | 227 | 3.3% | 4.4% | 2.7% to 7.2% | in range |
| 5% to 10% | 233 | 7.4% | 4.7% | 2.9% to 7.6% | in range |
| 10% to 20% | 317 | 14.5% | 13.2% | 10.4% to 16.7% | in range |
| 20% to 35% | 322 | 27.6% | 24.8% | 21.1% to 29.0% | in range |
| 35% to 50% | 304 | 42.6% | 39.1% | 34.7% to 43.8% | in range |
| 50% to 70% | 430 | 59.9% | 55.1% | 51.2% to 59.0% | said too much |
| 70% to 100% | 223 | 78.4% | 75.3% | 70.3% to 79.8% | in range |

All of them: 5424 forecasts, Brier 0.0642 against 0.0655 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 52.1% of cases, those under 5% in 0.56%; AUC 0.939 on 5424 positions.

### Every number at 30% or more, with its commit

901 forecasts at 30%+. 833 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 68 are left out because the trader acted in those minutes.
Of those that count, 774 are settled. Halley said 55.4% on average; the liquidation price was touched in
51.2%. The venue liquidated 211 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 1972 | 0.4% | 2.6% | 2.1% to 3.3% | said too little |
| 2% to 5% | 632 | 3.3% | 3.0% | 2.1% to 4.3% | in range |
| 5% to 10% | 592 | 7.2% | 15.4% | 13.1% to 18.0% | said too little |
| 10% to 20% | 892 | 14.2% | 7.4% | 6.1% to 9.0% | said too much |
| 20% to 35% | 1100 | 27.5% | 23.1% | 21.1% to 25.2% | said too much |
| 35% to 50% | 1084 | 41.9% | 31.9% | 29.6% to 34.3% | said too much |
| 50% to 70% | 936 | 60.5% | 54.6% | 51.9% to 57.3% | said too much |
| 70% to 100% | 408 | 73.9% | 68.6% | 64.7% to 72.3% | said too much |

All of them: 7616 forecasts, Brier 0.1276 against 0.1215 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 22 rounds, Brier 0.0527 raw, 0.0525 recalibrated on checks it never saw.
- Price levels: off. Brier 0.1276 raw, 0.1238 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
