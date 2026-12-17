# Halley

**Know the odds of your liquidation. Then trade, insure and earn on them.**

Live: **https://halley.live** · Telegram: **[@HalleyLive_bot](https://t.me/HalleyLive_bot)** · Solana devnet, test funds only.

**Demo video, updated 13 Dec 2026 (covers the full product): https://youtu.be/8sbT90W0Jtg**
· First demo, submitted to the Solana Perps and Prediction Markets hackathon on 8 Dec: https://youtu.be/Atz-gPpOi4Y

### Updates since the Solana submission (8 Dec)

Built after the Solana deadline, so listed apart; the 8 Dec submission is judged on what existed then.

- **Prediction ledger, 17 Dec (after both hackathon deadlines).** Every position Halley prices at 30%+ to be
  liquidated within a day is listed with the Solana devnet memo that holds its odds (a few minutes after pricing),
  then scored: touched or not, and what the trader did. Rows where the trader acted before the memo landed are shown
  and left out of the totals. Separate times for the venue reading, the pricing, the memo and the event. Row by row
  at [halley.live/watch](https://halley.live/watch), as JSON at `/api/watch/ledger`.
- **[CALIBRATION.md](CALIBRATION.md), rebuilt every day** by a GitHub Action (`ci/calibration.mjs`, no keys, public API
  only): what Halley said against what happened, bin by bin with 95% intervals, misses and weak spots included.
- **Pay at the touch, live.** On 11 Dec SOL touched an insured level; Halley's program read Pyth, recorded the touch
  on chain, and the holder sold YES to the program's reserve right away (4.41 mUSDC), before the market closed.
- **Does a high number mean liquidation?** Every 6 hours Halley prices real open positions and scores them 24 hours
  later. On 803 checks: under 5% said, 0% touched; 5-30%, 6%; 30% and up (54% said), 47%. AUC 0.92. Live at
  [halley.live/judge](https://halley.live/judge).
- **Halley Watch.** An hourly record of the open BTC, SOL and ETH positions of about 270 public perp wallets, and what
  their owners did (added margin, cut size, closed) or what happened to them (liquidated), next to the odds Halley gave
  before. Positions, not people: no addresses are published.
- **MCP server for agents** (`mcp/`, MIT): liquidation odds, wallet positions, Phoenix liquidations, funding cover,
  program markets, track record; keys and plans paid in mUSDC on devnet.
- **Funding cover**, one-click links (`/c/sol-10x-long`), a rescue button in the Telegram alert, a daily Phoenix
  liquidation digest, and the engine's view on direction, applied only once it is proven on history.

Halley is a risk layer for perp traders on Solana. Paste a wallet and Halley reads its open positions (Phoenix,
Jupiter Perps, Pacifica, Hyperliquid), gives each one the chance its liquidation price is touched in the next 4 hours, day and week,
and says what leverage would keep that chance under 5% a day. Then it acts on that number: it opens trades on Pacifica
at a safe leverage, sized by the dollars at the stop; insures the liquidation in one tap as a market on Solana; earns
funding with a hedged carry whose perp leg a guard keeps away from liquidation; and judges, after the fact, whether
your trades were skill or the market. Every number Halley gives is logged and scored against what the price did, in public.

Halley never says where price goes. It prices the one thing that ends a leveraged trade.

![Halley](docs/screens/hero.jpg)

## Who it is for and what they get

| Who | Does | Gets |
|---|---|---|
| A trader with an open perp | Pastes a Solana (Jupiter Perps) or 0x (Hyperliquid) address. Nothing to connect or sign. | Per position: liquidation price, distance, chance of a touch in 4h / 24h / 7d, the safe leverage, and a plan (add this much margin, or cut size to this) when it is over the limit. |
| A trader who wants to stay in the trade | Connects a Solana wallet and buys cover on the liquidation price for 4h, 24h, 3d or 7d. | Each unit pays 1 mUSDC if the price touches the level before the close. If the position is liquidated, the cover pays the margin back. |
| An underwriter | Sells cover (buys NO) on live policies. | The premium if the level holds. Halley shows, per market, the crowd's price against the engine's and the expected return. |
| A trader who wants to act, not just watch | Opens, cuts, adds margin or closes on Pacifica testnet from Halley; every order signed by their own wallet. | The leverage capped where the chance of liquidation stays under 5%, size from "how much at the stop", the chance a stop, target or limit entry is touched, an insured trade in one go. |
| A carry trader | Prices and opens a funding carry: the perp on the side funding pays, a hedge against the price. | Funding, fees, hours to break even, the chance the perp leg is liquidated, the expected result; a guard that adds margin, cuts or closes both legs in time. |
| Anyone who holds and can't watch the chart | Adds wallets in the Telegram app or in the account on the site. | An alert when the chance of liquidation crosses their thresholds, when it falls back, when positions open or close, and when their cover settles. With a guard key, buttons under the alert act on the position. |

## Screens

- **Positions.** A wallet's open positions, priced live, with the plan and the insurance terms.
- **Check and open.** Before opening: any coin (101 coins the engine models, top-300 CoinGecko coins, any Solana token
  with a real pool), side, leverage, term. Liquidation chance, safe leverage, stop and target odds. For coins Pacifica
  lists: open at market or place a limit entry (with the chance it fills), size by risk at the stop, attach take-profit
  and stop, and insure the liquidation in the same flow.
- **Long-tail radar.** Under the check: the Solana tokens CoinGecko sees trending right now (1h and 24h) and the most
  traded pools, each priced by the engine on a year of its own candles: the chance of a 20% drop in 24 hours and 7 days
  (about where a 5x long is liquidated) and of a 20% rise in 7 days (the same for a 5x short). Refreshed every 5
  minutes; tokens with under 30 days of candles or pools under $100K are left out. One tap opens the check on it.
- **Earn funding.** Price and open a hedged funding carry, watch each carry's funding, fees, net and liquidation odds.
- **Pacifica account.** Balance, open orders (cancel), the guard key (turn on, guard every position, revoke), and a
  court on the wallet's real Pacifica trades.
- **Hyperliquid.** Link an EVM wallet with one signature, then open (market or limit, size by risk, take-profit and
  stop) at a capped leverage, make a position safe or close it, cancel orders, guard every position, and a court on the
  account's Hyperliquid fills. Testnet.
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

**Live test, so far (8 Dec 2026), the week BTC broke below $42K.** Here the models did worse than the reference:
the engine said 26% on average and 33% of levels were touched (Brier skill −21%, 728 checks); the open model −13%
(1,248 checks). Small chances were badly understated in the crash. We show this on the site as it is.

**What we do about it, in the open:**

- **Recalibration learned from the record** (Platt scaling, the method Capped uses). A two-number correction of the
  odds is fit on earlier checks and scored only on later checks it never saw: the open model is fit on the replay and
  scored on the live test, the engine on the first 60% of its live checks by time and scored on the last 40%. The
  correction is used for prices (cover and leverage limits) only when it beats the raw odds there. A second candidate
  is scored the same way: a blend of the model with the base rate of touches at the same term and distance, its
  weight chosen on the earlier checks. Whichever wins on unseen checks is used; neither if the raw odds win. Today the
  open model uses the blend (Brier 0.1835 raw → 0.1802 Platt → 0.1790 blend, 50% model) and the engine keeps its raw
  odds (both corrections made its unseen checks worse). Refit every 6 hours; every check keeps logging the raw odds.
- **History anchor for the engine.** The engine's live misses were regime misses: in the Dec 4 crash it said 18% and
  50% happened, then in the calm after it said 23% and 5% happened; down moves had fatter tails than it priced. So its
  odds are mixed 50/50 with the long-run touch rate by term and signed distance, fit only on the ~16,000 replay checks that
  closed before the first live check (no live outcome leaks in; the weight is fixed, not fit). On all 952 live engine
  checks: Brier 0.1888 → 0.1721, 95% range of the change −0.035 … −0.001 resampling whole rounds, better on 4 of 5
  days. It is used only while that range stays below zero; leverage limits are asked at the raw odds that keep the
  anchored odds under the limit. For the open model the range still includes zero, so it keeps the blend.
- **Every scored forecast is public:** `/api/checks.csv?run=fwd&model=engine` (also `open`, `back`, `pos`). Recompute
  any accuracy number on the site yourself.
  The scores are live on https://halley.live/judge.
- **Pre-registered on Solana.** Within minutes of each round, the new live checks are written one per line, hashed
  with SHA-256, and the hash goes on Solana in a memo transaction from the treasury, before any of them can be scored.
  `/api/commits/<id>` returns the exact lines: hash them and compare with the memo on Solscan.
- **Real positions, not only our grid.** Every 6 hours Halley reads the open Jupiter Perps positions of the week's top
  traders, and the engine prices the chance each one's liquidation price is touched within 24 hours. These go on
  Solana with the other checks and are scored a day later the same way. On the site: Track record → Real positions.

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
| `/onchain/networks/solana/trending_pools` (1h, 24h), `/onchain/networks/solana/pools?sort=h24_volume_usd_desc` | the **long-tail radar**: every 5 minutes, the tokens to price, then each token's main pool and daily candles |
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
- **Close on touch.** Once a policy's level is touched (the live CoinGecko price, or the CoinGecko low/high of the
  period so far, the same rule the settlement uses), YES is certain at the close. From that minute Halley refuses new
  buys on the market (site and Blink) and withdraws its liquidity on chain, so nobody can buy a known winner at the old
  price. Holders keep their tokens and claim after the close as usual. Checked every minute.
- **Proof for every settlement.** The track record lists each settled market with its price source (CoinGecko
  1-minute candles or price, points checked) and a link to the resolve transaction on Solana.
- **Both outcomes before you pay.** The insurance ticket shows what happens if the liquidation price is touched
  (cover pays, net result) and if it is not (the premium is the whole loss).
- **Pre-close freeze.** No new buys in the last 5 minutes of a market (the last minute for markets of an hour or
  less), so nobody buys cover when the outcome is all but known.
- **Daily cover ladder.** Every day Halley keeps ready-made touch markets on SOL, BTC and ETH at ±5, ±10 and ±15%
  from the price, all closing at the same 16:00 UTC. A trader buys cover in one click without opening a market; the
  ladder refreshes every hour and its markets settle and pay like any other policy.
- **Cover sized to the position.** Cover defaults to the margin of the real position, and the server caps it: a
  wallet cannot insure more than its margin on a policy (`over_cover`), on the site or through a Blink.
- **One tap from Telegram.** When the bot or the account watch sees the liquidation chance jump, the alert carries an
  Insure button that opens the mini app with the coin, side and venue filled in; the wallet confirms and signs.
- **Underwriter pools.** Anyone can deposit test mUSDC into a policy's pool and earn the premium cover sells for,
  carrying the payout if the level is touched. Each user sees their share, its value now and what it pays if YES or
  NO, and can withdraw at any time (the pool's YES and NO pairs are redeemed to mUSDC in the same transaction).
  Deposits close once the level is touched or 30 minutes before the close. Fees for new wallets are sponsored.
- **Premium load.** Every policy opens at the engine's fair price plus a load (1.5 points, at most a quarter of the
  fair price), so underwriters are paid for the risk they carry. The fair price is still stored and shown.
- **Keeper.** A pool's price does not follow the spot by itself. Every 5 minutes each live policy is priced again
  (engine odds now plus the load); where the pool is more than 2 points or a fifth away, the treasury trades it back,
  sized on the same curve the program uses so one trade lands on the target. Caps: 25 mUSDC a market, 100 a run, a
  400 mUSDC floor, never in the last 15 minutes or after a touch. Every keeper trade is listed at `/api/keeper` and
  none counts as volume.
- **Exit clock.** pm-AMM liquidity shrinks as the square root of the time left, so the same YES sells for less as the
  close nears even at the same price. Each market shows what 10 YES sell for now, in 1, 6 and 24 hours, and in the last
  10 minutes.
- **Forecasts on chain before the outcome.** Memo transactions with the hash of each batch of live checks (above).
- **Pacifica** (perps on Solana, testnet): open a position from the trade check, cut it to the safe size, add
  margin or close it, without leaving Halley. See "Act on Pacifica" below.
- **Blinks** (Solana Actions): every policy and market is a Blink, so cover can be bought or sold from X, Telegram
  or Discord.

## Halley's own Solana program (Anchor, devnet)

Program **`83UACmXh9BSawuPBUgLKaEngLRPTFrKPbihoxAathw6N`** on devnet, source in [`programs/halley`](programs/halley),
built and tested in GitHub Actions ([`ci/program.sh`](ci/program.sh)); the release `program-latest` carries the
binary and its sha256, and the server deploys exactly that binary (it checks the program id inside it and the hash on
chain). Live state: `https://halley.live/api/guard`.

What it does, and why it exists: a cover market used to be resolved by Halley's key. Now the **guard markets** (SOL and
BTC, 1 day and 1 week) are listed, touched and resolved by the program from **Pyth** prices, with no key deciding:

- `create_touch_market`: lists the market on pm-AMM by CPI. The market's authority and resolver is the program's own
  PDA, so only program logic can resolve it. Refuses a line the price is at or through (it must be 0.1% away or more).
- `record_touch`: **anyone** can call it with a Pyth `PriceUpdateV2` account. The program checks the account owner
  (the Pyth receiver), the feed id, full verification, the age and the confidence band, then records the touch once,
  with the price and time, if the price is at or through the line inside the market's window.
- `resolve`: anyone, after the close. YES if a touch is on record, NO only after a grace period with none (so a late
  touch can still be recorded). The program signs pm-AMM's `resolve_market` itself.
- `pay_at_touch`: once a touch is recorded, a holder can sell YES to the program's reserve at 1 mUSDC each right away,
  without waiting for the close; the reserve then claims those YES at expiry (`vault_claim`). Overpaying the reserve
  is refused.
- `seal_odds`: writes the Merkle root of each batch of forecasts into a numbered account, in order, before the outcome.
- `upsert_feed`, `set_config`: per-feed limits (max age, max confidence) and a pause switch.

Tests: 25 rule tests on the host (price parsing, staleness, confidence, crossing, settlement and grace) and 24
end-to-end tests in LiteSVM against the real pm-AMM and Metaplex binaries dumped from devnet: listing, refusals
(fake price account, stale or partial price, wide confidence, a line already crossed, wrong keeper, paused), touches from
anyone and none outside the window, YES and NO resolution, pay at the touch and claim at expiry, the reserve cap, sealed odds in order,
and the rights: only the admin changes the config, registers feeds or withdraws the reserve, only the keeper lists and
seals, a new keeper replaces the old one, an inactive feed lists nothing, a touch counts at Pyth's publish time.
Devnet now deploys only SBPF v3 programs (SIMD-0500), so CI tests the SBPF v0 build of the source in LiteSVM 0.6 and
releases the SBPF v3 build of the same source. The Anchor IDL (10 instructions, accounts, events, errors) is built
by the same job and kept in `idl/halley.json` for clients. Rule logic adapted from Strike (MIT), see THIRD_PARTY_NOTICES.

Feeds: SOL, BTC and ETH, plus Solana ecosystem tokens JUP, PYTH, RAY and DOGE, whose Pyth push feeds stay fresh on
devnet. New feeds are registered on the fly (`upsert_feed`), no redeploy. For the long tail (BONK, WIF, JTO, POPCAT,
TRUMP, PENGU) nobody keeps the devnet feeds fresh, so Halley brings the signed price itself: it reads Pyth's Hermes and
posts the update through the Pyth receiver with every guardian signature checked, so the program sees a fully verified
PriceUpdateV2. Prices are watched off chain for free and an update goes on chain only to list a market or when the line
is crossed. Anyone can post the same update; the program does not care who brings it.

On the site: program markets carry a "program" badge with links to the program, the market and its Touch record. Once
the program has a touch on record, a YES holder sees **Get paid now** and sells YES to the reserve in one signature
(Halley pays the network fee). Every hour the Merkle root of the new forecasts goes into a numbered Seal account of the
program, next to the memo; `/api/commits/<id>` returns the lines, their SHA-256 and the recomputed root. `/api/guard`
reports whether the program on chain is byte for byte the CI release.

**Rescue loop.** A risk alert in Telegram carries the action for the position it is about: with a guard key on file,
"Make SOL safe" adds the margin (or cuts to the safe size) on Pacifica or Hyperliquid right from the chat; without a key,
"Add $X margin" opens Halley with that amount ready, signed by the trader's own wallet; on Phoenix and Jupiter (read
here, not traded) it links to the venue. **Keep me covered** renews a policy at each close at the position's liquidation
price then: one SPL approve gives Halley a budget of the trader's mUSDC and nothing else; at each renewal Halley pulls one
premium as delegate, buys YES on the new market and sends all of it to the trader, three transactions on chain. It stops
when the position closes, the budget is spent or the approve is revoked.

**Funding cover.** Funding is the other way a leveraged position bleeds. For any coin, side and hold, Halley reads
Hyperliquid's public hourly funding for 90 days and offers three lines: YES pays 1 mUSDC if funding over the term costs
that side more than the line. Priced on the share of all past windows of that length that crossed it (half 90 days, half
the last 14), settled on the same public record at the close. `GET /api/fcover/quote?coin=SOL&side=long&days=7`.

**One-click links.** `halley.live/c/sol-10x-long` (or `-3d`) opens the check filled in, and the link preview already
carries the answer ("SOL 10× long: 40% chance of liquidation in 7 days"), so a chat sees the odds before anyone clicks.

**MCP server for agents.** `mcp/` is an MIT package: liquidation odds, wallet positions (Phoenix, Jupiter,
Hyperliquid), Phoenix liquidations with Halley's odds before each, funding cover quotes, the program's markets and the
scored forecast record, as six MCP tools over Halley's public API. See [mcp/README.md](mcp/README.md).

**Phoenix every day.** `/phoenix` in the Telegram bot (and `/phoenix daily` for a morning message) sums the last 24
hours of Phoenix liquidations on SOL, BTC and ETH, each with the odds Halley published before it; the same at
`GET /api/phoenix/digest`. **What killed the trade:** `halley.live/k/<tx>` turns one Phoenix liquidation into a link whose
preview tells the story ("ETH short liquidated on Phoenix: $36.4K at $1530. Halley had that level at 17%, 2.9 h before").

**Cohorts, in the open.** `GET /api/cohorts.csv` splits every trade by who made it: the team's own wallets, wallets that
hand Halley an agent key or a renewal budget (automation), and everyone else. No addresses, just the counts.

**For judges: https://halley.live/judge** puts every claim next to the place to check it: the program and its build
hash, the Pyth prices it reads, its markets, the sealed forecasts, live accuracy and the recalibration chosen out of
sample, Phoenix liquidations and the autopsy of each (the odds Halley had sealed before it).

## How Halley earns

Two sources, both on Solana, both live on devnet and shown on the site with numbers from Halley's records:

1. **1% of every trade.** pm-AMM takes 2% of the USDC side of each trade and pays half to the market's creator.
   Halley creates every policy and market, so the program pays Halley 1% of the volume as it happens. Policies open at
   the engine's price, so Halley earns on volume, not on a spread against the user.
2. **Pro plan, 9 mUSDC for 30 days.** Free watches 5 wallets and checks every 5 minutes; Pro watches 25 and checks
   every minute. The user pays from their own wallet with one signature, straight to the treasury; the server extends
   the plan only after the transfer confirms.

**Outside our tests.** Every stat marked "outside" leaves out the wallets we run ourselves: the end-to-end test
wallets and the browser wallets we test with (listed in [`internal-wallets.json`](internal-wallets.json)), the
treasury, and any wallet that signs in from a script. `/api/revenue` lists every outside wallet so each can be checked
on Solscan. On 8 Dec 2026: 5 outside wallets, 8 trades.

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

Positions are read from public venue APIs: **Phoenix** (`perp-api.phoenix.trade`, mainnet, no key: trader state,
open positions and their liquidation price from Phoenix's own margin model, market specs, marks and the fills that
were liquidations), Jupiter Perps (`perps-api.jup.ag`, positions and the weekly top traders
used as live examples), Pacifica testnet (`test-api.pacifica.fi`, positions, marks, funding, account) and Hyperliquid
(`api.hyperliquid.xyz/info`, clearinghouse state and mids; trading on `api.hyperliquid-testnet.xyz`). A Solana wallet is read on Phoenix, Jupiter and Pacifica at once. Where Phoenix gives no
liquidation price, Halley computes it from the venue's maintenance tiers; on live positions the two agree within 0.05%.
The live examples on the home page include active Phoenix traders, and the proof page shows Phoenix liquidations as
they happen (`/api/phoenix/liquidations`). The autopsy (`/api/phoenix/autopsy`) groups each liquidation cascade and
finds the live forecast Halley made in the day before for a level the price crossed on the way, with the sealed batch
that holds it: the odds were on record before the liquidation.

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
  Halley never holds the user's private key. Messages expire after 90 seconds.
- **Size, levels, limits.** Size can come from the dollars the user is ready to lose at the stop (fees counted). A
  take-profit and a stop go on with the order. A limit entry is good till cancelled, and Halley shows the chance it
  fills (the engine's chance the price touches it before the term ends), next to the stop and target odds.
- **Insured trade.** The position and the cover on its liquidation price in one flow: open, then buy the policy.
- **Guard key (optional).** The user can let Halley act for them with a Pacifica agent wallet: Halley makes a fresh
  key, the user authorises it with one signature, Pacifica lets it trade but not withdraw. The key is sealed with
  AES-256-GCM under a secret that lives only in the server's environment; the server signs with it only for orders,
  margin and take-profit/stop (any other request is refused in code), and only to add margin, cut or close when the
  chance of liquidation in 24 hours is over 5%, or when the user presses a button under a Telegram alert. The user
  revokes it with one signature, and the sealed key is wiped.

## Earn funding (carry), with a guard on the liquidation

A long and a short cancel the price; funding pays one side. The catch is the perp leg: a sharp move can liquidate it
while the hedge stays open, and the "neutral" position is suddenly naked. Fees in and out can also eat the funding.

- **Before opening, the quote.** Funding now, over 24 hours and over the week (Pacifica's hourly history), counted at
  the lowest of the three. Fees for every leg in and out at the account's taker rate, and the hours until they are
  paid back. The perp leg's leverage: the highest whose chance of liquidation over the whole term stays under 2%
  (engine), with its liquidation price by the venue's rules. What a liquidation would cost (the hedge keeps the move;
  the maintenance margin and the hedge's exit fee are lost). The expected result after all of it, and a verdict.
  Halley refuses to open a carry whose funding is against it, whose fees are not paid back within the term, or whose
  expected result is not positive. CoinGecko's funding on other venues is shown alongside.
- **The hedge.** Pacifica spot when its book can fill the size within 1%: the spot leg is bought first and the perp
  leg is sent only once the spot balance is really there (otherwise nothing else is sent). When it cannot, the user
  confirms they hold the hedge elsewhere; Halley marks it at the price and tells them when to close it.
- **The guard, every minute.** The chance the perp leg is liquidated in 4 and 24 hours (engine), funding over the last
  day, funding received and fees paid (Pacifica's records). Over 5% in 24 hours: add the margin that brings it back to
  a safe leverage, or cut both legs. Over 5% in 4 hours: close both. Funding against the position and a day of it
  would cost more than closing, or closing now keeps a profit: close both. The perp leg gone (liquidated or closed
  outside): alert at once, and sell the spot hedge with the guard key. With the guard key it acts and tells the user;
  without it, the alert says what to do.
- **Builder code.** Orders carry Halley's Pacifica builder code once it is registered (`PACIFICA_BUILDER_CODE`).
- **Court on real trades.** The wallet's Pacifica (or Hyperliquid) fills are paired into round trips; the engine splits each trade held
  over a day into what the market did over the same days (BTC, CoinGecko daily closes) and what was the trader's own
  choice, and calls skill only when the 95% interval of that part stays above zero.

## Act on Hyperliquid (testnet)

The same limits as on Pacifica, on `api.hyperliquid-testnet.xyz`: a position opens only at or under the leverage that
keeps the engine's chance of liquidation over the holding time under 5%; size can come from the dollars at the stop;
take-profit and stop ride along as trigger orders; a limit entry shows the chance it fills; "Make safe" adds the margin
or cuts the size the plan names; the guard does the same by itself every two minutes when it is on.

- **One EVM signature, then a key that cannot withdraw.** Hyperliquid signs orders, leverage and margin changes under
  chain id 1337 (EIP-712 "Agent" over the keccak of the msgpack'd action). Browser wallets refuse to sign for a chain
  they are not on, so Hyperliquid's own app signs these with an agent key, and so does Halley. The user's wallet signs
  one `HyperliquidTransaction:ApproveAgent` message (EIP-712, under the wallet's current chain id); Halley recovers the
  signer, refuses it unless it is the wallet that asked (`bad_signature`), and relays it. Hyperliquid lets an agent
  trade but never withdraw or transfer.
- **The key.** Halley makes a fresh secp256k1 key, seals it with AES-256-GCM under `AGENT_ENC_KEY`, and signs with it
  only orders, cancels, leverage and isolated margin (anything else is refused in code). Each action is priced and shown
  first and sent only when the user confirms, or by the guard. Revoking replaces the key at Hyperliquid with one nobody
  keeps, and the sealed key is wiped.
- **Signing checked against the venue.** msgpack, the action hash and both EIP-712 messages are implemented here
  (`hyperliquid.cjs`, `@noble/curves` and `@noble/hashes`); Hyperliquid testnet recovers the same addresses from them
  for approve, order with take-profit and stop, limit, margin and cancel.
- **Tested.** Live on halley.live: no key, no orders (`hl_no_key`); a forged signature refused before anything is
  relayed (`bad_signature`); the wallet's real signature reaches Hyperliquid, which recovers the wallet and refuses it
  for having no deposit (`hyperliquid_unfunded`). The part that needs test USDC runs against a local stand-in that
  replays the venue's checks on a snapshot of the real testnet markets (prices to 5 significant figures and the
  decimals each market allows, sizes, the $10 minimum, reduce-only, isolated margin, the liquidation price): 15 of 15,
  covering 795 prices and sizes across 159 markets, open with take-profit and stop, a limit entry placed and
  cancelled, margin added (liquidation 1034 → 890 on ETH), cut by half, closed, the key unable to sign a withdrawal,
  and the old key refused after revoke.
- **Test funds.** Hyperliquid's testnet faucet gives test USDC only to an address that has deposited on Hyperliquid
  mainnet. Until an account has test USDC, Hyperliquid refuses the key (`Must deposit before performing actions`) and
  Halley says so.

## Languages: English and Ukrainian

The site, the account and the Telegram mini app are in English and Ukrainian. The Ukrainian version is written for
Ukrainian perp traders, not translated word for word: whole sentences in the words traders use (перп, ліквідація,
плече, фандинг, лонг і шорт, стоп і тейк, докинути маржу), with Ukrainian plural forms, dates and number formats.

- **How it picks the language.** `?lang=uk` or a `/uk` link, then the reader's saved choice (a cookie), then the
  browser's language. In Telegram, a Ukrainian Telegram app opens the mini app in Ukrainian. A UA / EN button in the
  header and a Language row in the mini app switch it.
- **How it works.** The pages are written in English. The server marks a Ukrainian page, translates its title and
  description, and serves the dictionary (`i18n/uk/*.json`, about 1,100 sentences). `public/i18n.js` rewrites each
  sentence before it is shown, keeping its links and highlights in place (`<0>`, `<1>` in a key), moving numbers and
  names where Ukrainian puts them (`{0}`), and choosing the plural form (`{0:день|дні|днів}`). What the app renders
  later is caught the same way. Nothing changes what the page does, only what it says.
- **Alerts in the reader's language.** Telegram alerts, their buttons and the bot's replies come in the language the
  reader chose on the site or in the mini app (else their Telegram's language). The server translates them line by
  line from the same dictionary; the account feed keeps them in English and shows them in the reader's language.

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
engine, is refused a cut that is not needed and a signature over a changed message, closes it, places and cancels a
limit entry sized by risk, prices and opens a funding carry with the guard key, waits for the guard to price it, closes
both legs, revokes the key, reads the court on its Pacifica trades, waits for Halley to settle it on CoinGecko, receives the settlement
alert, claims on chain and checks the result in the account.

**Last run** (4 Dec 2026, against https://halley.live): 46 of 46 steps passed in about 13 minutes. Highlights:
a Pacifica testnet account funded with one signature (Halley paid the fee); 20× on SOL refused, 5× allowed as the most
that keeps the 7-day chance of liquidation under 5%; a SOL long opened at 5× with three wallet-signed messages, read
back priced, an unneeded cut refused, a signature over a changed message refused (`bad_signature`, nothing relayed),
and the position closed; a limit entry 10% under the price with take-profit and stop, sized so a stop-out loses about
$2, priced at a 5.9% chance to fill in 3 days (stop 0.6%, target 27.6%), listed and cancelled; a carry quote on SOL
(short 4.76 SOL at 3×, fees paid back in 64 hours, 1.23% chance the perp leg is liquidated in 7 days, expected +$0.30
on $300 for the week); a carry opened with the guard key, priced by the guard within two minutes, both legs closed by
the wallet, the guard key revoked; the court reading the wallet's Pacifica fills as round trips; a 10-minute SOL
policy opened at the engine's price, cover bought and sold, a changed transaction refused (`tx_changed`), settled on
CoinGecko after the close, claimed on chain; Pro paid with one wallet signature; forged SIWS and Telegram signatures
refused (401). Separately, on a test wallet, the guard added 5.59 USDC of margin by itself to an ETH long opened at
20× outside Halley, and wrote the alert.

**Run it yourself.** Both scripts are in [`tests/`](tests): they need only Node 24 and `npm install`, no keys, and talk to
the live site like any browser would. Each run makes a fresh devnet wallet; it signs in from a script, so it is counted
with our own test wallets and never in the "outside our tests" numbers.

```bash
npm install
node tests/e2e.mjs https://halley.live      # the whole path above, about 14 minutes
node tests/lp-e2e.mjs https://halley.live   # underwriter pool: deposit, read the share, withdraw all
```

**8 Dec 2026 run:** 42 of 45 steps passed in about 12 minutes, including the new margin cap (`over_cover` above the
most allowed, then a buy within it), a 10-minute SOL policy settled on CoinGecko 34 s after the close and claimed on
chain. Two failures came from the Pacifica testnet (rate limit 429 on revoking the guard key, so its fill history came
back empty); one was a long-tail policy refused because the maker wallet's test mUSDC was low (`maker_needs_usdc`): the
public pm-AMM devnet faucet is down, so its stock refills from settled markets.

## What was built during the hackathon (from 1 Dec 2026)

Everything in this repository and on the live site: the web app and API, Postgres schema, CoinGecko integration,
guest wallet and SIWS sign-in, pm-AMM policies, trading, sponsored fees, settlement on period highs and lows, claim,
Blinks, positions from Jupiter Perps, Pacifica and Hyperliquid, opening and managing Pacifica and Hyperliquid positions from Halley (market and
limit entries, size by risk, take-profit and stop, insured trades), the funding carry with its guard, the guard key
and actions from Telegram alerts, the court on real trades, the trade check, insurance from a live position, selling
cover, close on touch and the pre-close freeze, the daily cover ladder, cover capped at the position's margin, one-tap
insure from Telegram alerts, underwriter pools with a premium load, recalibration scored on unseen checks, forecasts
pre-registered in Solana memos, the forward test on real Jupiter positions, the keeper, the exit clock, stats without
our own wallets, the account with alerts, the Telegram bot and mini app, the court, the two public tests of accuracy, and the
Ukrainian version of the site, the account and the mini app, Halley's own Anchor program with its tests and CI, the guard markets resolved from Pyth by
that program, and Phoenix positions and liquidations. Not built during the hackathon: the closed risk engine.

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
settlement. Pools are small. Our own test wallets are listed and left out of every "outside" number; the keeper's
trades are Halley's own and never count as volume. The track record shows where the odds are wrong, not only where they are right.

Submitted to the CoinGecko API × Superteam "Long Tail" hackathon and the Solana "Perps and Prediction Markets"
hackathon.

Data by CoinGecko. Markets on pm-AMM. Not investment advice. License: see [LICENSE](LICENSE) and
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
