# Halley

**Know what your trade risks. Insure the liquidation in one tap.**

Live demo: **https://halley.live** (Solana devnet, test funds only; a guest wallet is created in one tap).

Halley is for the Solana perp trader who opens 10x and has no honest number for the one thing that ends the trade:
the chance the liquidation price gets touched before they close. Halley gives that number before the trade, sells
cover against it as a prediction market while the trade is open, and afterwards says whether the result was luck or
skill. It never says where price goes. It says what the risk costs.

![Check a trade](docs/screens/check.jpg)

## What it does

| Step | Screen | What you get |
|---|---|---|
| Before | **Check a trade** | Pick a coin (101 engine coins or any Solana token), side, leverage, holding time, optional entry, stop and target. You get the liquidation price, the chance it is touched before the date, the leverage that keeps that chance under 5%, the chance the target comes before the stop, the futures crowd (open interest, premium, taker and account ratios) and chart setups with how they worked on history. Each probability shows its calibration: the share of 80% ranges that held on history. |
| While you hold | **Insure** | One tap opens a pm-AMM market on Solana: *"Will SOL touch $63.50 by 10 Dec 22:40 UTC?"*, seeded at the engine's chance of touch. Your cover is YES: 1 mUSDC per unit if the level is touched. Anyone can take the other side, on the site or from a Blink. At the close Halley reads the CoinGecko low (for a long) or high (for a short) over the period and settles on chain; winners claim. Pools under $100K are not insured. |
| | **Price any level** | No position? Ask whether any Solana token will be above or below a level by a date, and open the market at the engine's price. |
| After | **Court** | Your bets on Halley markets judged "luck or skill": return per dollar against the price you paid, with a 95% interval, and whether you only ever bet one way. |
| Always | **Track record** | Every settled policy and market, with what we priced and what happened. |

![Policy on pm-AMM](docs/screens/policy.jpg)

## How CoinGecko API is used

Every CoinGecko call goes through the server with the hackathon key (`COINGECKO_API_KEY`); the browser never calls
CoinGecko. Data is credited "Data by CoinGecko" where shown.

| Endpoint | Used for |
|---|---|
| `/search`, `/simple/price` | find an engine coin and its live price |
| `/coins/{id}/market_chart` (daily, 365 days) | daily closes sent to the risk engine |
| `/coins/{id}/market_chart/range` | **settlement**: lowest or highest price over a policy's period |
| `/onchain/search/pools` (network `solana`) | search any Solana token by name, symbol or mint |
| `/onchain/networks/solana/tokens/{mint}/pools` | the token's pools: main pool by 24h volume, liquidity (thin-pool rule), price |
| `/onchain/networks/solana/pools/{pool}/ohlcv/day` | daily history for long-tail tokens (open model in the engine) |
| `/onchain/networks/solana/pools/{pool}/ohlcv/hour` | settlement of long-tail policies: low or high over the period |

## How Solana is used

- **pm-AMM** (devnet program by PREDICT) through `@pm-amm/sdk`: Halley creates each market seeded at the engine's
  price, users buy and sell YES / NO, Halley resolves at the close as the market authority, winners claim.
  Exact quotes follow the program's accrual and swap math, so a 1% slippage guard holds.
- **Wallets:** any Wallet Standard wallet (Phantom, Solflare, Backpack…) signs a Sign-In With Solana message;
  or a guest wallet is made in the browser (Ed25519 via WebCrypto, devnet only) and funded with test mUSDC.
- **One signature per trade.** The server builds the transaction, the wallet signs, the server relays only the exact
  message it built. New users with no devnet SOL get their fee sponsored by the Halley builder wallet.
- **Blinks** (Solana Actions): every policy and market is a Blink (`/api/actions/m/{market}`), so cover can be bought
  or sold from X, Telegram or Discord.

## The risk engine (closed)

Probabilities, liquidation risk, calibration and court verdicts come from the team's closed engine API (called only
from the server with `ENGINE_URL` and `ENGINE_KEY`). The engine existed before the hackathon and is not part of this
repository; this app contains no model code. For tokens outside the engine's list the engine runs an open model on
the CoinGecko daily closes the app sends. Without engine access, the app still serves prices, search and markets,
and every risk number answers `503 engine_unavailable` rather than an invented value. The live demo has full access.

## What was built during the hackathon (from 1 Dec 2026)

All of this repository: the web app and API, Postgres schema, CoinGecko integration (coins and Solana onchain pools),
guest wallet and SIWS sign-in, pm-AMM market creation, trading, sponsored fees, settlement by period low/high and
claim, Blinks, the trade check, liquidation insurance, price-any-level markets, the court screen and the track
record. Not built during the hackathon: the closed risk engine (called through its API).

## Run

Node 24 or newer, Postgres.

```bash
npm install
cp .env.example .env      # fill in your own values; never commit them
node --env-file=.env server.ts
```

Open http://localhost:8080. Variables are listed in [`.env.example`](.env.example). Production runs on Railway with
the same variables. Solana is devnet only: the server refuses a mainnet RPC.

## Files

| File | What |
|---|---|
| `server.ts` | HTTP server and API: CoinGecko, engine calls, markets, trades, settlement, Blinks |
| `chain.cjs` | Solana and pm-AMM: create, quote, build trades, submit, resolve, wallet positions |
| `db.ts` | Postgres: markets, trades |
| `public/` | the site (plain HTML, CSS and JS) |

![Court](docs/screens/court.jpg)

## Honesty

Devnet and test mUSDC only. We never predict direction; we price risk. Every settled market is listed with what we
priced. The normal-tail limitation is shown, not hidden: heavy tails can make a touch likelier than any model says.

Also submitted to the CoinGecko API × Superteam "Long Tail" hackathon (Trading & Financial Markets track) and to the
Solana "Perps and Prediction Markets" hackathon.

Data by CoinGecko. Markets on pm-AMM. Not investment advice. License: see [LICENSE](LICENSE) and
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
