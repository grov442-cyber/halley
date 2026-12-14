# halley-mcp

MCP server for Halley. It gives an AI agent the answers halley.live gives a perp trader on Solana and Hyperliquid:
the chance a position gets liquidated, before or after it is opened, and what to do about it.

| Tool | What it returns |
|---|---|
| `liquidation_odds` | coin, side, leverage, hold → chance the liquidation price is touched, the price, the highest leverage under the limit, a share link |
| `wallet_positions` | a Solana (Phoenix, Jupiter) or 0x (Hyperliquid) wallet → every open perp with the venue's liquidation price, odds and a plan |
| `phoenix_liquidations` | recent Phoenix liquidations grouped into events, with their transactions; `autopsy: true` adds Halley's odds before each |
| `funding_cover_quote` | three lines priced on 90 days of Hyperliquid hourly funding: chance funding costs your side more than each |
| `program_markets` | Halley's Solana program (devnet): markets that pay at the moment a Pyth price crosses the line, checked on chain |
| `forecast_record` | the public CSV of every scored forecast, to check the odds before trusting them |

The hosted endpoint (Basic and Builder) also acts: `open_cover` opens a cover market on a liquidation price,
`build_cover_tx` builds an unsigned devnet transaction for the key's wallet (buy YES or NO, claim, or sell YES to the
program right after a touch), `keep_covered` builds the one approve that renews cover at every close, and `submit_tx`
sends the transaction once your agent has signed it with that wallet. Halley never holds a key.

Builder plan adds `watch_wallet`, `list_watches`, `unwatch_wallet`: Halley checks a wallet every 5 minutes and POSTs JSON
to your https URL when its odds of liquidation in a day reach your line.

## Plans

| | Without a key | Basic | Builder |
|---|---|---|---|
| Price | 0 | 9 mUSDC / 30 days (included with Halley Pro) | 29 mUSDC / 30 days |
| Calls | 20 a day, 5 a minute | 2,000 a day, 30 a minute | 20,000 a day, 120 a minute |
| Tools | `liquidation_odds`, `program_markets`, `forecast_record` | all 6, plus cover tools when hosted | all, plus wallet watch with webhooks |
| Hosted endpoint `https://halley.live/mcp` | no | yes | yes |
| Keys, webhooks | | 1, 1 | 5, 10 |

Over the limit: +10,000 calls for 5 mUSDC. Past it Halley answers 429 with `retry-after`.
Paid in mUSDC on Solana devnet while Halley is on devnet.

Getting a key: sign in at [halley.live/app](https://halley.live/app#plan) with a Solana wallet (the signature verifies it),
pay a plan in one signature, create a key in Account, Plan, Keys for agents. It starts with `hly_` and is shown once.
Details: [halley.live/mcp](https://halley.live/mcp/). `HALLEY_URL` points the package at another deployment.

## Use

```sh
git clone https://github.com/grov442-cyber/halley && cd halley/mcp && npm install
```

Then add it to the agent's MCP config (Claude Desktop, Claude Code, Cursor and others):

Hosted, nothing to install (Basic or Builder):

```json
{ "mcpServers": { "halley": { "type": "http", "url": "https://halley.live/mcp", "headers": { "Authorization": "Bearer hly_your_key" } } } }
```

This package, on your machine (without `HALLEY_KEY` it runs as the trial):

```json
{ "mcpServers": { "halley": { "command": "node", "args": ["/path/to/halley/mcp/index.mjs"], "env": { "HALLEY_KEY": "hly_your_key" } } } }
```

From your own code, the same key over REST:

```sh
curl -H "Authorization: Bearer hly_your_key" "https://halley.live/api/check?asset=c:SOL&side=long&leverage=10&days=7"
```

Ask the agent: "What are the odds my SOL 10x long gets liquidated this week?", "Check wallet 0x… for risky positions",
"Show today's Phoenix liquidations and what Halley said before each".

MIT licence.
