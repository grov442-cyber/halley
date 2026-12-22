# Calibration report

Updated 2026-12-22 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(189 memo commits so far, 21634 forecasts, [latest](https://explorer.solana.com/tx/syMjk7K9T9vjCYsNDdSJ2TmsnY5s2LC9t7bTVBLBqq6PNm2qdR5L5LXiTofBAzmNRxSoyE1jj67dmbuQ4d8ujDJ?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 2586 | 0.1% | 0.3% | 0.2% to 0.5% | said too little |
| 2% to 5% | 178 | 3.3% | 3.9% | 2.1% to 7.1% | in range |
| 5% to 10% | 185 | 7.5% | 2.7% | 1.3% to 5.4% | said too much |
| 10% to 20% | 255 | 14.6% | 10.2% | 7.5% to 13.7% | said too much |
| 20% to 35% | 262 | 27.7% | 24.4% | 20.3% to 29.0% | in range |
| 35% to 50% | 242 | 42.8% | 37.6% | 32.6% to 42.8% | in range |
| 50% to 70% | 338 | 59.9% | 52.1% | 47.6% to 56.5% | said too much |
| 70% to 100% | 183 | 78.7% | 75.4% | 69.8% to 80.3% | in range |

All of them: 4229 forecasts, Brier 0.0636 against 0.0654 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 50.6% of cases, those under 5% in 0.54%; AUC 0.939 on 4229 positions.

### Every number at 30% or more, with its commit

685 forecasts at 30%+. 617 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 68 are left out because the trader acted in those minutes.
Of those that count, 561 are settled. Halley said 55.3% on average; the liquidation price was touched in
48.5%. The venue liquidated 141 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 1584 | 0.4% | 3.0% | 2.4% to 3.8% | said too little |
| 2% to 5% | 552 | 3.3% | 3.4% | 2.4% to 5.0% | in range |
| 5% to 10% | 460 | 7.3% | 11.5% | 9.3% to 14.2% | said too little |
| 10% to 20% | 760 | 14.4% | 7.9% | 6.4% to 9.7% | said too much |
| 20% to 35% | 908 | 27.4% | 22.8% | 20.6% to 25.2% | said too much |
| 35% to 50% | 852 | 42.1% | 29.3% | 26.8% to 32.0% | said too much |
| 50% to 70% | 816 | 60.1% | 53.7% | 50.8% to 56.5% | said too much |
| 70% to 100% | 340 | 74.2% | 69.4% | 65.2% to 73.4% | said too much |

All of them: 6272 forecasts, Brier 0.1264 against 0.1169 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 18 rounds, Brier 0.0539 raw, 0.0537 recalibrated on checks it never saw.
- Price levels: on (anchor). Brier 0.1266 raw, 0.1193 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
