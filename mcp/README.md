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

No key, nothing to sign: every tool reads Halley's public API. `HALLEY_URL` points it at another deployment.

## Use

```sh
git clone https://github.com/grov442-cyber/halley && cd halley/mcp && npm install
```

Then add it to the agent's MCP config (Claude Desktop, Claude Code, Cursor and others):

```json
{ "mcpServers": { "halley": { "command": "node", "args": ["/path/to/halley/mcp/index.mjs"] } } }
```

Ask the agent: "What are the odds my SOL 10x long gets liquidated this week?", "Check wallet 0x… for risky positions",
"Show today's Phoenix liquidations and what Halley said before each".

MIT licence.
