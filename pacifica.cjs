// Pacifica perps (Solana), testnet only. Halley never holds a key here: every order is a message the user's own
// wallet signs (Ed25519 over compact, key-sorted JSON, the venue's signing scheme), and this server only relays the
// exact message it built and the user signed. Reading positions, prices and accounts needs no signature.
"use strict";
const API = process.env.PACIFICA_API || "https://test-api.pacifica.fi/api/v1";
if (!/\/\/test-api\./.test(API)) throw new Error("Pacifica: testnet only");
const BUILDER_CODE = process.env.PACIFICA_BUILDER_CODE || null;   // set once the code is registered with Pacifica
const EXPIRY_MS = 90_000;                                           // a signed message is valid for 90 seconds

/* reads: a short cache per path (one request often reads the same account several times) and a retry when the venue
   rate-limits; the ttl is per kind of data, so balances and positions stay fresh */
const GETS = new Map();
const ttlOf = (path) => /^\/funding_rate|^\/info(\?|$)|^\/book/.test(path) ? (path.startsWith("/book") ? 3e3 : 60e3) : /^\/(trades|funding)\/history/.test(path) ? 15e3 : 2e3;
async function get(path) {
  const hit = GETS.get(path);
  if (hit && Date.now() - hit.at < ttlOf(path)) return hit.p;
  const p = (async () => {
    for (let k = 0; ; k++) {
      const r = await fetch(API + path, { signal: AbortSignal.timeout(8000), headers: { accept: "application/json" } });
      if (r.status === 429 && k < 3) { await new Promise((ok) => setTimeout(ok, 700 * (k + 1) + Math.random() * 400)); continue; }
      const j = await r.json().catch(() => null);
      if (r.status === 404) return null;
      if (!r.ok || !j?.success) throw Object.assign(new Error("pacifica_" + r.status), { status: r.status === 429 ? 503 : 502 });
      return j.data;
    }
  })();
  GETS.set(path, { at: Date.now(), p });
  p.catch(() => GETS.delete(path));
  if (GETS.size > 2000) for (const [k, v] of GETS) if (Date.now() - v.at > 60e3) GETS.delete(k);
  return p;
}
/** Forget cached reads of an account after it trades, so the next read sees the change. */
const forget = (addr) => { for (const k of GETS.keys()) if (k.includes(addr)) GETS.delete(k); };
async function post(path, body) {
  if (body?.account) forget(body.account);
  const r = await fetch(API + path, { method: "POST", signal: AbortSignal.timeout(10000), headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw Object.assign(new Error("venue_rejected"), { status: 409, detail: String(j.error ?? r.status).slice(0, 200) });
  return j.data ?? j;
}

/* market list and prices, cached briefly */
let INFO = { at: 0, v: null }, PRICES = { at: 0, v: null };
async function markets() {
  if (INFO.v && Date.now() - INFO.at < 300e3) return INFO.v;
  const rows = (await get("/info")) ?? [];
  const m = {};
  for (const x of rows) if (x.instrument_type === "perpetual" || !x.instrument_type)
    m[x.symbol] = { symbol: x.symbol, lot: Number(x.lot_size), tick: Number(x.tick_size), maxLeverage: Number(x.max_leverage), minUsd: Number(x.min_order_size), isolatedOnly: Boolean(x.isolated_only) };
  INFO = { at: Date.now(), v: m };
  return m;
}
async function prices() {
  if (PRICES.v && Date.now() - PRICES.at < 10e3) return PRICES.v;
  const p = {};
  for (const x of (await get("/info/prices")) ?? []) p[x.symbol] = { mark: Number(x.mark), funding: Number(x.funding), nextFunding: Number(x.next_funding), oi: Number(x.open_interest) };
  PRICES = { at: Date.now(), v: p };
  return p;
}
const account = (addr) => get("/account?account=" + addr);
const settings = async (addr) => (await get("/account/settings?account=" + addr).catch(() => null))?.margin_settings ?? [];
const rawPositions = async (addr) => (await get("/positions?account=" + addr)) ?? [];

/** Liquidation price of an isolated position by the venue's own rules, when the venue does not return one:
 *  maintenance margin is half the initial margin at the market's maximum leverage. Venue accounting, not a model. */
function isolatedLiq(side, entry, qty, margin, maxLev) {
  const mmr = 1 / (2 * maxLev);
  if (!(qty > 0 && margin > 0)) return null;
  const p = side === "long" ? (qty * entry - margin) / (qty * (1 - mmr)) : (margin + qty * entry) / (qty * (1 + mmr));
  return p > 0 ? p : null;
}

/** Open positions in the shape Halley's risk card reads (same fields as Jupiter and Hyperliquid). */
async function positions(addr) {
  const [raw, mk, px, st] = await Promise.all([rawPositions(addr), markets(), prices(), settings(addr)]);
  return raw.map((p) => {
    const side = p.side === "ask" ? "short" : "long", qty = Math.abs(Number(p.amount)), entry = Number(p.entry_price);
    const mark = px[p.symbol]?.mark || null, m = mk[p.symbol], set = st.find((s) => s.symbol === p.symbol);
    const lev = Number(set?.leverage) || m?.maxLeverage || null, sizeUsd = qty * (mark || entry);
    const margin = p.isolated ? Number(p.margin) || (qty * entry) / (lev || 1) : sizeUsd / (lev || 1);
    const liq = Number(p.liquidation_price) || (p.isolated && m ? isolatedLiq(side, entry, qty, margin, m.maxLeverage) : null);
    const upnl = mark ? (side === "long" ? 1 : -1) * qty * (mark - entry) : null;
    return {
      venue: "pacifica", network: "testnet", id: p.symbol, coin: p.symbol, side, entry, qty, sizeUsd, collateralUsd: margin,
      leverage: margin > 0 ? sizeUsd / margin : lev, marginType: p.isolated ? "isolated" : "cross", liquidationPrice: liq,
      unrealizedPnl: upnl, mark, fundingHourly: Number.isFinite(px[p.symbol]?.nextFunding) ? px[p.symbol].nextFunding : null,
      openedAt: p.created_at ? new Date(p.created_at).toISOString() : null,
    };
  }).filter((p) => p.qty > 0);
}

/* signing: the message the wallet signs is compact JSON with every key sorted, as the venue's SDK builds it */
const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v;
function step(path, type, data, label) {
  const timestamp = Date.now();
  const message = JSON.stringify(sortKeys({ timestamp, expiry_window: EXPIRY_MS, type, data }));
  return { path, type, data, timestamp, label, message };
}
const roundDown = (x, lot) => { const d = Math.max(0, -Math.floor(Math.log10(lot) + 1e-9)); return (Math.floor(x / lot + 1e-9) * lot).toFixed(d); };
const roundPx = (x, tick) => { const d = Math.max(0, -Math.floor(Math.log10(tick) + 1e-9)); return (Math.round(x / tick) * tick).toFixed(d); };
const crypto = require("node:crypto");
const uuid = () => crypto.randomUUID();
function orderStep({ symbol, amount, side, reduceOnly, stop, tp, tick, slippage }, label) {
  const data = { symbol, amount, side, slippage_percent: slippage || "1", reduce_only: Boolean(reduceOnly), client_order_id: uuid() };
  if (stop) data.stop_loss = { stop_price: roundPx(stop, tick), client_order_id: uuid() };
  if (tp) data.take_profit = { stop_price: roundPx(tp, tick), client_order_id: uuid() };
  if (BUILDER_CODE && !reduceOnly) data.builder_code = BUILDER_CODE;
  return step("/orders/create_market", "create_market_order", data, label);
}
/** Send what the user signed: the request body is the account, the signature and the signed fields, nothing else. */
async function relay(user, s, signatureB58) {
  return post(s.path, { account: user, signature: signatureB58, timestamp: s.timestamp, expiry_window: EXPIRY_MS, ...s.data });
}

/** Resting limit order, with optional take-profit and stop-loss attached; good till cancelled. */
function limitStep({ symbol, amount, side, price, tp, sl, tick }, label) {
  const data = { symbol, price: roundPx(price, tick), amount, side, tif: "GTC", reduce_only: false, client_order_id: uuid() };
  if (tp) data.take_profit = { stop_price: roundPx(tp, tick), client_order_id: uuid() };
  if (sl) data.stop_loss = { stop_price: roundPx(sl, tick), client_order_id: uuid() };
  if (BUILDER_CODE) data.builder_code = BUILDER_CODE;
  return step("/orders/create", "create_order", data, label);
}
const cancelStep = (symbol, orderId, label) => step("/orders/cancel", "cancel_order", { symbol, order_id: Number(orderId) }, label);
const tpslStep = (symbol, posSide, tp, sl, tick, label) => {
  const data = { symbol, side: posSide === "long" ? "ask" : "bid" };
  if (tp) data.take_profit = { stop_price: roundPx(tp, tick), client_order_id: uuid() };
  if (sl) data.stop_loss = { stop_price: roundPx(sl, tick), client_order_id: uuid() };
  return step("/positions/tpsl", "set_position_tpsl", data, label);
};

/* spot markets (the hedge leg of a carry) and the order book */
let SPOT = { at: 0, v: null };
async function spotMarkets() {
  if (SPOT.v && Date.now() - SPOT.at < 300e3) return SPOT.v;
  const m = {};
  for (const x of (await get("/info")) ?? []) if (x.instrument_type === "spot")
    m[x.base_asset] = { symbol: x.symbol, base: x.base_asset, lot: Number(x.lot_size), tick: Number(x.tick_size), minUsd: Number(x.min_order_size) };
  SPOT = { at: Date.now(), v: m };
  return m;
}
/** Average price to take `qty` from the book on one side, or null if the book cannot fill it within `maxSlip`. */
async function fillPrice(symbol, side, qty, ref, maxSlip = 0.01) {
  const b = await get("/book?symbol=" + encodeURIComponent(symbol)).catch(() => null);
  const lv = (b?.l?.[side === "buy" ? 1 : 0] ?? []).map((x) => ({ p: Number(x.p), a: Number(x.a) }));
  let left = qty, cost = 0;
  for (const x of lv) { if (Math.abs(x.p / ref - 1) > maxSlip) break; const t = Math.min(left, x.a); cost += t * x.p; left -= t; if (left <= 1e-12) break; }
  return left > 1e-9 ? null : cost / qty;
}
/** Hourly funding of a market, newest first, as the venue recorded it. */
async function fundingHistory(symbol) {
  const rows = (await get("/funding_rate/history?symbol=" + encodeURIComponent(symbol)).catch(() => null)) ?? [];
  return rows.map((x) => ({ rate: Number(x.funding_rate), at: Number(x.created_at) })).filter((x) => Number.isFinite(x.rate));
}
const accountFunding = async (addr) => (await get("/funding/history?account=" + addr).catch(() => null)) ?? [];
const tradeHistory = async (addr) => (await get("/trades/history?account=" + addr).catch(() => null)) ?? [];
const openOrders = async (addr) => (await get("/orders?account=" + addr).catch(() => null)) ?? [];

/* agent wallet: a key the user authorises on the venue to sign orders for their account. It cannot withdraw to anyone
   but the owner, and the owner revokes it with one signed message. Halley keeps it sealed with AES-256-GCM under a key
   that lives only in the server's environment; without that key there is no automation. */
const SEAL = /^[0-9a-f]{64}$/i.test(process.env.AGENT_ENC_KEY || "") ? Buffer.from(process.env.AGENT_ENC_KEY, "hex") : null;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(buf) { let n = 0n; for (const x of buf) n = n * 256n + BigInt(x); let o = ""; while (n > 0n) { o = B58[Number(n % 58n)] + o; n /= 58n; } for (const x of buf) { if (x) break; o = "1" + o; } return o; }
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
function newAgent() {
  if (!SEAL) throw Object.assign(new Error("automation_off"), { status: 503 });
  const seed = crypto.randomBytes(32);
  const pub = crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).subarray(-32);
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", SEAL, iv), enc = Buffer.concat([c.update(seed), c.final()]);
  seed.fill(0);
  return { agent: b58(pub), sealed: Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64") };
}
function agentSign(sealed, message) {
  if (!SEAL) throw Object.assign(new Error("automation_off"), { status: 503 });
  const raw = Buffer.from(sealed, "base64"), d = crypto.createDecipheriv("aes-256-gcm", SEAL, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  const seed = Buffer.concat([d.update(raw.subarray(28)), d.final()]);
  try { return b58(crypto.sign(null, Buffer.from(message), crypto.createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: "der", type: "pkcs8" }))); }
  finally { seed.fill(0); }
}
/** Send a step signed by the agent wallet for `user`. Only orders and margin: the agent path never withdraws. */
const AGENT_PATHS = new Set(["/orders/create_market", "/positions/add_isolated_margin", "/positions/tpsl", "/orders/cancel"]);
async function relayAgent(user, agent, sealed, s) {
  if (!AGENT_PATHS.has(s.path)) throw new Error("agent_path");
  return post(s.path, { account: user, agent_wallet: agent, signature: agentSign(sealed, s.message), timestamp: s.timestamp, expiry_window: EXPIRY_MS, ...s.data });
}

module.exports = { API, BUILDER_CODE, isolatedLiq, markets, prices, account, settings, positions, step, orderStep, limitStep, cancelStep, tpslStep, relay, roundDown, roundPx,
  spotMarkets, fillPrice, fundingHistory, accountFunding, tradeHistory, openOrders, newAgent, relayAgent, automation: Boolean(SEAL) };
