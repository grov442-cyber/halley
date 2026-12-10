#!/usr/bin/env node
// Halley MCP server: gives an agent the same answers halley.live gives a trader.
// Every tool reads Halley's API. With HALLEY_KEY (a key from halley.live/app#plan) all six tools run on your plan's limits;
// without it the server runs as a trial: three tools, 20 calls a day. Plans and how to connect: https://halley.live/mcp/
// Set HALLEY_URL to point at another deployment.
// MIT licence. Data: the venues' own APIs (Phoenix, Jupiter, Hyperliquid, Pacifica), Pyth, CoinGecko via Halley.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const BASE = (process.env.HALLEY_URL || "https://halley.live").replace(/\/$/, "");
const KEY = (process.env.HALLEY_KEY || "").trim();
const TRIAL = ["liquidation_odds", "program_markets", "forecast_record"];
const HINT = { 429: "limit reached", 401: "the key is not valid", 402: "the plan for this key has ended" };

async function get(path) {
  const r = await fetch(BASE + path, { headers: { accept: "application/json", "user-agent": "halley-mcp/1.0", ...(KEY ? { authorization: "Bearer " + KEY } : {}) }, signal: AbortSignal.timeout(60e3) });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
  if (!r.ok) {
    const wait = r.headers.get("retry-after");
    throw new Error(`Halley ${r.status}: ${body?.error ?? text.slice(0, 200)}${HINT[r.status] ? ` (${HINT[r.status]}${wait ? `, try again in ${wait} s` : ""}). ${KEY ? "Your plan" : "Get a key"}: https://halley.live/mcp/` : ""}`);
  }
  return body;
}
const out = (data, summary) => ({ content: [{ type: "text", text: (summary ? summary + "\n\n" : "") + JSON.stringify(data, null, 2) }] });
const pct = (x) => x == null ? "n/a" : (x * 100).toFixed(x < 0.01 ? 2 : 1) + "%";

const server = new McpServer({ name: "halley", version: "1.0.0" });
// without a key only the trial tools are listed
const reg = server.registerTool.bind(server);
server.registerTool = (name, ...rest) => (KEY || TRIAL.includes(name)) ? reg(name, ...rest) : undefined;

server.registerTool("liquidation_odds", {
  title: "Liquidation odds for a perp trade",
  description: "Chance a leveraged perp position gets its liquidation price touched before the hold ends, the liquidation price, and the highest leverage that keeps the chance under Halley's limit. Use before opening or adding to a position.",
  inputSchema: {
    coin: z.string().describe("Coin symbol, e.g. SOL, BTC, ETH, JUP"),
    side: z.enum(["long", "short"]),
    leverage: z.number().min(1).max(100),
    days: z.number().int().min(1).max(30).default(7).describe("How long the position is held"),
    entry: z.number().positive().optional().describe("Entry price; defaults to the price now"),
  },
}, async ({ coin, side, leverage, days, entry }) => {
  const p = new URLSearchParams({ asset: "c:" + coin.toUpperCase(), side, leverage: String(leverage), days: String(days) });
  if (entry) p.set("entry", String(entry));
  const r = await get("/api/check?" + p);
  const L = r.liquidation ?? {}, t = Array.isArray(L.touch) ? L.touch.at(-1) : L.touch;
  return out({ coin: r.asset?.symbol, price: r.asset?.price, side: r.side, leverage: r.leverage, entry: r.entry, closesAt: r.closesAt, liquidation: L,
      link: `${BASE}/c/${coin.toLowerCase()}-${leverage}x-${side}${days !== 7 ? "-" + days + "d" : ""}` },
    `${coin.toUpperCase()} ${leverage}x ${side} for ${days}d: ${pct(t)} chance the liquidation price ${L.price} is touched. Highest leverage under the limit: ${L.maxLeverage ?? "n/a"}x.`);
});

server.registerTool("wallet_positions", {
  title: "Open perp positions of a wallet, with risk",
  description: "Reads a wallet's open perp positions on Phoenix and Jupiter (Solana address) or Hyperliquid (0x address), each with the venue's own liquidation price, the odds of touching it over the next hours and days, and a plan to get under the limit (margin to add or size to cut).",
  inputSchema: { address: z.string().describe("Solana or 0x address") },
}, async ({ address }) => {
  const r = await get("/api/positions?address=" + encodeURIComponent(address.trim()));
  return out(r, `${r.positions?.length ?? 0} open position(s) on ${(r.venues ?? []).join(", ") || "no venue"}.`);
});

server.registerTool("phoenix_liquidations", {
  title: "Recent liquidations on Phoenix",
  description: "Liquidations on Phoenix perps (Solana mainnet) from Phoenix's public API, grouped into events, each with its transaction. With autopsy=true, each event also carries the odds Halley published for that level before it happened.",
  inputSchema: { coin: z.string().default("SOL"), autopsy: z.boolean().default(false) },
}, async ({ coin, autopsy }) => {
  const r = await get(`/api/phoenix/${autopsy ? "autopsy" : "liquidations"}?coin=${encodeURIComponent(coin)}`);
  return out(r, autopsy ? `${r.events?.length ?? 0} Phoenix ${coin} liquidation event(s) with Halley's odds before each.` : `${r.count ?? 0} recent Phoenix ${coin} liquidation(s).`);
});

server.registerTool("funding_cover_quote", {
  title: "Price cover against a funding spike",
  description: "For a coin, side and hold, three lines priced on 90 days of Hyperliquid hourly funding: the chance funding over the term costs that side more than each line. A YES share on Halley pays 1 mUSDC if it does.",
  inputSchema: { coin: z.string(), side: z.enum(["long", "short"]), days: z.union([z.literal(1), z.literal(3), z.literal(7)]).default(7) },
}, async ({ coin, side, days }) => {
  const r = await get(`/api/fcover/quote?coin=${encodeURIComponent(coin)}&side=${side}&days=${days}`);
  return out(r, r.options?.map((o) => `over ${(o.line * 100).toFixed(3)}%: ${pct(o.p)}`).join("; "));
});

server.registerTool("program_markets", {
  title: "Halley's on-chain cover markets",
  description: "Markets resolved by Halley's Solana program (devnet) on Pyth prices: each pays YES at the moment a Pyth price crosses its line, checked on chain. Lists the program id, the feeds and the open markets.",
  inputSchema: {},
}, async () => out(await get("/api/guard")));

server.registerTool("forecast_record", {
  title: "Halley's scored forecast record",
  description: "How well Halley's liquidation odds have done: every live check scored against what the price did (Brier score, calibration). Returns the public CSV's first rows and its link.",
  inputSchema: { rows: z.number().int().min(1).max(200).default(20) },
}, async ({ rows }) => {
  const r = await fetch(BASE + "/api/checks.csv", { headers: { "user-agent": "halley-mcp/1.0", ...(KEY ? { authorization: "Bearer " + KEY } : {}) }, signal: AbortSignal.timeout(60e3) });
  if (!r.ok) throw new Error(`Halley ${r.status}${HINT[r.status] ? ` (${HINT[r.status]}). https://halley.live/mcp/` : ""}`);
  const text = await r.text();
  return { content: [{ type: "text", text: `Full file: ${BASE}/api/checks.csv\n\n` + text.split("\n").slice(0, rows + 1).join("\n") }] };
});

await server.connect(new StdioServerTransport());
