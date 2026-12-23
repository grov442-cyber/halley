# Calibration report

Updated 2026-12-23 from [halley.live/api/quality](https://halley.live/api/quality) and [halley.live/api/watch/ledger](https://halley.live/api/watch/ledger) by `ci/calibration.mjs`.
Every forecast below was hashed onto Solana devnet minutes after it was made, before its outcome was known
(201 memo commits so far, 23244 forecasts, [latest](https://explorer.solana.com/tx/3J1Yi4mo1Ja6tEAns3KjzEWAizRADsF17KgxSoaWX3dPMytCBqMYpv5yxEDgaPRjZCtfKw117fWeAycJf2csrXTB?cluster=devnet)). Misses are counted like hits.

![Reliability diagram](docs/calibration.svg)

## Real positions (Halley Watch)

Open BTC, SOL and ETH perp positions of public wallets on Hyperliquid and Jupiter. For each, Halley gives the chance its
liquidation price is touched within 24 hours; CoinGecko's hourly price path decides the outcome a day later.

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 2837 | 0.1% | 0.3% | 0.2% to 0.5% | said too little |
| 2% to 5% | 193 | 3.3% | 4.1% | 2.4% to 7.2% | in range |
| 5% to 10% | 207 | 7.4% | 2.9% | 1.5% to 5.5% | said too much |
| 10% to 20% | 277 | 14.6% | 10.1% | 7.5% to 13.5% | said too much |
| 20% to 35% | 283 | 27.6% | 24.4% | 20.4% to 28.8% | in range |
| 35% to 50% | 257 | 42.8% | 37.7% | 32.9% to 42.8% | in range |
| 50% to 70% | 361 | 59.9% | 52.4% | 48.0% to 56.6% | said too much |
| 70% to 100% | 195 | 78.6% | 76.9% | 71.6% to 81.5% | in range |

All of them: 4610 forecasts, Brier 0.0623 against 0.0642 for the reference (the base rate of each slice: it knows the answer's average, Halley does not). Halley beats it.
Separation: positions Halley put at 30%+ were touched in 51.2% of cases, those under 5% in 0.56%; AUC 0.941 on 4610 positions.

### Every number at 30% or more, with its commit

754 forecasts at 30%+. 686 count: their odds were in a Solana memo before anything happened to the position
(median 3 min after pricing, at most 7). 68 are left out because the trader acted in those minutes.
Of those that count, 617 are settled. Halley said 55.4% on average; the liquidation price was touched in
49.4%. The venue liquidated 161 after the commit: a touch is not always a liquidation,
because traders add margin, cut size or close first. The touch is read from CoinGecko's hourly path, which cannot say whether
it fell in the minutes between pricing and the commit.
Row by row, with the transaction of each: [halley.live/watch](https://halley.live/watch). To verify one: `GET /api/commits/<commit_id>`, hash the
lines with SHA-256, compare with the memo of the transaction.

## Price levels (grid of 24 h and 7 d levels on 7 assets)

| Halley said | Forecasts | Said, average | Touched | 95% interval | Verdict |
|---|---|---|---|---|---|
| 0% to 2% | 1712 | 0.4% | 2.8% | 2.2% to 3.5% | said too little |
| 2% to 5% | 572 | 3.3% | 3.3% | 2.3% to 4.8% | in range |
| 5% to 10% | 508 | 7.3% | 11.4% | 9.3% to 13.9% | said too little |
| 10% to 20% | 808 | 14.3% | 8.0% | 6.6% to 9.8% | said too much |
| 20% to 35% | 964 | 27.5% | 23.1% | 21.0% to 25.4% | said too much |
| 35% to 50% | 940 | 42.1% | 30.9% | 28.4% to 33.4% | said too much |
| 50% to 70% | 848 | 60.2% | 54.1% | 51.3% to 56.9% | said too much |
| 70% to 100% | 368 | 74.0% | 69.0% | 64.9% to 72.8% | said too much |

All of them: 6720 forecasts, Brier 0.1262 against 0.1192 for the reference. Raw odds do not beat it; the recalibration below closes part of the gap.

## Recalibration, by declared rules

- Positions: off. Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero. So far: 19 rounds, Brier 0.0492 raw, 0.0485 recalibrated on checks it never saw.
- Price levels: on (anchor). Brier 0.1256 raw, 0.1195 after.

The rules were written down before the data that decides them existed; the code that applies them is in `server.ts` (`recalFit`) and `calib.ts`.
