# Calibration report

Updated 2026-12-24 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(212 memo commits so far, 24880 forecasts, [latest](https://explorer.solana.com/tx/5vKdca32uJPw5yp2dkTvshUpReLWrt6TsvLrfsxM4qakL23FsrEpLXh3sFvjAz7SV4nbedkSmheiTJuzGsayYQHs?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 3105 | 0.1% | 0.3% | 0.2% to 0.5% | said too little |
| 2% to 5% | 207 | 3.3% | 3.9% | 2.2% to 6.7% | in range |
| 5% to 10% | 223 | 7.4% | 3.1% | 1.7% to 5.7% | said too much |
| 10% to 20% | 296 | 14.5% | 11.1% | 8.5% to 14.5% | said too much |
| 20% to 35% | 296 | 27.6% | 23.6% | 19.8% to 27.9% | in range |
| 35% to 50% | 278 | 42.8% | 38.8% | 34.2% to 43.7% | in range |
| 50% to 70% | 393 | 59.9% | 54.7% | 50.6% to 58.8% | said too much |
| 70% to 100% | 206 | 78.6% | 78.2% | 73.1% to 82.5% | in range |

All of them: 5004 forecasts, Brier 0.0614 against 0.0634 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 52.4% of cases, those under 5% in 0.54%; AUC 0.943 on 5004 positions.

### Every number at 30% or more, with its commit

842 forecasts at 30%+. 774 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 68 are left out because the trader acted in those minutes.
Of those that count, 686 are settled. Halley said 55.4% on average; the liquidation price was touched in
51.5%. The venue liquidated 191 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 1844 | 0.4% | 2.8% | 2.3% to 3.5% | said too little |
| 2% to 5% | 612 | 3.3% | 3.1% | 2.1% to 4.5% | in range |
| 5% to 10% | 552 | 7.3% | 14.3% | 12.0% to 16.9% | said too little |
| 10% to 20% | 836 | 14.3% | 7.9% | 6.5% to 9.6% | said too much |
| 20% to 35% | 1044 | 27.5% | 23.5% | 21.4% to 25.7% | said too much |
| 35% to 50% | 1000 | 42.0% | 32.5% | 30.1% to 35.0% | said too much |
| 50% to 70% | 892 | 60.4% | 54.4% | 51.6% to 57.1% | said too much |
| 70% to 100% | 388 | 73.9% | 68.6% | 64.6% to 72.3% | said too much |

All of them: 7168 forecasts, Brier 0.1284 against 0.1227 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 21 rounds, Brier 0.0502 raw, 0.0511 recalibrated on checks it never saw.
- Price levels: off. Brier 0.1286 raw, 0.1241 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
