# Calibration report

Updated 2026-12-19 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(158 memo commits so far, 16830 forecasts, [latest](https://explorer.solana.com/tx/31Vew97XeLQD5Wwkqo7gSB9geMv9Ca8ChRR8uXrwb1fix1qamasYuSDzJPkRit8vruNMd4N6M4oh1FQL1k1VZuUT?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 1726 | 0.1% | 0.2% | 0.1% to 0.5% | in range |
| 2% to 5% | 125 | 3.2% | 4.8% | 2.5% to 9.0% | in range |
| 5% to 10% | 140 | 7.5% | 3.6% | 1.7% to 7.2% | said too much |
| 10% to 20% | 195 | 14.5% | 11.3% | 8.1% to 15.6% | in range |
| 20% to 35% | 209 | 27.6% | 23.9% | 19.4% to 29.1% | in range |
| 35% to 50% | 183 | 43.0% | 36.6% | 31.0% to 42.6% | said too much |
| 50% to 70% | 265 | 60.1% | 51.3% | 46.3% to 56.3% | said too much |
| 70% to 100% | 128 | 78.1% | 76.6% | 69.9% to 82.1% | in range |

All of them: 2971 forecasts, Brier 0.0695 against 0.0673 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley does not beat it yet; the gap is in the bins marked above.
Separation: positions Halley put at 30%+ were touched in 49.8% of cases, those under 5% in 0.54%; AUC 0.933 on 2971 positions.

### Every number at 30% or more, with its commit

505 forecasts at 30%+. 455 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 50 are left out because the trader acted in those minutes.
Of those that count, 371 are settled. Halley said 55.7% on average; the liquidation price was touched in
47.7%. The venue liquidated 86 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 1212 | 0.4% | 3.9% | 3.1% to 4.9% | said too little |
| 2% to 5% | 444 | 3.4% | 4.3% | 3.0% to 6.2% | in range |
| 5% to 10% | 372 | 7.3% | 12.4% | 9.8% to 15.4% | said too little |
| 10% to 20% | 596 | 14.4% | 8.6% | 6.9% to 10.6% | said too much |
| 20% to 35% | 712 | 27.3% | 22.1% | 19.6% to 24.7% | said too much |
| 35% to 50% | 664 | 42.3% | 29.5% | 26.7% to 32.5% | said too much |
| 50% to 70% | 672 | 60.0% | 51.0% | 47.9% to 54.2% | said too much |
| 70% to 100% | 256 | 74.7% | 62.1% | 57.0% to 66.9% | said too much |

All of them: 4928 forecasts, Brier 0.1336 against 0.1233 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 12 rounds, Brier 0.0720 raw, 0.0716 recalibrated on checks it never saw.
- Price levels: on (anchor). Brier 0.1336 raw, 0.1241 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
