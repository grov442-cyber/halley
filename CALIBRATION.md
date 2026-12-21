# Calibration report

Updated 2026-12-21 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(177 memo commits so far, 20037 forecasts, [latest](https://explorer.solana.com/tx/uthcViy4zE4cMiyzg18yajsFsBs33uuCV8vPRw37wJZaBWVWSGNsiweozFNoRB5sUH17tR754PMDH1m1LYGyjnP?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 2305 | 0.1% | 0.3% | 0.2% to 0.6% | said too little |
| 2% to 5% | 173 | 3.2% | 4.0% | 2.2% to 7.3% | in range |
| 5% to 10% | 171 | 7.4% | 2.9% | 1.4% to 5.9% | said too much |
| 10% to 20% | 235 | 14.6% | 9.8% | 7.0% to 13.4% | said too much |
| 20% to 35% | 246 | 27.6% | 24.0% | 19.8% to 28.7% | in range |
| 35% to 50% | 221 | 42.9% | 39.4% | 34.1% to 44.9% | in range |
| 50% to 70% | 317 | 59.9% | 52.1% | 47.4% to 56.6% | said too much |
| 70% to 100% | 169 | 79.0% | 74.6% | 68.7% to 79.7% | in range |

All of them: 3837 forecasts, Brier 0.0656 against 0.0675 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 50.9% of cases, those under 5% in 0.61%; AUC 0.937 on 3837 positions.

### Every number at 30% or more, with its commit

629 forecasts at 30%+. 561 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 68 are left out because the trader acted in those minutes.
Of those that count, 497 are settled. Halley said 55.5% on average; the liquidation price was touched in
48.7%. The venue liquidated 121 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 1456 | 0.4% | 3.3% | 2.6% to 4.2% | said too little |
| 2% to 5% | 520 | 3.3% | 3.7% | 2.5% to 5.3% | in range |
| 5% to 10% | 424 | 7.3% | 11.3% | 9.0% to 14.1% | said too little |
| 10% to 20% | 712 | 14.4% | 8.4% | 6.9% to 10.3% | said too much |
| 20% to 35% | 848 | 27.3% | 22.4% | 20.1% to 24.8% | said too much |
| 35% to 50% | 776 | 42.3% | 28.4% | 25.8% to 31.1% | said too much |
| 50% to 70% | 776 | 60.0% | 53.0% | 50.0% to 55.9% | said too much |
| 70% to 100% | 312 | 74.3% | 67.6% | 63.1% to 71.8% | said too much |

All of them: 5824 forecasts, Brier 0.1280 against 0.1180 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 17 rounds, Brier 0.0590 raw, 0.0585 recalibrated on checks it never saw.
- Price levels: on (anchor). Brier 0.1280 raw, 0.1205 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
