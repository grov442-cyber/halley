# Halley

**Know the odds of your liquidation. Insure it before it happens.**

Live: **https://halley.live** · Telegram: **[@HalleyLive_bot](https://t.me/HalleyLive_bot)** · Solana devnet, test funds only.

Halley is for perp traders on Jupiter Perps and Hyperliquid. Paste a wallet and Halley reads its open positions from
the venue, gives each one the chance its liquidation price is touched in the next 4 hours, day and week, says what
leverage would keep that chance under 5% a day, and lets you insure the liquidation in one tap as a market on Solana.
Underwriters can take the other side where the crowd overpays. Every number Halley gives is logged and scored
against what the price did, in public.

Halley never says where price goes. It prices the one thing that ends a leveraged trade.

![Halley](docs/screens/hero.jpg)

## Who it is for and what they get

| Who | Does | Gets |
|---|---|---|
| A trader with an open perp | Pastes a Solana (Jupiter Perps) or 0x (Hyperliquid) address. Nothing to connect or sign. | Per position: liquidation price, distance, chance of a touch in 4h / 24h / 7d, the safe leverage, and a plan (add this much margin, or cut size to this) when it is over the limit. |
| A trader who wants to stay in the trade | Connects a Solana wallet and buys cover on the liquidation price for 4h, 24h, 3d or 7d. | Each unit pays 1 mUSDC if the price touches the level before the close. If the position is liquidated, the cover pays the margin back. |
| An underwriter | Sells cover (buys NO) on live policies. | The premium if the level holds. Halley shows, per market, the crowd's price against the engine's and the expected return. |
| Anyone who holds and can't watch the chart | Adds wallets in the Telegram app or in the account on the site. | An alert when the chance of liquidation crosses their thresholds, when it falls back, when positions open or close, and when their cover settles. |

## Screens

- **Positions.** A wallet's open positions, priced live, with the plan and the insurance terms.
- **Check a trade.** Before opening: any coin (101 coins the engine models, top-300 CoinGecko coins, any Solana token
  with a real pool), side, leverage, term. Liquidation chance, safe leverage, stop and target odds.
- **Cover.** Live policies and markets: Halley's price at open, the crowd's price now, buy or sell, claim after the close.
- **Account** (after connecting a wallet). Your cover with what you paid, what it is worth now and the result;
  balance and test funds; up to five watched wallets; alert settings (horizon, thresholds, frequency, quiet hours);
  delivery to Telegram (one-tap link) and the browser; a feed of every alert.
- **Telegram app.** The same inside Telegram: positions, check, markets, signal settings, a devnet wallet on the phone.
  Linking it from the account takes one tap; the bot then offers the app and the way back to the site, and the
  wallets watched on the site appear in the app. The site's Telegram section runs this same app live in the phone.
- **Track record.** The two tests below, scored the same way.

![Account](docs/screens/account.jpg)

## Does it tell the truth? The track record

Every chance Halley gives is a claim that can be checked, so Halley checks it and publishes the result on the site.

- **Live test.** From 4 Dec 2026, every 6 hours, both the engine and the open model price the same levels (3, 6, 10
  and 15% up and down for 24 hours; 5, 10, 15 and 25% for 7 days) on 12 coins. Each check is scored when its term
  ends.
- **Replay on history.** The open model, the one that prices any CoinGecko token, replayed over the last 87 days on
  12 coins. At each date it gets prices up to that date only. The engine itself cannot be replayed (it always prices
  from its latest data), so it is tested only live.
- **Scoring.** A level counts as touched if an hourly high or low from CoinGecko inside the term reaches it, the same
  rule policies settle on. We show what we said against what happened by probability band with a 90% interval, the
  Brier score against a reference that knows the outcome rate in hindsight, results by term, side and coin, and the
  biggest misses.

**Replay results** (5,376 checks, 12 coins, the last 87 days, open model):

| We said | Checks | Average said | Happened | 90% interval | Verdict |
|---|---|---|---|---|---|
| 0–2% | 1,505 | 0.4% | 1.2% | 0.8%–1.8% | understates |
| 2–5% | 473 | 3.3% | 5.7% | 4.2%–7.7% | understates |
| 5–10% | 409 | 7.4% | 9.0% | 7.0%–12% | in line |
| 10–20% | 669 | 15% | 17% | 14%–19% | in line |
| 20–35% | 720 | 27% | 25% | 23%–28% | in line |
| 35–50% | 677 | 42% | 39% | 36%–42% | overstates |
| 50–70% | 745 | 60% | 56% | 53%–59% | overstates |
| 70–100% | 178 | 74% | 71% | 65%–76% | in line |

What this shows, plainly:

- **On average it is right.** It said 22% across all checks; 22% were touched. From 5% to 35% every band is in line.
- **It understates the tails.** Where it says under 2%, the level was touched 1.2% of the time, about three
  times as often. Real crypto moves have fatter tails than the model's. The worst misses: HYPE +15% in a day priced at
  almost zero, ETH +6% in a day priced at 0.2%, PNUT −10% in a day at 0.1%. A liquidation 15% away is not as safe as "under 1%" sounds.
- **It overstates the near levels a little.** From 35% to 70% the level was touched 3 to 4 points less often than said
  (39% for 42%, 56% for 60%).
- **It has no view on direction, and a trending month punishes that.** 7-day levels below the price: said
  28%, happened 38%. Levels above: said 32%, happened 22%. Over 24 hours the gap is small.
- **It only just beats a hindsight reference** (Brier 0.1266 against 0.1282). The reference is given the real
  touch rate for each term and distance from this same period, which no model has in advance; we keep it as the bar
  because it is hard to beat. It loses to it on 7-day levels, where direction mattered most.

What we take from it: the fix belongs in the engine (wider tails, some view on trend), and any change will be judged
on the live test, not on this replay. Treat a small chance on a far level as a floor, not a promise.

![Track record](docs/screens/record.jpg)

## How CoinGecko API is used

Every CoinGecko call goes through the server with the hackathon key; the browser never calls CoinGecko. Data is
credited "Data by CoinGecko" where shown.

| Endpoint | Used for |
|---|---|
| `/search`, `/simple/price` | find a coin, live price, spot for live checks |
| `/coins/{id}/market_chart` (daily, 365 days) | daily closes for the open model; history for the replay |
| `/coins/{id}/ohlc/range` (hourly) | **settlement** and **scoring**: hourly highs and lows inside a policy's term |
| `/coins/{id}/market_chart/range` | the finest prices at the edges of a term (5-minute points for terms up to a day) |
| `/onchain/search/pools`, `/onchain/networks/solana/tokens/{mint}/pools` | any Solana token: main pool by volume, liquidity (pools under $100K are not insured), price |
| `/onchain/networks/solana/pools/{pool}/ohlcv/day` and `/hour` | history for long-tail Solana tokens |
| `/onchain/networks/solana/pools/{pool}/ohlcv/minute` (1, 5, 15) | **settlement** of long-tail policies on the pool's own minute candles; the candle that decided it is stored and shown |
| `/onchain/networks/solana/tokens/{mint}/info`, `/onchain/networks/solana/pools/{pool}` | long-tail check: holders and top-10 share, mint and freeze authority, pool age, 24h trades, what a $10K sale does to the price |
| `/derivatives/exchanges`, `/derivatives/exchanges/{id}?include_tickers=unexpired` | the coin's perpetuals on the 12 biggest derivatives exchanges: open interest and average funding, next to every position and trade check |
| `/coins/{id}/tickers?depth=true` | order-book depth: dollars that move the price 2% on the coin's ten busiest markets |

## How Solana is used

- **pm-AMM** (devnet program by PREDICT) through `@pm-amm/sdk`: Halley opens each policy as a market seeded at the
  engine's price, users buy and sell YES / NO, Halley resolves at the close as the market authority, winners claim.
- **Wallets:** any Wallet Standard wallet (Phantom, Solflare, Backpack…) signs a Sign-In With Solana message, or a
  guest wallet is made in the browser (Ed25519 via WebCrypto, devnet only) and funded with test mUSDC.
- **One signature per trade.** The server builds the transaction, the wallet signs, the server relays only the exact
  message it built; a changed transaction is refused. New wallets with no devnet SOL get the fee sponsored.
- **Liquidity comes back.** pm-AMM pays a market's liquidity out to its provider as YES and NO tokens as it decays
  to the close. After Halley resolves a market, a background job claims those residuals and redeems them (the
  winning side pays 1 USDC each), so the money seeded into every policy returns to the market maker's stock.
- **Pacifica** (perps on Solana, testnet): open a position from the trade check, cut it to the safe size, add
  margin or close it, without leaving Halley. See "Act on Pacifica" below.
- **Blinks** (Solana Actions): every policy and market is a Blink, so cover can be bought or sold from X, Telegram
  or Discord.

## How Halley earns

Two sources, both on Solana, both live on devnet and shown on the site with numbers from Halley's records:

1. **1% of every trade.** pm-AMM takes 2% of the USDC side of each trade and pays half to the market's creator.
   Halley creates every policy and market, so the program pays Halley 1% of the volume as it happens. Policies open at
   the engine's price, so Halley earns on volume, not on a spread against the user.
2. **Pro plan, 9 mUSDC for 30 days.** Free watches 5 wallets and checks every 5 minutes; Pro watches 25 and checks
   every minute. The user pays from their own wallet with one signature, straight to the treasury; the server extends
   the plan only after the transfer confirms.

halley.live is the shell: what Halley is, how it earns, the Telegram app and the public track record. The product
is the app at [halley.live/app](https://halley.live/app): Overview, My cover, Wallets and signals, Plan, Positions,
Check a trade and Cover market, each on its own screen. Every signed-in wallet has a profile (web app and Telegram app): plan, cover bought and its result, cover sold and its
result, volume and fees paid, and the risk of the wallet's own perps.

## Fees move the liquidation price

A perp's liquidation price is not fixed: fees are taken from the margin while it is open. Halley moves the level each
horizon has to hold by the venue's own carry: Jupiter's borrow fee (average since the position opened) and
Hyperliquid's current hourly funding (longs pay when positive, shorts receive). The odds for 4 hours, a day and a week
use the moved level, and a policy covers the level the fees will have reached by its end.

## Venues

Positions are read from public venue APIs: Jupiter Perps (`perps-api.jup.ag`, positions and the weekly top traders
used as live examples), Pacifica testnet (`test-api.pacifica.fi`, positions, marks, funding, account) and Hyperliquid
(`api.hyperliquid.xyz/info`, clearinghouse state and mids). A Solana wallet is read on Jupiter and Pacifica at once.

## Act on Pacifica (testnet)

Halley does not stop at the number. From the trade check a user opens the position on Pacifica, and on their own
Pacifica positions they get three buttons: cut to the safe leverage, add the margin that brings the risk under the
limit, or close.

- **Funding the test account.** One signature: Halley builds a devnet transaction that mints Pacifica's test USDC
  (Pacifica's own testnet program and mint) and deposits it. Halley pays the network fee and the rent of the new
  accounts; the transaction is simulated before the user signs, so a wallet over Pacifica's mint cap is told first.
- **Limits on the server.** A new position opens only at or under the leverage that keeps the engine's chance of
  liquidation over the chosen holding time under 5% (and under the market's own maximum). Isolated margin, market
  order, 1% slippage cap, margin between 10 and 1,000 USDC, an optional stop loss from the check.
- **Non-custodial.** Every Pacifica request is a message the user's wallet signs (Ed25519 over compact, key-sorted
  JSON, the venue's scheme). The server builds the messages, checks each signature against the exact message it
  built, and only then relays it. A signature over anything else is refused (`bad_signature`) and nothing is sent.
  No API key, agent wallet or private key of the user is ever held. Messages expire after 90 seconds.
- **Builder code.** Orders carry Halley's Pacifica builder code once it is registered (`PACIFICA_BUILDER_CODE`).

## The risk engine (closed)

Probabilities, liquidation risk and court verdicts come from the team's closed engine API, called only from the
server. The engine existed before the hackathon and is not part of this repository; the app contains no model. For
coins outside the engine's list the engine runs an open model on the CoinGecko daily closes the app sends. Without
engine access every risk number answers `503 engine_unavailable` rather than an invented value.

## End-to-end test

An end-to-end script runs the whole product against the live site as a new user: reads live wallets and prices positions,
checks a trade and a long-tail token, makes a fresh devnet wallet, signs in, gets test funds, opens the account,
watches a wallet, opens a 10-minute policy, buys cover and sells cover with wallet signatures, checks that a changed
transaction and a forged signature are refused, funds a Pacifica testnet account, is refused above the safe
leverage, opens a SOL long on Pacifica at the safe leverage with wallet-signed messages, reads it back priced by the
engine, is refused a cut that is not needed and a signature over a changed message, closes it, waits for Halley to settle it on CoinGecko, receives the settlement
alert, claims on chain and checks the result in the account.

**Last run** (4 Dec 2026, against https://halley.live): 37 of 38 steps passed in about 11 minutes. Highlights:
a Pacifica testnet account funded with one signature (Halley paid the fee); 20× on SOL refused, 5× allowed as the most
that keeps the 7-day chance of liquidation under 5%; a SOL long opened at 5× with three wallet-signed messages
(isolated margin, leverage, market order), read back as an isolated 5× long with a 4.0% chance for the week, an
unneeded cut refused, a signature over a changed message refused (`bad_signature`, nothing relayed), and the position
closed; a 10-minute SOL policy opened at the engine's price, cover bought and sold, a changed transaction refused
(`tx_changed`), settled on CoinGecko after the close, claimed on chain; the Free plan refused one-minute checks and Pro
was paid with one wallet signature; forged SIWS and Telegram signatures refused (401). The one miss: the long-tail
market could not be opened because Halley's devnet market maker was low on test mUSDC after a day of test runs
(`503 maker_needs_usdc`); the long-tail path itself passed in the previous runs.

The script lives in the private app repository with the rest of the server code.

## What was built during the hackathon (from 1 Dec 2026)

Everything in this repository and on the live site: the web app and API, Postgres schema, CoinGecko integration,
guest wallet and SIWS sign-in, pm-AMM policies, trading, sponsored fees, settlement on period highs and lows, claim,
Blinks, positions from Jupiter Perps, Pacifica and Hyperliquid, opening and managing Pacifica positions from Halley, the trade check, insurance from a live position, selling
cover, the account with alerts, the Telegram bot and mini app, the court, and the two public tests of accuracy. Not
built during the hackathon: the closed risk engine.

## Run

Node 24 or newer, Postgres.

```bash
npm install
cp .env.example .env      # fill in your own values; never commit them
node --env-file=.env server.ts
```

Open http://localhost:8080. Variables are listed in [`.env.example`](.env.example). Solana is devnet only.

## Honesty

Devnet and test mUSDC only. Halley is the oracle that settles its own markets, on CoinGecko prices, and lists every
settlement. Pools are small. The track record shows where the odds are wrong, not only where they are right.

Submitted to the CoinGecko API × Superteam "Long Tail" hackathon and the Solana "Perps and Prediction Markets"
hackathon.

Data by CoinGecko. Markets on pm-AMM. Not investment advice. License: see [LICENSE](LICENSE) and
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
