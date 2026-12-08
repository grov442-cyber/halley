# Third-party notices

| Component | Use | License |
|---|---|---|
| [@pm-amm/sdk](https://predict-pm-amm.dev/) | pm-AMM program client: create, trade, resolve and claim outcome markets | see package |
| pm-AMM helpers (`marketState`, `quoteSwap`, ported in `chain.cjs`) | exact swap quotes after liquidity accrual | from predict-pm-amm.dev, see source |
| [@solana/web3.js](https://github.com/solana-labs/solana-web3.js) | transactions, RPC | MIT |
| [@solana/spl-token](https://github.com/solana-labs/solana-program-library) | token accounts | Apache-2.0 |
| [@anchor-lang/core](https://github.com/solana-foundation/anchor) | Anchor provider for the SDK | Apache-2.0 |
| [pg](https://github.com/brianc/node-postgres) | Postgres client | MIT |
| [Instrument Sans](https://fonts.google.com/specimen/Instrument+Sans), [Geist Mono](https://fonts.google.com/specimen/Geist+Mono) | fonts (Google Fonts) | SIL OFL 1.1 |

## Methods we learned from other hackathon projects

We read their public code (read only, nothing run) and wrote our own versions; no code was copied.

| Method in Halley | Where we saw it |
|---|---|
| Recalibration fit on earlier data and scored out of sample; Brier against a base rate with a 95% interval; forward test on real Jupiter Perps positions | [Capped](https://github.com/ToukoUrsin/capped) (MIT) |
| Keeper that trades pools back toward the model price within caps; stats with the team's own wallets left out | [Tripwire](https://github.com/0xBaqi/tripwire) (MIT) |
| Exit value as pm-AMM liquidity decays | [Exitra](https://github.com/lahdlahd/exitra) (idea only) |
| Forecasts pre-registered in Solana memos | Receipts (idea only) |

Market data: [CoinGecko API](https://www.coingecko.com/en/api). Blinks are rendered by [dial.to](https://dial.to).
