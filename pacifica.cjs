// Pacifica perps (Solana), testnet only. Halley never holds a key here: every order is a message the user's own
// wallet signs (Ed25519 over compact, key-sorted JSON, the venue's signing scheme), and this server only relays the
// exact message it built and the user signed. Reading positions, prices and accounts needs no signature.
"use strict";
const API = process.env.PACIFICA_API || "https://test-api.pacifica.fi/api/v1";
if (!/\/\/test-api\./.test(API)) throw new Error("Pacifica: testnet only");
const BUILDER_CODE = process.env.PACIFICA_BUILDER_CODE || null;   // set once the code is registered with Pacifica
const EXPIRY_MS = 90_000;                                           // a signed message is valid for 90 seconds

async function get(path) {
  const r = await fetch(API + path, { signal: AbortSignal.timeout(8000), headers: { accept: "application/json" } });
  const j = await r.json().catch(() => null);
  if (r.status === 404) return null;
  if (!r.ok || !j?.success) throw Object.assign(new Error("pacifica_" + r.status), { status: 502 });
  return j.data;
}
async function post(path, body) {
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
const uuid = () => require("node:crypto").randomUUID();
function orderStep({ symbol, amount, side, reduceOnly, stop, tick }, label) {
  const data = { symbol, amount, side, slippage_percent: "1", reduce_only: Boolean(reduceOnly), client_order_id: uuid() };
  if (stop) data.stop_loss = { stop_price: roundPx(stop, tick), client_order_id: uuid() };
  if (BUILDER_CODE && !reduceOnly) data.builder_code = BUILDER_CODE;
  return step("/orders/create_market", "create_market_order", data, label);
}
/** Send what the user signed: the request body is the account, the signature and the signed fields, nothing else. */
async function relay(user, s, signatureB58) {
  return post(s.path, { account: user, signature: signatureB58, timestamp: s.timestamp, expiry_window: EXPIRY_MS, ...s.data });
}

module.exports = { API, BUILDER_CODE, markets, prices, account, settings, positions, step, orderStep, relay, roundDown, roundPx };
