// Halley: one service, front and back together. Closed deployment: never pushed to GitHub.
// Market data comes only from CoinGecko through this server (key in env). Every probability, risk and verdict comes from the closed Halley engine API; this app holds no model.
// Env: COINGECKO_API_KEY, COINGECKO_PLAN=pro|demo, ENGINE_URL, ENGINE_KEY (optional), PORT.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify as edVerify } from "node:crypto";
import { extname, join, normalize } from "node:path";
import { createRequire } from "node:module";
import { q, migrate, pool } from "./db.ts";
const dbq = q;
import { initLadder } from "./ladder.ts";
import { type Platt, clampP, logit, sigm, plattOf, fitPlatt, recalScore } from "./calib.ts";
import { migrateWatch, fillRegistry, snapshotRound, watchSummary, recheckLiquidations, settleWarnings, watchLedger } from "./watch.ts";
import { initLp, seedWithLoad } from "./lp.ts";
const chain = createRequire(import.meta.url)("./chain.cjs");
const venues = createRequire(import.meta.url)("./positions.cjs");
const guard = createRequire(import.meta.url)("./guard.cjs");
const pac = createRequire(import.meta.url)("./pacifica.cjs");
const hl = createRequire(import.meta.url)("./hyperliquid.cjs");

const PORT = Number(process.env.PORT ?? 8080);
const CG_KEY = process.env.COINGECKO_API_KEY ?? "";
const CG_PRO = (process.env.COINGECKO_PLAN ?? "pro") === "pro";
const CG_BASE = process.env.COINGECKO_BASE_URL || (CG_PRO ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3");
const CG_HEADER = CG_PRO ? "x-cg-pro-api-key" : "x-cg-demo-api-key";
const ENGINE = { url: process.env.ENGINE_URL, key: process.env.ENGINE_KEY, timeoutMs: 4000 };
const PUBLIC = join(import.meta.dirname, "public");
const SESSION_SECRET = process.env.SESSION_SECRET || randomBytes(32).toString("hex"); // set in Railway so sessions survive restarts
const BUILD = (process.env.RAILWAY_DEPLOYMENT_ID ?? String(Date.now())).slice(0, 12);
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL ?? "";

/* ---------------- tiny cache ---------------- */
const cache = new Map<string, { at: number; v: unknown }>();
async function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.v as T;
  const v = await fn();
  cache.set(key, { at: Date.now(), v });
  if (cache.size > 2000) cache.delete(cache.keys().next().value!);
  return v;
}

/* ---------------- CoinGecko (server only) ---------------- */
class HttpError extends Error { status: number; constructor(status: number, msg: string) { super(msg); this.status = status; } }
async function cg(path: string): Promise<any> {
  if (!CG_KEY) throw new HttpError(503, "data_not_configured");
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(CG_BASE + path, { headers: { [CG_HEADER]: CG_KEY, accept: "application/json" }, signal: ctrl.signal });
    if (res.status === 429) throw new HttpError(503, "data_rate_limited");
    if (res.status === 404) throw new HttpError(404, "not_found");
    if (!res.ok) throw new HttpError(502, "data_error");
    return await res.json();
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, "data_unreachable");
  } finally { clearTimeout(t); }
}

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

interface TokenInfo { mint: string; symbol: string; name: string; price: number; pool: string; pools: string[]; liquidityUsd: number; change24h: number | null; }

/** Main pool = most traded in 24h among pools with real liquidity; reserve alone is easy to fake on thin pools. */
async function tokenInfo(mint: string): Promise<TokenInfo> {
  if (!MINT.test(mint)) throw new HttpError(400, "bad_mint");
  return cached("tok:" + mint, 5 * 60e3, async () => {
    const j = await cg(`/onchain/networks/solana/tokens/${mint}/pools?page=1&include=base_token,quote_token`);
    const vol = (p: any) => Number(p.attributes?.volume_usd?.h24 ?? 0);
    const pools = (j.data ?? []).filter((p: any) => Number(p.attributes?.reserve_in_usd) > 1000 && vol(p) > 0);
    if (!pools.length) throw new HttpError(404, "no_pool");
    pools.sort((a: any, b: any) => vol(b) - vol(a));
    const p = pools[0], a = p.attributes;
    const baseId = p.relationships?.base_token?.data?.id ?? "";
    const isBase = baseId.endsWith(mint);
    const inc = (j.included ?? []).find((x: any) => x.attributes?.address === mint)?.attributes ?? {};
    const price = Number(isBase ? a.base_token_price_usd : a.quote_token_price_usd);
    const isSol = mint === "So11111111111111111111111111111111111111112";
    return { mint, symbol: isSol ? "SOL" : inc.symbol ?? "?", name: isSol ? "Solana" : inc.name ?? "Unknown", price, pool: a.address,
      pools: pools.slice(0, 4).map((x: any) => x.attributes.address),
      liquidityUsd: Number(a.reserve_in_usd), change24h: isBase && a.price_change_percentage?.h24 != null ? Number(a.price_change_percentage.h24) : null };
  });
}

/** Daily closes for the token, oldest first, priced in USD. Tries the most traded pools until one has 30+ days. */
async function dailyCloses(t: TokenInfo): Promise<number[]> {
  return cached("ohlc:" + t.mint, 30 * 60e3, async () => {
    let best: number[] = [];
    for (const pool of t.pools ?? [t.pool]) {
      const j = await cg(`/onchain/networks/solana/pools/${pool}/ohlcv/day?aggregate=1&limit=365&currency=usd&token=${t.mint}`);
      const rows: number[][] = j.data?.attributes?.ohlcv_list ?? [];
      const closes = rows.map(r => Number(r[4])).filter(v => v > 0).reverse();
      if (closes.length > best.length) best = closes;
      if (best.length >= 120) break;
    }
    if (best.length < 30) throw new HttpError(422, "short_history");
    return best;
  });
}

async function search(q: string) {
  return cached("s:" + q.toLowerCase(), 10 * 60e3, async () => {
    const j = await cg(`/onchain/search/pools?query=${encodeURIComponent(q)}&network=solana&include=base_token`);
    const seen = new Set<string>(), out: any[] = [];
    for (const p of j.data ?? []) {
      const tok = (j.included ?? []).find((x: any) => x.id === p.relationships?.base_token?.data?.id)?.attributes;
      if (!tok || seen.has(tok.address)) continue;
      seen.add(tok.address);
      out.push({ mint: tok.address, symbol: tok.symbol, name: tok.name, price: Number(p.attributes.base_token_price_usd), liquidityUsd: Number(p.attributes.reserve_in_usd) });
      if (out.length >= 8) break;
    }
    return out;
  });
}

/* ---------------- closed engine status (no address or key ever leaves the server) ---------------- */
async function engineStatus(): Promise<string> {
  if (!ENGINE.url || !ENGINE.key) return "off";
  return cached("engine:status", 60e3, async () => {
    try {
      const r = await fetch(ENGINE.url!.replace(/\/+$/, "") + "/v1/universe", { headers: { "x-engine-key": ENGINE.key! }, signal: AbortSignal.timeout(4000) });
      return r.ok ? "ok" : r.status === 401 ? "unauthorized" : r.status === 503 ? "not_ready" : "error_" + r.status;
    } catch { return "unreachable"; }
  });
}

/* ---------------- pricing: every probability comes from the Halley engine ---------------- */
const unavailable = () => new HttpError(503, "engine_unavailable");
async function odds(mint: string, strike: number, days: number) {
  if (!(days >= 1 && days <= 30)) throw new HttpError(400, "bad_days");
  const t = await tokenInfo(mint);
  if (!(strike > 0 && strike < t.price * 20 && strike > t.price / 20)) throw new HttpError(400, "bad_strike");
  const closes = await dailyCloses(t);
  const hours = days * 24;
  const sym = t.symbol.toUpperCase(), known = (await universe()).has(sym);
  const body: any = { asset: known ? sym : "X" + t.mint.slice(0, 10), spot: t.price, strike, hours };
  if (!known) body.dailyCloses = closes.slice(-400);
  const r = await engine("/v1/odds", body);
  if (!r || !Number.isFinite(r.above)) throw unavailable();
  return {
    token: t, strike, days, closesAt: new Date(Date.now() + hours * 3600e3).toISOString(),
    above: r.above, below: r.below, seedBps: r.pmAmmSeedBps, source: r.source ?? "engine",
    calibration: r.calibration?.coverage80 != null ? { coverage80: r.calibration.coverage80, n: r.calibration.n } : null,
    history: closes.slice(-60),
  };
}

/* ---------------- board: popular Solana tokens priced now ---------------- */
const BOARD = [
  { mint: "So11111111111111111111111111111111111111112", days: 7, k: 1.05 },
  { mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", days: 5, k: 1.10 },
  { mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", days: 2, k: 0.85 },
  { mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", days: 10, k: 1.20 },
  { mint: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL", days: 3, k: 1.05 },
  { mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", days: 1, k: 0.95 },
  { mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", days: 13, k: 1.03 },
];
async function board() {
  return cached("board", 10 * 60e3, async () => {
    const out: any[] = [];
    for (const b of BOARD) {
      try {
        const t = await tokenInfo(b.mint);
        const strike = Number((t.price * b.k).toPrecision(4));
        const o = await odds(b.mint, strike, b.days);
        out.push({ mint: b.mint, symbol: t.symbol, name: t.name, price: t.price, strike, dir: b.k >= 1 ? "above" : "below",
          days: b.days, fair: b.k >= 1 ? o.above : o.below, liquidityUsd: t.liquidityUsd, source: o.source });
      } catch { /* skip a token we cannot price right now */ }
    }
    return out;
  });
}


/* ---------------- long-tail radar: the Solana pools CoinGecko sees trending, priced by the engine ----------------
   Every 5 minutes: trending pools (1h and 24h) and the most traded pools on Solana from CoinGecko onchain,
   then for each token its main pool, a year of daily candles and the engine's chance of a 20% move.
   A 20% drop is roughly where a 5x long is liquidated; a 20% rise is the same for a 5x short. */
const RADAR_SKIP = new Set(["USDC", "USDT", "SOL", "WSOL", "USD1", "PYUSD", "USDS", "USDG", "JUPSOL", "MSOL", "JITOSOL", "BSOL", "INF", "BNSOL", "CBBTC", "WBTC", "WETH"]);
let RADAR: { at: string | null; scanned: number; rows: any[] } = { at: null, scanned: 0, rows: [] };
async function radarTick() {
  if (!CG_KEY || !ENGINE.url) return;
  const lists: [string, string][] = [
    ["/onchain/networks/solana/trending_pools?include=base_token&page=1&duration=1h", "trending 1h"],
    ["/onchain/networks/solana/trending_pools?include=base_token&page=1&duration=24h", "trending 24h"],
    ["/onchain/networks/solana/pools?include=base_token&page=1&sort=h24_volume_usd_desc", "top volume"],
  ];
  const seen = new Map<string, { mint: string; symbol: string; name: string; tag: string; volume24h: number }>();
  let scanned = 0;
  for (const [path, tag] of lists) {
    let j: any; try { j = await cg(path); } catch { continue; }
    for (const pool of j.data ?? []) {
      scanned++;
      const a = pool.attributes ?? {};
      const tok = (j.included ?? []).find((x: any) => x.id === pool.relationships?.base_token?.data?.id)?.attributes;
      if (!tok?.address || seen.has(tok.address) || RADAR_SKIP.has(String(tok.symbol ?? "").toUpperCase())) continue;
      if (Number(a.reserve_in_usd) < 100e3 || Number(a.volume_usd?.h24) < 250e3) continue;
      seen.set(tok.address, { mint: tok.address, symbol: tok.symbol, name: tok.name, tag, volume24h: Number(a.volume_usd?.h24) });
    }
  }
  const rows: any[] = [];
  for (const c of [...seen.values()].slice(0, 24)) {
    try {
      const t = await tokenInfo(c.mint);
      const down = await odds(c.mint, Number((t.price * 0.8).toPrecision(6)), 1);
      const down7 = await odds(c.mint, Number((t.price * 0.8).toPrecision(6)), 7);
      const up7 = await odds(c.mint, Number((t.price * 1.2).toPrecision(6)), 7);
      rows.push({ mint: c.mint, symbol: t.symbol, name: t.name, tag: c.tag, price: t.price, change24h: t.change24h,
        liquidityUsd: t.liquidityUsd, volume24h: c.volume24h, days: down.history?.length ? (await dailyCloses(t)).length : null,
        long5x: { d1: down.below, d7: down7.below }, short5x: { d7: up7.above } });
    } catch { /* new tokens without 30 days of candles are skipped, not guessed */ }
  }
  if (rows.length) RADAR = { at: new Date().toISOString(), scanned, rows };
}
setTimeout(() => radarTick().catch(e => console.error("radar", e?.message)), 20e3);
setInterval(() => radarTick().catch(e => console.error("radar", e?.message)), 5 * 60e3);

/* ---------------- sign in with a Solana wallet ---------------- */
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58decode(s: string): Buffer {
  let n = 0n; for (const c of s) { const i = B58.indexOf(c); if (i < 0) throw new HttpError(400, "bad_base58"); n = n * 58n + BigInt(i); }
  const bytes: number[] = []; while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== "1") break; bytes.unshift(0); }
  return Buffer.from(bytes);
}
const ED_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
function verifyEd25519(address: string, message: Buffer, sig: Buffer) {
  const raw = b58decode(address); if (raw.length !== 32 || sig.length !== 64) return false;
  const key = createPublicKey({ key: Buffer.concat([ED_PREFIX, raw]), format: "der", type: "spki" });
  return edVerify(null, message, key, sig);
}
const sign = (v: string) => createHmac("sha256", SESSION_SECRET).update(v).digest("base64url");
function token(payload: object) { const b = Buffer.from(JSON.stringify(payload)).toString("base64url"); return b + "." + sign(b); }
function untoken(t?: string): any {
  if (!t) return null; const [b, s] = t.split("."); if (!b || !s) return null;
  const a = Buffer.from(sign(b)), c = Buffer.from(s); if (a.length !== c.length || !timingSafeEqual(a, c)) return null;
  const p = JSON.parse(Buffer.from(b, "base64url").toString()); return p.exp > Date.now() ? p : null;
}
function cookies(req: IncomingMessage) { const out: Record<string, string> = {}; for (const part of (req.headers.cookie ?? "").split(";")) { const i = part.indexOf("="); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } return out; }
const COOKIE = (v: string, maxAge: number) => `hl_s=${v}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
function signInMessage(host: string, address: string, nonce: string, issuedAt: string) {
  return `${host} wants you to sign in with your Solana account:\n${address}\n\nSign in to Halley. This does not send a transaction or cost anything.\n\nURI: https://${host}\nVersion: 1\nChain ID: devnet\nNonce: ${nonce}\nIssued At: ${issuedAt}`;
}
async function body(req: IncomingMessage): Promise<any> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const c of req) { size += c.length; if (size > 16384) throw new HttpError(413, "too_large"); chunks.push(c as Buffer); }
  try { return JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch { throw new HttpError(400, "bad_json"); }
}
function sameOrigin(req: IncomingMessage) {
  const o = req.headers.origin; if (!o) return false;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}

/* ---------------- closed engine: calls (address and key stay on the server) ---------------- */
async function engine(path: string, body?: unknown): Promise<any | null> {
  if (!ENGINE.url || !ENGINE.key) return null;
  try {
    const r = await fetch(ENGINE.url.replace(/\/+$/, "") + path, { method: body ? "POST" : "GET",
      headers: { "x-engine-key": ENGINE.key, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}
/* closed engine view on direction (ENGINE_TRADERS=1): the engine may shift its distribution toward a proven view. The
   product keeps using the unshifted odds (the recalibration was fitted on them); the shifted odds are logged next to them
   as a second arm of the live test, and the product switches only after that arm wins on the rule published in /api/quality. */
const TRADERS = process.env.ENGINE_TRADERS === "1";
const tfOf = (hours: number) => hours <= 12 ? "4H" : hours <= 72 ? "1D" : "7D";
/** /v1/risk answer with the view: product numbers stay raw, the shifted touch goes to `dir` */
function unshift(r: any) {
  if (!r?.traders?.applied || !r.raw) return r && { ...r, dir: null, shift: null };
  return { ...r, touchProbability: r.raw.touchProbability, maxLeverageForRisk: r.raw.maxLeverageForRisk ?? r.maxLeverageForRisk,
    dir: Number(r.touchProbability), shift: { tf: r.traders.horizon, value: Number(r.traders.shift), pSide: r.traders.pSide } };
}
async function directionOf(asset: string, hours: number) {
  if (!TRADERS) return null;
  const t = await cached("traders:" + asset, 60e3, () => engine("/v1/traders?asset=" + asset)).catch(() => null);
  const tf = tfOf(hours), h = t?.horizons?.[tf];
  if (!h) return null;
  return { tf, view: h.view, pUp: h.pUp ?? null, pSide: h.pSide ?? null, voters: h.voters ?? null, target: h.target ?? null,
    invalidation: h.invalidation ?? null, proven: Boolean(h.proven), live: t.record?.[tf]?.live ?? null, label: "closed engine view on direction" };
}
/** P(target before stop) for log-price with drift mu and variance s2 per hour; dS, dT are log distances (no drift: dS/(dS+dT)) */
function firstHit(dS: number, dT: number, mu: number, s2: number) {
  const k = 2 * mu / s2;
  if (!Number.isFinite(k) || Math.abs(k * (dS + dT)) < 1e-6) return dS / (dS + dT);
  return (1 - Math.exp(k * dS)) / (Math.exp(-k * dT) - Math.exp(k * dS));
}
let UNIVERSE: { at: number; set: Set<string> } | null = null;
async function universe(): Promise<Set<string>> {
  if (UNIVERSE && Date.now() - UNIVERSE.at < 3600e3) return UNIVERSE.set;
  const u = await engine("/v1/universe");
  const set = new Set<string>((u?.assets ?? []).map((a: any) => String(a.asset)));
  if (set.size) UNIVERSE = { at: Date.now(), set };
  return set;
}

/* ---------------- assets: any coin the engine knows (c:SYMBOL) or any Solana token (mint) ---------------- */
// Canonical Solana mints of coins the engine models; any other mint is long tail and gets the open model.
const SOL_ENGINE: Record<string, string> = {
  So11111111111111111111111111111111111111112: "SOL", JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: "JUP",
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: "BONK", EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: "WIF",
  jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL: "JTO", HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3: "PYTH",
  "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R": "RAY", rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof: "RENDER",
  "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN": "TRUMP", "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv": "PENGU",
  KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS: "KMNO",
};
interface Asset { key: string; symbol: string; name: string; price: number; engine: string | null; mint?: string; cgId?: string; liquidityUsd?: number; }
async function cgCoin(sym: string): Promise<{ id: string; name: string; rank: number | null }> {
  return cached("cgid:" + sym, 864e5, async () => {
    const j = await cg(`/search?query=${encodeURIComponent(sym)}`);
    const c = (j.coins ?? []).filter((x: any) => String(x.symbol).toUpperCase() === sym)
      .sort((a: any, b: any) => (a.market_cap_rank ?? 1e9) - (b.market_cap_rank ?? 1e9))[0];
    if (!c) throw new HttpError(404, "unknown_asset");
    return { id: c.id, name: c.name, rank: c.market_cap_rank ?? null };
  });
}
/** Coin logo from CoinGecko, fetched by the server and cached, so the browser never calls CoinGecko. */
const ICONS = new Map<string, { type: string; body: Buffer } | null>();
const ICON_HOSTS = /^https:\/\/(assets|coin-images)\.coingecko\.com\//;
async function coinIcon(sym: string, mint: string) {
  sym = sym.replace(/^\$/, "").toUpperCase();
  const key = MINT.test(mint) ? "m:" + mint : /^[A-Z0-9]{1,12}$/.test(sym) ? "s:" + sym : "";
  if (!key) return null;
  if (ICONS.has(key)) return ICONS.get(key)!;
  let url: string | undefined;
  try {
    if (key.startsWith("s:")) {
      const j = await cached("cgsearch:" + sym, 864e5, () => cg(`/search?query=${encodeURIComponent(sym)}`));
      const c = (j.coins ?? []).filter((x: any) => String(x.symbol).toUpperCase() === sym).sort((a: any, b: any) => (a.market_cap_rank ?? 1e9) - (b.market_cap_rank ?? 1e9))[0];
      url = c?.large ?? c?.thumb;
    } else {
      const j = await cached("cgtok:" + mint, 864e5, () => cg(`/onchain/networks/solana/tokens/${mint}`));
      url = j?.data?.attributes?.image_url;
    }
  } catch {}
  let out: { type: string; body: Buffer } | null = null;
  if (url && ICON_HOSTS.test(url)) {
    try {
      const r = await fetch(url.replace("/large/", "/small/"), { signal: AbortSignal.timeout(6000) });
      const type = r.headers.get("content-type") ?? "";
      if (r.ok && /^image\/(png|jpeg|webp|gif)/.test(type)) { const body = Buffer.from(await r.arrayBuffer()); if (body.length < 300_000) out = { type, body }; }
    } catch {}
  }
  if (ICONS.size > 500) ICONS.delete(ICONS.keys().next().value!);
  ICONS.set(key, out);
  return out;
}
async function assetInfo(key: string): Promise<Asset> {
  if (key.startsWith("c:")) {
    const sym = key.slice(2).toUpperCase();
    if (!/^[A-Z0-9]{1,12}$/.test(sym)) throw new HttpError(404, "unknown_asset");
    const inEngine = (await universe()).has(sym);
    const { id, name, rank } = await cgCoin(sym);
    if (!inEngine && !(rank && rank <= 300)) throw new HttpError(404, "unknown_asset");   // outside the engine list: top-300 coins on the open model
    const p = await cached("px:" + id, 60e3, () => cg(`/simple/price?ids=${id}&vs_currencies=usd`));
    const price = Number(p?.[id]?.usd);
    if (!(price > 0)) throw new HttpError(502, "data_error");
    return { key: "c:" + sym, symbol: sym, name, price, engine: inEngine ? sym : null, cgId: id };
  }
  const t = await tokenInfo(key);
  const eng = SOL_ENGINE[key] && (await universe()).has(SOL_ENGINE[key]) ? SOL_ENGINE[key] : null;
  return { key, symbol: t.symbol, name: t.name, price: t.price, engine: eng, mint: key, liquidityUsd: t.liquidityUsd };
}
async function assetCloses(a: Asset): Promise<number[]> {
  if (a.mint) return dailyCloses(await tokenInfo(a.mint));
  return cached("cgcl:" + a.cgId, 3600e3, async () => {
    const j = await cg(`/coins/${a.cgId}/market_chart?vs_currency=usd&days=365&interval=daily`);
    return (j.prices ?? []).map((p: number[]) => Number(p[1])).filter((v: number) => v > 0);
  });
}
const engineName = (a: Asset) => a.engine ?? "X" + (a.mint ?? a.key.replace(/[^A-Za-z0-9]/g, "")).slice(0, 10);

/* ---------------- risk on the engine (open model on CoinGecko history for the long tail) ---------------- */
const MM = 0.005, MAX_RISK = 0.05;
async function riskOf(a: Asset, side: "long" | "short", entry: number, leverage: number, hours: number, closes?: number[], maxRisk = MAX_RISK) {
  const k = recalOn(a.engine ? "engine" : "open");
  // with recalibration on, the leverage limit is asked at the raw odds that map to maxRisk after recalibration
  const rawMax = k ? clampP(sigm((logit(maxRisk) - k.a) / k.b)) : maxRisk;
  const body: any = { asset: engineName(a), spot: a.price, entry, leverage, side, hours, maintenanceMargin: MM, maxRisk: rawMax };
  if (!a.engine) body.dailyCloses = (closes ?? await assetCloses(a)).slice(-400);
  else if (TRADERS) body.view = "traders";
  let r = unshift(await engine("/v1/risk", body));
  if (!r || !Number.isFinite(r.touchProbability)) throw unavailable();
  // history anchor: the shown odds are 0.5 * raw + 0.5 * the history rate, so the leverage limit is asked again at the raw
  // odds that keep the anchored odds under maxRisk (history rate taken at the first limit: farther levels only lower it)
  if (!k && RECAL[a.engine ? "engine" : "open"]?.mode === "anchor" && Number(r.maxLeverageForRisk) > 1) {
    const L = Number(r.maxLeverageForRisk), dL = Math.log(side === "long" ? 1 - 1 / L + MM : 1 + 1 / L - MM), b0 = histRate(dL, hours);
    if (b0 != null && Number.isFinite(dL)) {
      const r2 = unshift(await engine("/v1/risk", { ...body, maxRisk: Math.max(5e-4, 2 * maxRisk - b0) }).catch(() => null));
      if (r2 && Number.isFinite(r2.touchProbability)) r = { ...r, maxLeverageForRisk: r2.maxLeverageForRisk };
    }
  }
  const mdl = a.engine ? "engine" : "open", dist = r.liquidationPrice > 0 ? Math.log(r.liquidationPrice / a.price) : NaN;
  const bl = k || !Number.isFinite(dist) ? null : RECAL[mdl]?.mode === "anchor" ? anchored(r.touchProbability, dist, hours) : blendOf(mdl, r.touchProbability, dist, hours);
  const raw = r.touchProbability;
  const touch = k ? plattOf(k, raw) : bl ?? raw;
  return { liquidationPrice: r.liquidationPrice, touch, touchRaw: raw, recalibrated: Boolean(k) || bl != null,
    maxLeverage: r.maxLeverageForRisk ?? null, source: r.source ?? "engine", calibration: r.calibration ?? null, touchDirection: r.dir ?? null, shift: r.shift ?? null };
}
/** Chance the price touches `barrier` before `hours` pass. The barrier is posed to the engine as a liquidation level. */
async function touchOf(a: Asset, barrier: number, hours: number, closes?: number[]) {
  const S = a.price, below = barrier < S;
  const lev = below ? 1 / (1 + MM - barrier / S) : 1 / (barrier / S - 1 + MM);
  if (!(lev >= 1 && lev <= 100)) throw new HttpError(400, "bad_level");
  const r = await riskOf(a, below ? "long" : "short", S, lev, hours, closes);
  return { p: r.touch, source: r.source };
}

/* ---------------- CoinGecko context for a trade: depth for listed coins, pool and holder checks for the long tail ---------------- */
/** Order-book depth from CoinGecko tickers: dollars it takes to move the price 2% on the coin's ten busiest markets. */
async function cgDepth(sym: string) {
  return cached("depth:" + sym, 10 * 60e3, async () => {
    const { id } = await cgCoin(sym);
    const j = await cg(`/coins/${id}/tickers?depth=true&order=volume_desc&page=1`);
    const ts = (j.tickers ?? []).filter((t: any) => Number(t.cost_to_move_down_usd) > 0 && !t.is_stale && !t.is_anomaly).slice(0, 10);
    if (!ts.length) return null;
    return { markets: ts.length, downUsd: ts.reduce((s: number, t: any) => s + Number(t.cost_to_move_down_usd), 0), upUsd: ts.reduce((s: number, t: any) => s + Number(t.cost_to_move_up_usd || 0), 0),
      spreadPct: ts.reduce((s: number, t: any) => s + Number(t.bid_ask_spread_percentage || 0), 0) / ts.length, source: "CoinGecko tickers, 2% depth" };
  });
}
/** Long tail: what can make a small token jump that its price history does not show. Facts from CoinGecko onchain, no score of our own. */
async function tailCheck(mint: string) {
  return cached("tail:" + mint, 10 * 60e3, async () => {
    const t = await tokenInfo(mint);
    const [info, pool] = await Promise.all([
      cg(`/onchain/networks/solana/tokens/${mint}/info`).catch(() => null),
      cg(`/onchain/networks/solana/pools/${t.pool}`).catch(() => null),
    ]);
    const ia = info?.data?.attributes ?? {}, pa = pool?.data?.attributes ?? {};
    const top10 = Number(ia.holders?.distribution_percentage?.top_10);
    const ageDays = pa.pool_created_at ? (Date.now() - Date.parse(pa.pool_created_at)) / 864e5 : null;
    const tx = pa.transactions?.h24 ?? {};
    const sale10k = t.liquidityUsd > 0 ? 10_000 / (t.liquidityUsd / 2) : null;      // constant-product pool: a $10K sale against half the reserve
    const flags: string[] = [];
    if (t.liquidityUsd < 250_000) flags.push("thin_pool");
    if (Number.isFinite(top10) && top10 > 50) flags.push("concentrated_holders");
    if (ia.mint_authority && ia.mint_authority !== "no") flags.push("mint_authority");
    if (ia.freeze_authority && ia.freeze_authority !== "no") flags.push("freeze_authority");
    if (ageDays != null && ageDays < 30) flags.push("young_pool");
    return { liquidityUsd: t.liquidityUsd, volume24hUsd: Number(pa.volume_usd?.h24) || null, sale10kPct: sale10k, holders: Number(ia.holders?.count) || null,
      top10Pct: Number.isFinite(top10) ? top10 : null, gtScore: Number(ia.gt_score) || null, ageDays, buys24h: Number(tx.buys) || null, sells24h: Number(tx.sells) || null,
      flags, source: "CoinGecko onchain" };
  });
}
/** Underwriters are not asked to cover a token whose issuer can still mint more or freeze accounts: that risk is not in any price history. */
async function issuerGuard(mint: string) {
  const t = await tailCheck(mint).catch(() => null);
  if (t?.flags.includes("mint_authority") || t?.flags.includes("freeze_authority")) throw new HttpError(422, "issuer_controls");
}
async function checkTrade(b: any) {
  const a = await assetInfo(String(b.asset ?? ""));
  const side: "long" | "short" = b.side === "short" ? "short" : "long";
  const leverage = Number(b.leverage), days = Number(b.days);
  if (!(leverage >= 1 && leverage <= 100)) throw new HttpError(400, "bad_leverage");
  if (!Number.isInteger(days) || days < 0 || days > 30) throw new HttpError(400, "bad_days"); // 0 = 10-minute demo market
  const entry = Number(b.entry) > 0 ? Number(b.entry) : a.price;
  if (entry > a.price * 3 || entry < a.price / 3) throw new HttpError(400, "bad_entry");
  const stop = Number(b.stop) > 0 ? Number(b.stop) : null, target = Number(b.target) > 0 ? Number(b.target) : null;
  const okStop = stop && (side === "long" ? stop < a.price : stop > a.price), okTarget = target && (side === "long" ? target > a.price : target < a.price);
  if (stop && !okStop) throw new HttpError(400, "bad_stop");
  if (target && !okTarget) throw new HttpError(400, "bad_target");
  const hours = days ? days * 24 : 1 / 6;
  const closes = a.engine ? undefined : await assetCloses(a);
  const hz = tfOf(hours) === "4H" ? "1D" : tfOf(hours);   // /v1/exchange has 1D and 7D
  const isMajor = a.key.startsWith("c:");
  const [risk, st, tg, ex, ta, depth, tail, market, direction] = await Promise.all([
    riskOf(a, side, entry, leverage, hours, closes),
    stop ? touchOf(a, stop, hours, closes) : null,
    target ? touchOf(a, target, hours, closes) : null,
    a.engine ? engine(`/v1/exchange?asset=${a.engine}&horizon=${hz}`) : null,
    a.engine ? engine(`/v1/ta?asset=${a.engine}`) : null,
    isMajor ? cgDepth(a.symbol).catch(() => null) : null,
    !isMajor ? tailCheck(a.key).catch(() => null) : null,
    isMajor ? cgDerivs(a.symbol).catch(() => null) : null,
    a.engine ? directionOf(a.engine, hours) : null,
  ]);
  // which level first: with a proven view the engine's shift is a drift (mu = shift / h, s2 = sigma_h^2 / h per hour)
  let tFirst: number | null = null, tFirstDrift = false;
  if (stop && target) {
    const dS0 = Math.abs(Math.log(stop / a.price)), dT0 = Math.abs(Math.log(target / a.price));
    tFirst = dS0 / (dS0 + dT0);
    const sh = risk.shift;
    if (sh && a.engine) {
      const H = sh.tf === "4H" ? 4 : sh.tf === "1D" ? 24 : 168;
      const d = await cached(`dist:${a.engine}:${sh.tf}`, 300e3, () => engine(`/v1/distribution?asset=${a.engine}&horizon=${sh.tf}`)).catch(() => null);
      const q10 = Number(d?.q10 ?? d?.quantiles?.q10), q90 = Number(d?.q90 ?? d?.quantiles?.q90);
      const sig = (q90 - q10) / (2 * 1.2816);
      if (sig > 0) { const mu = (side === "long" ? 1 : -1) * sh.value / H; const v = firstHit(dS0, dT0, mu, sig * sig / H); if (v >= 0 && v <= 1) { tFirst = v; tFirstDrift = true; } }
    }
  }
  const dS = stop ? Math.abs(Math.log(stop / a.price)) : 0, dT = target ? Math.abs(Math.log(target / a.price)) : 0;
  const liqDist = Math.abs(Math.log(risk.liquidationPrice / a.price));
  return {
    asset: { key: a.key, symbol: a.symbol, name: a.name, price: a.price, engine: Boolean(a.engine), liquidityUsd: a.liquidityUsd ?? null },
    side, leverage, entry, days, closesAt: new Date(Date.now() + hours * 3600e3).toISOString(),
    liquidation: { price: risk.liquidationPrice, distance: liqDist, movePct: Math.abs(risk.liquidationPrice / a.price - 1), touch: risk.touch, maxLeverage: risk.maxLeverage, maxRisk: MAX_RISK,
      source: risk.source, calibration: risk.calibration },
    stop: stop ? { price: stop, touch: st!.p } : null,
    target: target ? { price: target, touch: tg!.p } : null,
    targetFirst: tFirst, targetFirstDrift: tFirstDrift,     // which level the path meets first (with the engine's drift when a view is proven)
    direction,
    stopBeforeLiq: stop ? (side === "long" ? stop > risk.liquidationPrice : stop < risk.liquidationPrice) : null,
    relativeStrength: ex ? { place: ex.strength?.place, coins: ex.strength?.coins, percentile: ex.strength?.percentile, ...ex.derivatives } : null,
    ta: ta && !ta.noSetup ? (ta.setups ?? []).slice(0, 3).map((s: any) => ({ proven: false, side: s.side, tf: s.tf, figure: s.figure?.name, state: s.figure?.state,
      verdict: s.verdict?.text, entry: s.entry, target: s.target, stop: s.stop, rr: s.rr, alignment: s.alignment,
      history: s.measured ? { n: s.measured.n, targetHit: s.measured.targetHit ?? null, stopHit: s.measured.stopHit ?? null, expectancyR: s.measured.expectancyR ?? null } : null })) : [],
    depth, tail, market,
    insurance: { barrier: risk.liquidationPrice, dir: side === "long" ? "below" : "above", fair: risk.touch,
      seedBps: seedWithLoad(risk.touch) },
  };
}

/* ---------------- live positions of a wallet: risk card and plan per position ---------------- */
const HORIZONS = [4, 24, 168];            // risk card: next 4 hours, day, week
const POLICY_HOURS = [4, 24, 72, 168];    // policy terms on offer
/** Price level the engine's safe leverage maps to: liquidation of a fresh position at that leverage. */
const safeBarrier = (S: number, side: string, lev: number) => side === "long" ? S * (1 - 1 / lev + MM) : S * (1 + 1 / lev - MM);
async function touchSafe(a: Asset, barrier: number, hours: number) {
  try { return (await touchOf(a, barrier, hours)).p; }
  catch (e) { if (e instanceof HttpError && e.status === 400) return null; throw e; } // level further than 1x away: outside the model range
}
/* ---------------- carry: fees and funding move the liquidation price while you hold ----------------
   Venue accounting, not a model: every dollar of fee taken from the margin moves the liquidation price by 1/qty toward the price.
   Jupiter: the borrow fee the position has paid since it opened, per hour. Hyperliquid: the coin's hourly funding now
   (longs pay when it is positive, shorts receive it). */
function carryOf(p: any): { usdPerHour: number; ratePerHour: number; source: string } | null {
  if (!(p.sizeUsd > 0)) return null;
  if (p.venue === "jupiter" && Number.isFinite(p.borrowHourly) && p.borrowHourly > 0)
    return { usdPerHour: p.sizeUsd * p.borrowHourly, ratePerHour: p.borrowHourly, source: "Jupiter borrow rate, current hourly" };
  if (p.venue === "jupiter") {
    const hrs = p.openedAt ? (Date.now() - Date.parse(p.openedAt)) / 3600e3 : 0, paid = Number(p.fees?.borrowUsd) || 0;
    if (hrs < 1 || !(paid > 0)) return null;
    return { usdPerHour: paid / hrs, ratePerHour: paid / hrs / p.sizeUsd, source: "Jupiter borrow fee, average since the position opened" };
  }
  if ((p.venue === "hyperliquid" || p.venue === "pacifica") && Number.isFinite(p.fundingHourly)) {
    const rate = p.fundingHourly * (p.side === "long" ? 1 : -1);
    return { usdPerHour: p.sizeUsd * rate, ratePerHour: rate, source: p.venue === "pacifica" ? "Pacifica funding, next hourly rate" : "Hyperliquid funding, current hourly rate" };
  }
  return null;
}
const liqAfter = (p: any, liq: number, c: ReturnType<typeof carryOf>, h: number) =>
  !c || !(p.qty > 0) ? liq : p.side === "long" ? liq + c.usdPerHour * h / p.qty : liq - c.usdPerHour * h / p.qty;
/** CoinGecko derivatives: the coin's perpetuals across venues. Open interest and funding as CoinGecko lists them. */
async function cgDerivs(sym: string) {
  // /derivatives returns only the first 100 tickers of the whole market, so read the full ticker list of the
  // biggest derivatives exchanges by open interest instead
  const all: any[] = await cached("cg:derivs", 15 * 60e3, async () => {
    const ex: any[] = await cg(`/derivatives/exchanges?order=open_interest_btc_desc&per_page=12&page=1`);
    const out: any[] = [];
    for (const e of ex ?? []) {
      const j = await cg(`/derivatives/exchanges/${e.id}?include_tickers=unexpired`).catch(() => null);
      for (const t of j?.tickers ?? []) out.push({ market: e.name, contract_type: t.contract_type, index_id: t.base, open_interest: t.open_interest_usd, funding_rate: t.funding_rate, basis: t.basis });
    }
    return out.length ? out : cg(`/derivatives`);
  });
  const S = sym.toUpperCase().replace(/^\$/, "");
  const listed = (all ?? []).filter((d: any) => d.contract_type === "perpetual" && String(d.index_id ?? "").toUpperCase() === S);
  const rows = listed.filter((d: any) => Number(d.open_interest) > 0);
  if (!rows.length) return null;
  const oi = rows.reduce((s, d) => s + Number(d.open_interest), 0);
  const fr = rows.filter((d: any) => Number.isFinite(Number(d.funding_rate)));
  const fundingAvg = fr.length ? fr.reduce((s, d) => s + Number(d.funding_rate) * Number(d.open_interest), 0) / fr.reduce((s, d) => s + Number(d.open_interest), 0) : null;
  const top = [...rows].sort((a, b) => Number(b.open_interest) - Number(a.open_interest)).slice(0, 4)
    .map((d: any) => ({ market: String(d.market).replace(/ \(Futures\)| Futures/i, ""), oiUsd: Number(d.open_interest), funding: Number.isFinite(Number(d.funding_rate)) ? Number(d.funding_rate) : null, basis: Number(d.basis) || null }));
  return { venues: new Set(rows.map((d: any) => d.market)).size, contracts: rows.length, openInterestUsd: oi, fundingAvgPct: fundingAvg, longsPay: fundingAvg != null ? fundingAvg > 0 : null, top, source: "CoinGecko derivatives" };
}
async function positionCard(p: any) {
  const sym = String(p.coin).toUpperCase();
  let a: Asset;
  try { a = await assetInfo("c:" + sym); }
  catch (e) { if (e instanceof HttpError && e.status === 404) return { ...p, covered: false }; throw e; }
  const spot = Number(p.mark) > 0 ? Number(p.mark) : a.price;   // the venue's own mark when it gives one
  const A: Asset = { ...a, price: spot };
  const liq = Number(p.liquidationPrice);
  const base = { ...p, covered: true, asset: "c:" + sym, mark: spot, cgPrice: a.price, model: a.engine ? "engine" : "open" };
  if (!(liq > 0)) return { ...base, liquidation: null };
  if (p.side === "long" ? liq >= spot : liq <= spot) return { ...base, liquidation: { price: liq, distance: 0, touch: [1, 1, 1], note: "at_or_past_liquidation" } };
  // the level each horizon has to hold: today's liquidation price moved by the fees or funding of that many hours
  const carry = carryOf(p);
  const levels = HORIZONS.map(h => liqAfter(p, liq, carry, h));
  const crossed = (L: number) => p.side === "long" ? L >= spot : L <= spot;
  const touchRaw = await Promise.all(HORIZONS.map((h, i) => crossed(levels[i]) ? 1 : touchSafe(A, levels[i], h)));
  const touch = RECAL_POS?.on && a.engine ? touchRaw.map(t => t == null || t >= 1 ? t : plattOf(RECAL_POS.use, t)) : touchRaw;
  const market = await cgDerivs(sym).catch(() => null);
  const r24 = await riskOf(A, p.side, spot, Math.max(1, Math.min(100, Number(p.leverage) || 2)), 24);
  const safeLev = r24.maxLeverage;
  const safe = safeLev ? safeBarrier(spot, p.side, safeLev) : null;
  const tooClose = safe != null && (p.side === "long" ? liq > safe : liq < safe);
  const plan: any = { safeLeverage: safeLev, safeBarrier: safe, maxRisk: MAX_RISK, horizonHours: 24 };
  if (tooClose && safe) {
    plan.addCollateralUsd = Math.abs(liq - safe) * p.qty;                         // linear perp: $1 moves liquidation by 1/qty
    plan.cutSizeToUsd = p.collateralUsd > 0 ? Math.min(p.sizeUsd, p.collateralUsd * safeLev) : null;
  }
  const cover = p.collateralUsd > 0 ? Number(p.collateralUsd.toFixed(2)) : null;   // pays back the margin if the level is touched
  const policies = cover ? await Promise.all(POLICY_HOURS.map(async h => {
    const L = liqAfter(p, liq, carry, h);   // the policy covers the level the fees will have moved liquidation to by its end
    const f = h === 4 ? touch[0] : h === 24 ? touch[1] : h === 168 ? touch[2] : crossed(L) ? 1 : await touchSafe(A, L, h);
    return { hours: h, barrier: Number(L.toPrecision(6)), fair: f, payoutUsdc: cover, costUsdc: f != null ? cover * f / 0.98 : null };
  })) : [];
  return { ...base, liquidation: { price: liq, distance: Math.abs(Math.log(liq / spot)), movePct: Math.abs(liq / spot - 1), touch, ...(touch !== touchRaw ? { touchRaw, recalibrated: true } : {}), horizons: HORIZONS,
    drift: carry ? { usdPerHour: carry.usdPerHour, ratePerHour: carry.ratePerHour, levels, source: carry.source } : null,
    source: r24.source, calibration: r24.calibration }, plan: { ...plan, safe: !tooClose }, policies, market };
}
async function positionsReport(address: string) {
  let raw: any;
  try { raw = await venues.positionsOf(address); }
  catch (e: any) { if (e?.status === 400) throw new HttpError(400, "bad_address"); throw new HttpError(502, "venue_unavailable"); }
  const list = raw.positions.slice(0, 12);
  const cards = [];
  for (const p of list) cards.push(await positionCard(p));        // sequential: keeps the engine load flat
  return { address, kind: raw.kind, venues: raw.venues ?? (raw.kind === "evm" ? ["hyperliquid"] : ["jupiter"]), positions: cards, at: new Date().toISOString() };
}

/* ---------------- act: open and manage a position on Pacifica (testnet) from Halley ----------------
   Non-custodial. Halley builds each venue message, the user's wallet signs it, Halley checks the signature against the
   message it built and relays it unchanged. Limits live here, on the server: a new position opens only at or under
   the leverage that keeps the engine's chance of liquidation over the holding time under the limit. */
const B58S = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58encode(buf: Buffer) {
  let n = 0n; for (const x of buf) n = n * 256n + BigInt(x);
  let out = ""; while (n > 0n) { out = B58S[Number(n % 58n)] + out; n /= 58n; }
  for (const x of buf) { if (x) break; out = "1" + out; }
  return out;
}
const PAC_LIMITS = { minMargin: 10, maxMargin: 1000, maxNotional: 5000 };
const pacPending = new Map<string, { user: string; steps: any[]; exp: number; meta: any; after?: (done: any[]) => Promise<any> }>();
async function pacState(user: string) {
  const [acct, positions, mk, orders, ag] = await Promise.all([pac.account(user).catch(() => null), pac.positions(user).catch(() => []), pac.markets().catch(() => ({})),
    pac.openOrders(user).catch(() => []), agentOf(user).catch(() => null)]);
  return {
    network: "testnet", registered: Boolean(acct), builder: Boolean(pac.BUILDER_CODE),
    balance: acct ? Number(acct.balance) : 0, equity: acct ? Number(acct.account_equity) : 0, available: acct ? Number(acct.available_to_spend) : 0,
    pending: acct ? Number(acct.pending_balance) : 0, positions, markets: Object.keys(mk).length, limits: PAC_LIMITS,
    orders: orders.filter((o: any) => !o.reduce_only || o.order_type === "limit").map((o: any) => ({ id: o.order_id, symbol: o.symbol, side: o.side === "bid" ? "long" : "short",
      type: o.order_type, price: Number(o.price) || Number(o.stop_price) || null, amount: Number(o.initial_amount), filled: Number(o.filled_amount), reduceOnly: o.reduce_only })),
    agent: ag ? { address: ag.agent, guard: ag.guard } : null, automation: pac.automation,
  };
}
async function pacFund(user: string) {
  const t = await chain.buildPacificaFund(user, 1000);
  const ref = randomBytes(12).toString("hex");
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  pending.set(ref, { message: t.message, user, pda: "", action: "pacifica_fund", amount: 1000, shares: null, exp: Date.now() + 120e3, kind: "pfund" });
  return { ref, tx: t.tx, message: t.message, summary: t.summary };
}
async function pacPrepare(user: string, b: any) {
  const action = String(b.action ?? ""), sym = String(b.symbol ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const [mk, px, acct] = await Promise.all([pac.markets(), pac.prices(), pac.account(user).catch(() => null)]);
  const m = mk[sym], mark = px[sym]?.mark;
  if (!m || !(mark > 0)) throw new HttpError(404, "not_listed");
  if (!acct) throw new HttpError(409, "pacifica_unfunded");
  const [settings, mine] = await Promise.all([pac.settings(user), pac.positions(user)]);
  const cur = settings.find((x: any) => x.symbol === sym), pos = mine.find((x: any) => x.coin === sym);
  const steps: any[] = []; let meta: any;
  if (action === "cancel") {
    const oid = Number(b.orderId);
    if (!Number.isInteger(oid) || !(await pac.openOrders(user)).some((o: any) => o.order_id === oid)) throw new HttpError(404, "no_order");
    steps.push(pac.cancelStep(sym, oid, `Cancel ${sym} order ${oid}`));
    meta = { action, symbol: sym, orderId: oid };
  } else if (action === "open" || action === "limit") {
    if (pos) throw new HttpError(409, "position_open");
    const side: "long" | "short" = b.side === "short" ? "short" : "long";
    const days = Number(b.days), margin = Number(b.margin), want = Number(b.leverage);
    if (!Number.isInteger(days) || days < 0 || days > 30) throw new HttpError(400, "bad_days");
    if (!(margin >= PAC_LIMITS.minMargin && margin <= PAC_LIMITS.maxMargin)) throw new HttpError(400, "bad_margin");
    if (margin > Number(acct.available_to_spend)) throw new HttpError(409, "pacifica_low_balance");
    const a = await assetInfo("c:" + sym);
    // a limit order enters at its own price: risk, size and the chance it fills are measured from there
    const limit = action === "limit" ? Number(b.price) : null;
    if (limit != null && !(limit > 0 && (side === "long" ? limit < mark : limit > mark) && Math.abs(limit / mark - 1) < 0.5)) throw new HttpError(400, "bad_price");
    const entry = limit ?? mark;
    const risk = await riskOf({ ...a, price: mark }, side, entry, Math.max(1, Math.min(100, want || 1)), days ? days * 24 : 1 / 6);
    const cap = Math.min(m.maxLeverage, Math.floor(risk.maxLeverage ?? 0));
    if (cap < 1) throw new HttpError(422, "no_safe_leverage");
    const lev = Math.floor(want);
    if (!(lev >= 1)) throw new HttpError(400, "bad_leverage");
    if (lev > cap) throw Object.assign(new HttpError(422, "above_safe_leverage"), { extra: { safe: cap } });
    const stop = Number(b.stop) > 0 && (side === "long" ? Number(b.stop) < entry : Number(b.stop) > entry) ? Number(b.stop) : null;
    const tp = Number(b.tp) > 0 && (side === "long" ? Number(b.tp) > entry : Number(b.tp) < entry) ? Number(b.tp) : null;
    // sizing by risk: the size whose loss at the stop equals the dollars the user is ready to lose (fees included), never above margin × leverage
    const riskUsd = Number(b.riskUsd) > 0 ? Number(b.riskUsd) : null;
    if (riskUsd && !stop) throw new HttpError(400, "stop_needed");
    const byRisk = riskUsd && stop ? riskUsd / (Math.abs(entry - stop) + entry * 0.0008) * entry : Infinity;
    const notional = Math.min(margin * lev, PAC_LIMITS.maxNotional, byRisk);
    const amount = pac.roundDown(notional / entry, m.lot);
    if (Number(amount) * entry < m.minUsd) throw new HttpError(400, "too_small");
    if (!m.isolatedOnly && !cur?.isolated) steps.push(pac.step("/account/margin", "update_margin_mode", { symbol: sym, is_isolated: true }, `Use isolated margin on ${sym}`));
    if ((Number(cur?.leverage) || m.maxLeverage) !== lev) steps.push(pac.step("/account/leverage", "update_leverage", { symbol: sym, leverage: lev }, `Set ${sym} leverage to ${lev}×`));
    if (limit != null) steps.push(pac.limitStep({ symbol: sym, amount, side: side === "long" ? "bid" : "ask", price: limit, tp, sl: stop, tick: m.tick }, `${side === "long" ? "Buy" : "Sell"} ${amount} ${sym} at ${pac.roundPx(limit, m.tick)} (limit)`));
    else steps.push(pac.orderStep({ symbol: sym, amount, side: side === "long" ? "bid" : "ask", reduceOnly: false, stop, tp, tick: m.tick }, `${side === "long" ? "Buy" : "Sell"} ${amount} ${sym} at market`));
    const A: Asset = { ...a, price: mark }, H = days ? days * 24 : 24;
    const [fill, pStop, pTp] = await Promise.all([limit != null ? touchSafe(A, limit, H) : 1, stop ? touchSafe(A, stop, H) : null, tp ? touchSafe(A, tp, H) : null]);
    meta = { action, symbol: sym, side, leverage: lev, safe: cap, margin, amount: Number(amount), notionalUsd: Number(amount) * entry, mark, entry, days, stop, tp, riskUsd,
      sizedByRisk: byRisk < margin * lev, fillChance: fill, stopChance: pStop, tpChance: pTp,
      touch: risk.touch, liquidationPrice: risk.liquidationPrice, source: risk.source };
  } else if (action === "reduce" || action === "close" || action === "margin") {
    if (!pos) throw new HttpError(404, "no_position");
    if (action === "close") {
      steps.push(pac.orderStep({ symbol: sym, amount: pac.roundDown(pos.qty, m.lot), side: pos.side === "long" ? "ask" : "bid", reduceOnly: true, tick: m.tick }, `Close ${sym} ${pos.side}`));
      meta = { action, symbol: sym, amount: pos.qty, mark };
    } else {
      const card: any = await positionCard(pos);
      const plan = card.plan;
      if (!plan || plan.safe) throw new HttpError(409, "already_safe");
      if (action === "reduce") {
        if (!(plan.cutSizeToUsd >= 0)) throw new HttpError(409, "no_plan");
        const cutQty = pos.qty * (1 - plan.cutSizeToUsd / pos.sizeUsd);
        const amount = pac.roundDown(Math.min(pos.qty, cutQty + m.lot), m.lot);    // one lot more, so it lands under the limit
        if (!(Number(amount) > 0)) throw new HttpError(409, "no_plan");
        steps.push(pac.orderStep({ symbol: sym, amount, side: pos.side === "long" ? "ask" : "bid", reduceOnly: true, tick: m.tick }, `Cut ${sym} ${pos.side} by ${amount}`));
        meta = { action, symbol: sym, amount: Number(amount), toUsd: plan.cutSizeToUsd, safe: plan.safeLeverage, mark };
      } else {
        if (pos.marginType !== "isolated") throw new HttpError(409, "cross_margin");
        const add = Math.ceil(Math.min(Number(plan.addCollateralUsd) * 1.02, Number(acct.available_to_spend)) * 100) / 100;
        if (!(add >= 1)) throw new HttpError(409, "pacifica_low_balance");
        steps.push(pac.step("/positions/add_isolated_margin", "add_isolated_margin", { symbol: sym, amount: add.toFixed(6) }, `Add ${add.toFixed(2)} USDC margin to ${sym}`));
        meta = { action, symbol: sym, usd: add, safe: plan.safeLeverage, mark };
      }
    }
  } else if (action === "tpsl") {
    if (!pos) throw new HttpError(404, "no_position");
    const tp = Number(b.tp) > 0 && (pos.side === "long" ? Number(b.tp) > mark : Number(b.tp) < mark) ? Number(b.tp) : null;
    const sl = Number(b.stop) > 0 && (pos.side === "long" ? Number(b.stop) < mark : Number(b.stop) > mark) ? Number(b.stop) : null;
    if (!tp && !sl) throw new HttpError(400, "bad_level");
    steps.push(pac.tpslStep(sym, pos.side, tp, sl, m.tick, `Set ${sym}${tp ? " take-profit " + pac.roundPx(tp, m.tick) : ""}${sl ? " stop " + pac.roundPx(sl, m.tick) : ""}`));
    meta = { action, symbol: sym, tp, stop: sl, mark };
  } else throw new HttpError(400, "bad_action");
  const ref = randomBytes(12).toString("hex");
  for (const [k, v] of pacPending) if (v.exp < Date.now()) pacPending.delete(k);
  pacPending.set(ref, { user, steps, exp: Date.now() + 85e3, meta });
  return { ref, steps: steps.map(s => ({ label: s.label, message: s.message })), summary: meta, builder: Boolean(pac.BUILDER_CODE) };
}
/** The chance each level is touched before the term ends: a stop, a take-profit, a limit entry. From the engine. */
async function pacLevels(b: any) {
  const sym = cleanSym(b.symbol), days = Math.max(1, Math.min(30, Number(b.days) || 1));
  const mark = (await pac.prices())[sym]?.mark;
  if (!(mark > 0)) throw new HttpError(404, "not_listed");
  const A: Asset = { ...(await assetInfo("c:" + sym)), price: mark };
  const lv = ["stop", "tp", "price"].map(k => [k, Number(b[k])] as const).filter(([, v]) => v > 0 && Math.abs(v / mark - 1) < 0.5);
  const out: any = { symbol: sym, mark, days };
  await Promise.all(lv.map(async ([k, v]) => { out[k] = { level: v, chance: await touchSafe(A, v, days * 24) }; }));
  return out;
}
async function pacSubmit(user: string, b: any) {
  const p = pacPending.get(String(b.ref ?? ""));
  if (!p || p.user !== user || p.exp < Date.now()) throw new HttpError(410, "expired");
  const sigs = Array.isArray(b.signatures) ? b.signatures.map((x: any) => Buffer.from(String(x), "base64")) : [];
  if (sigs.length !== p.steps.length) throw new HttpError(400, "bad_request");
  // every signature must be the user's, over exactly the message we built: nothing else is relayed
  p.steps.forEach((s, i) => { if (!verifyEd25519(user, Buffer.from(s.message), sigs[i])) throw new HttpError(400, "bad_signature"); });
  pacPending.delete(String(b.ref));
  const done: any[] = [];
  for (let i = 0; i < p.steps.length; i++) {
    try { done.push(await pac.relay(user, p.steps[i], b58encode(sigs[i]))); if (p.steps[i].check) await p.steps[i].check(); }
    catch (e: any) { throw Object.assign(new HttpError(409, e?.message === "hedge_not_filled" ? "hedge_not_filled" : "venue_rejected"), { extra: { detail: e?.detail ?? null, step: p.steps[i].label, done: i } }); }
  }
  const extra = p.after ? await p.after(done).catch((e: any) => { console.error("act after", e?.message); return null; }) : null;
  const m = p.meta;
  await q(`insert into venue_actions (wallet, venue, action, symbol, side, leverage, amount, notional, meta) values ($1,'pacifica',$2,$3,$4,$5,$6,$7,$8)`,
    [user, m.action, m.symbol, m.side ?? null, m.leverage ?? null, m.amount ?? m.usd ?? null, m.notionalUsd ?? (m.amount && m.mark ? m.amount * m.mark : m.usd ?? null), JSON.stringify(m)]).catch(() => {});
  cache.delete("pos:" + user); cache.delete("prof:" + user);
  return { ok: true, action: m.action, symbol: m.symbol, orderId: done.at(-1)?.order_id ?? null, ...(extra ?? {}) };
}

/* ---------------- earn funding (carry): a funding leg on the perp, a hedge leg against the price ----------------
   The two legs cancel the price move, so what is left is the funding the perp side receives, minus fees. The danger is
   the one every carry trader knows: the perp leg can be liquidated on a sharp move while the hedge leg stays open, and
   the "neutral" position becomes a naked one. Halley prices that chance with the engine before the trade, and a guard
   watches it every minute: it adds margin or cuts both legs while the chance is still small, and closes both when the
   funding turns and would cost more than the exit fees. Fees and funding are the venue's own numbers. */
const CARRY = { minUsd: 20, maxUsd: 5000, maxRisk: 0.02, defend24h: 0.05, close4h: 0.05, levs: [10, 8, 6, 5, 4, 3, 2, 1] };
const cleanSym = (v: any) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
async function agentOf(wallet: string) {
  const [a] = await q(`select agent, sealed, guard from agents where wallet = $1 and venue = 'pacifica' and revoked_at is null`, [wallet]);
  return a ?? null;
}
async function carryQuote(user: string | null, b: any) {
  const sym = cleanSym(b.symbol || "SOL"), usd = Number(b.usd ?? 200), days = Number(b.days ?? 7);
  if (!(usd >= CARRY.minUsd && usd <= CARRY.maxUsd)) throw new HttpError(400, "bad_size");
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new HttpError(400, "bad_days");
  const [mk, px, hist, spots, acct] = await Promise.all([pac.markets(), pac.prices(), pac.fundingHistory(sym), pac.spotMarkets().catch(() => ({})),
    user ? pac.account(user).catch(() => null) : null]);
  const m = mk[sym], mark = px[sym]?.mark;
  if (!m || !(mark > 0)) throw new HttpError(404, "not_listed");
  const rates = hist.map((x: any) => x.rate), now = px[sym].nextFunding;
  const avg24 = mean(rates.slice(0, 24)) ?? now, avg7 = mean(rates.slice(0, 168)) ?? avg24;
  const side: "short" | "long" = (avg7 ?? 0) >= 0 ? "short" : "long";         // positive funding: longs pay shorts
  const sgn = side === "short" ? 1 : -1;
  const earn = Math.min(avg24 * sgn, avg7 * sgn, now * sgn);                   // the lowest of now, day and week: no optimism
  const qty = Number(pac.roundDown(usd / mark, m.lot)), notional = qty * mark;
  if (notional < m.minUsd) throw new HttpError(400, "too_small");
  // hedge: spot on the same venue when its book can fill the size within 1%, otherwise a position the user holds elsewhere
  const sp = (spots as any)[sym];
  const spotPx = side === "short" && sp ? await pac.fillPrice(sp.symbol, "buy", qty, mark, 0.01).catch(() => null) : null;
  const hedge = b.hedge === "held" || !spotPx ? "held" : "spot";
  const taker = acct ? Number(acct.taker_fee) || 0.0004 : 0.0004, mmr = 1 / (2 * m.maxLeverage);
  const legs = hedge === "spot" ? 2 : 1;
  const fees = { open: notional * taker * legs, close: notional * taker * legs, taker, legs };
  // leverage of the perp leg: the highest whose chance of liquidation over the whole term stays under 2%
  const a = await assetInfo("c:" + sym), A: Asset = { ...a, price: mark }, hours = days * 24;
  let pick: any = null;
  for (const lev of CARRY.levs.filter(l => l <= m.maxLeverage)) {
    const margin = notional / lev;
    const liq = pac.isolatedLiq(side, mark, qty, margin, m.maxLeverage);
    const t = liq ? await touchSafe(A, liq, hours) : 0;
    pick = { lev, margin, liq, touch: t ?? 0 };
    if ((t ?? 0) <= CARRY.maxRisk) break;
  }
  const lossIfLiq = notional * (mmr + taker);       // the hedge keeps the move; lost: the maintenance margin and the hedge's exit fee
  const income = notional * earn * hours;
  const expected = income - fees.open - fees.close - pick.touch * lossIfLiq;
  const capital = pick.margin + (hedge === "spot" ? notional * (1 + taker) : 0);
  const breakevenHours = earn > 0 ? (fees.open + fees.close) / (notional * earn) : null;
  const verdict = earn <= 0 ? "funding_against" : pick.touch > CARRY.maxRisk ? "too_risky" : breakevenHours! > hours ? "fees_exceed" : expected <= 0 ? "no_edge" : "ok";
  const market = await cgDerivs(sym).catch(() => null);
  return {
    symbol: sym, venue: "pacifica", network: "testnet", side, hedge, hedgeSpot: sp ? { symbol: sp.symbol, fillable: Boolean(spotPx), price: spotPx } : null,
    qty, notional, mark, days, leverage: pick.lev, margin: pick.margin, liquidationPrice: pick.liq, touch: pick.touch, maxRisk: CARRY.maxRisk,
    funding: { now, avg24, avg7, earnHourly: earn, points: rates.length, source: "Pacifica funding history, hourly" },
    fees, breakevenHours, incomeUsd: income, lossIfLiquidatedUsd: lossIfLiq, expectedUsd: expected, capitalUsd: capital,
    aprPct: capital > 0 ? expected / capital * 365 / days * 100 : null, verdict,
    guard: { defendAt24h: CARRY.defend24h, closeAt4h: CARRY.close4h, exitWhen: "funding turns and its next day would cost more than the exit fees" },
    elsewhere: market ? { fundingAvgPct: market.fundingAvgPct, venues: market.venues, top: market.top, source: market.source } : null,
    automation: pac.automation, at: new Date().toISOString(),
  };
}
const spotBalance = async (user: string, base: string) => {
  const acct = await pac.account(user).catch(() => null);
  return Number((acct?.spot_balances ?? []).find((x: any) => x.symbol === base || x.asset === base)?.amount ?? 0);
};
async function carryPrepare(user: string, b: any) {
  const qt = await carryQuote(user, b);
  if (qt.verdict !== "ok") throw Object.assign(new HttpError(422, "carry_" + qt.verdict), { extra: { quote: qt } });
  if (b.hedge === "spot" && qt.hedge !== "spot") throw new HttpError(409, "spot_unavailable");
  if (qt.hedge === "held" && b.heldConfirm !== true) throw new HttpError(400, "confirm_hedge");
  const [acct, mine, settings, [open]] = await Promise.all([pac.account(user).catch(() => null), pac.positions(user), pac.settings(user),
    q(`select id from carries where wallet = $1 and symbol = $2 and status = 'open'`, [user, qt.symbol])]);
  if (!acct) throw new HttpError(409, "pacifica_unfunded");
  if (open || mine.some((p: any) => p.coin === qt.symbol)) throw new HttpError(409, "position_open");
  const need = qt.margin * 1.02 + (qt.hedge === "spot" ? qt.notional * 1.01 : 0) + qt.fees.open;
  if (need > Number(acct.available_to_spend)) throw new HttpError(409, "pacifica_low_balance");
  const m = (await pac.markets())[qt.symbol], cur = settings.find((x: any) => x.symbol === qt.symbol);
  const steps: any[] = [];
  let agent: any = null;
  if (b.auto === true) {
    if (!pac.automation) throw new HttpError(503, "automation_off");
    if (!(await agentOf(user))) {
      agent = pac.newAgent();
      steps.push(pac.step("/agent/bind", "bind_agent_wallet", { agent_wallet: agent.agent }, "Let Halley's guard key trade for this account (it cannot withdraw)"));
    }
  }
  const amount = pac.roundDown(qt.qty, m.lot);
  if (qt.hedge === "spot") {
    const sp = qt.hedgeSpot!, base = qt.symbol, before = await spotBalance(user, base);
    const s = pac.orderStep({ symbol: sp.symbol, amount, side: "bid", tick: (await pac.spotMarkets())[base].tick }, `Buy ${amount} ${base} spot (the hedge)`);
    s.check = async () => {          // the perp leg goes out only once the hedge is really there
      for (let i = 0; i < 4; i++) { if (await spotBalance(user, base) - before >= Number(amount) * 0.98) return; await new Promise(r => setTimeout(r, 800)); }
      throw new Error("hedge_not_filled");
    };
    steps.push(s);
  }
  if (!m.isolatedOnly && !cur?.isolated) steps.push(pac.step("/account/margin", "update_margin_mode", { symbol: qt.symbol, is_isolated: true }, `Use isolated margin on ${qt.symbol}`));
  if ((Number(cur?.leverage) || m.maxLeverage) !== qt.leverage) steps.push(pac.step("/account/leverage", "update_leverage", { symbol: qt.symbol, leverage: qt.leverage }, `Set ${qt.symbol} leverage to ${qt.leverage}×`));
  steps.push(pac.orderStep({ symbol: qt.symbol, amount, side: qt.side === "short" ? "ask" : "bid", tick: m.tick }, `${qt.side === "short" ? "Sell" : "Buy"} ${amount} ${qt.symbol} perp (the funding leg)`));
  const meta = { action: "carry_open", symbol: qt.symbol, side: qt.side, leverage: qt.leverage, amount: Number(amount), notionalUsd: qt.notional, mark: qt.mark, hedge: qt.hedge, auto: b.auto === true };
  const ref = randomBytes(12).toString("hex");
  for (const [k, v] of pacPending) if (v.exp < Date.now()) pacPending.delete(k);
  pacPending.set(ref, { user, steps, exp: Date.now() + 85e3, meta, after: async () => {
    if (agent) await q(`insert into agents (wallet, venue, agent, sealed) values ($1,'pacifica',$2,$3)
      on conflict (wallet, venue) do update set agent = $2, sealed = $3, created_at = now(), revoked_at = null, guard = true`, [user, agent.agent, agent.sealed]);
    let pos: any = null;
    for (let k = 0; k < 4 && !pos; k++) { pos = (await pac.positions(user).catch(() => [])).find((p: any) => p.coin === qt.symbol); if (!pos) await new Promise(r => setTimeout(r, 700)); }
    const [c] = await q(`insert into carries (wallet, symbol, side, hedge, qty, entry, leverage, margin, auto, quote) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
      [user, qt.symbol, qt.side, qt.hedge, Number(amount), pos?.entry ?? qt.mark, qt.leverage, pos?.collateralUsd ?? qt.margin, b.auto === true && pac.automation, JSON.stringify(qt)]);
    return { carry: c.id };
  } });
  return { ref, steps: steps.map(s => ({ label: s.label, message: s.message })), summary: { ...meta, quote: qt }, builder: Boolean(pac.BUILDER_CODE) };
}
/** Closing steps for both legs: the perp first (it is the leg that can be liquidated), then the spot hedge. */
async function carryCloseSteps(c: any) {
  const [mk, spots, pos] = await Promise.all([pac.markets(), pac.spotMarkets(), pac.positions(c.wallet)]);
  const m = mk[c.symbol], p = pos.find((x: any) => x.coin === c.symbol), steps: any[] = [];
  if (p) steps.push(pac.orderStep({ symbol: c.symbol, amount: pac.roundDown(p.qty, m.lot), side: p.side === "long" ? "ask" : "bid", reduceOnly: true, tick: m.tick }, `Close the ${c.symbol} perp leg`));
  if (c.hedge === "spot") {
    const sp = spots[c.symbol], bal = await spotBalance(c.wallet, c.symbol);
    const amt = sp ? pac.roundDown(Math.min(bal, c.qty * 1.001), sp.lot) : "0";
    if (sp && Number(amt) * (p?.mark ?? c.entry) >= sp.minUsd) steps.push(pac.orderStep({ symbol: sp.symbol, amount: amt, side: "ask", tick: sp.tick, slippage: "2" }, `Sell ${amt} ${c.symbol} spot (the hedge)`));
  }
  return steps;
}
/** What the carry made, from the venue's own records: funding received, fees paid, the two legs' price results. */
async function carryResult(c: any) {
  const since = +new Date(c.opened_at) - 5e3, spotSym = c.symbol + "-USDC";
  const [fund, trades, px] = await Promise.all([pac.accountFunding(c.wallet), pac.tradeHistory(c.wallet), pac.prices()]);
  const funding = fund.filter((x: any) => x.symbol === c.symbol && Number(x.created_at) >= since).reduce((s: number, x: any) => s + Number(x.payout ?? x.amount ?? 0), 0);
  const mine = trades.filter((t: any) => Number(t.created_at) >= since && (t.symbol === c.symbol || t.symbol === spotSym));
  const fees = mine.reduce((s: number, t: any) => s + (Number(t.fee) || 0), 0);
  const perpPnl = mine.filter((t: any) => t.symbol === c.symbol).reduce((s: number, t: any) => s + (Number(t.pnl) || 0) + (Number(t.fee) || 0), 0);
  const spotPnl = mine.filter((t: any) => t.symbol === spotSym).reduce((s: number, t: any) => s + (String(t.side).includes("long") || t.side === "bid" ? -1 : 1) * Number(t.amount) * Number(t.price), 0);
  const mark = px[c.symbol]?.mark ?? c.entry;
  const open = c.status === "open";
  const hedgeMove = c.hedge === "held" || open ? (c.side === "short" ? 1 : -1) * c.qty * (mark - c.entry) : spotPnl;
  const perpMove = open ? (c.side === "short" ? -1 : 1) * c.qty * (mark - c.entry) : perpPnl;
  return { funding, fees, perpMove, hedgeMove, net: funding - fees + perpMove + hedgeMove, hedgeEstimated: c.hedge === "held",
    hours: ((c.closed_at ? +new Date(c.closed_at) : Date.now()) - +new Date(c.opened_at)) / 3600e3, source: "Pacifica trade and funding history" };
}
async function carryList(user: string) {
  const rows = await q(`select * from carries where wallet = $1 order by id desc limit 20`, [user]);
  const ag = await agentOf(user);
  return { carries: await Promise.all(rows.map(async (c: any) => ({ id: c.id, symbol: c.symbol, side: c.side, hedge: c.hedge, qty: c.qty, entry: c.entry,
    leverage: c.leverage, auto: c.auto, status: c.status, openedAt: c.opened_at, closedAt: c.closed_at, reason: c.reason, state: c.state,
    result: c.status === "open" ? await carryResult(c).catch(() => null) : c.result }))),
    agent: ag ? { address: ag.agent, guard: ag.guard } : null, automation: pac.automation };
}
async function carryClosePrepare(user: string, b: any) {
  const [c] = await q(`select * from carries where id = $1 and wallet = $2 and status = 'open'`, [Number(b.id), user]);
  if (!c) throw new HttpError(404, "no_carry");
  const steps = await carryCloseSteps(c);
  const meta = { action: "carry_close", symbol: c.symbol, carry: c.id };
  const ref = randomBytes(12).toString("hex");
  pacPending.set(ref, { user, steps, exp: Date.now() + 85e3, meta, after: async () => { await carryFinish(c, "closed_by_user"); return { carry: c.id }; } });
  if (!steps.length) { pacPending.delete(ref); await carryFinish(c, "nothing_left"); return { ref: null, steps: [], summary: meta, closed: true }; }
  return { ref, steps: steps.map(s => ({ label: s.label, message: s.message })), summary: meta };
}
async function carryFinish(c: any, reason: string, status = "closed") {
  await q(`update carries set status = $2, closed_at = now(), reason = $3 where id = $1 and status = 'open'`, [c.id, status, reason]);
  const [row] = await q(`select * from carries where id = $1`, [c.id]);
  const r = await carryResult(row).catch(() => null);
  if (r) await q(`update carries set result = $2 where id = $1`, [c.id, JSON.stringify(r)]);
  await q(`insert into venue_actions (wallet, venue, action, symbol, side, meta) values ($1,'pacifica','carry_close',$2,$3,$4)`, [c.wallet, c.symbol, c.side, JSON.stringify({ carry: c.id, reason, result: r })]).catch(() => {});
  cache.delete("pos:" + c.wallet); cache.delete("prof:" + c.wallet);
  return r;
}
/** Run steps with the user's agent key. Used by the guard and by the buttons in Telegram alerts. */
async function runAgent(wallet: string, steps: any[]) {
  const ag = await agentOf(wallet);
  if (!ag) throw new HttpError(409, "no_agent");
  for (const s of steps) await pac.relayAgent(wallet, ag.agent, ag.sealed, s);
}
/** One carry, one minute: price the chance the perp leg is liquidated, then hold, defend, or close both legs. */
async function carryCheck(c: any) {
  const [pos, px, hist, acct] = await Promise.all([pac.positions(c.wallet), pac.prices(), pac.fundingHistory(c.symbol), pac.account(c.wallet).catch(() => null)]);
  const p = pos.find((x: any) => x.coin === c.symbol);
  if (!p) return { act: "broken" as const };
  const mark = p.mark ?? px[c.symbol]?.mark, liq = Number(p.liquidationPrice);
  const a = await assetInfo("c:" + c.symbol), A: Asset = { ...a, price: mark };
  const [t4, t24] = liq > 0 ? await Promise.all([touchSafe(A, liq, 4), touchSafe(A, liq, 24)]) : [0, 0];
  const sgn = c.side === "short" ? 1 : -1, avg24 = mean(hist.slice(0, 24).map((x: any) => x.rate)) ?? px[c.symbol]?.nextFunding ?? 0;
  const earn = Math.min(avg24 * sgn, (px[c.symbol]?.nextFunding ?? avg24) * sgn);
  const notional = p.qty * mark, taker = Number(acct?.taker_fee) || 0.0004, exitFees = notional * taker * (c.hedge === "spot" ? 2 : 1);
  const r = await carryResult(c).catch(() => null);
  const st: any = { at: new Date().toISOString(), mark, liq, t4, t24, earnHourly: earn, exitFees, net: r?.net ?? null, funding: r?.funding ?? null, fees: r?.fees ?? null };
  if ((t4 ?? 0) > CARRY.close4h) return { act: "close" as const, why: "liquidation_near", st, p };
  if (earn < 0 && (notional * -earn * 24 > exitFees || (r && r.net - exitFees > 0)))
    return { act: "close" as const, why: r && r.net - exitFees > 0 ? "lock_profit" : "funding_turned", st, p };
  if ((t24 ?? 0) > CARRY.defend24h) {
    // the margin that brings the perp leg back to the engine's safe leverage over a day, with a buffer
    const r24 = await riskOf(A, c.side, mark, Math.max(1, p.leverage || c.leverage), 24, undefined, CARRY.maxRisk).catch(() => null);
    const safeLev = Math.max(1, Math.floor((r24?.maxLeverage ?? 1) * 0.8));
    const add = notional / safeLev - p.collateralUsd, avail = Number(acct?.available_to_spend) || 0;
    if (add > 0 && avail >= add) return { act: "margin" as const, usd: Math.ceil(add * 100) / 100, safeLev, st, p };
    const keep = Math.max(0, ((p.collateralUsd + Math.max(0, avail - 1)) * safeLev) / mark);
    return { act: "cut" as const, keepQty: keep, safeLev, st, p };
  }
  return { act: "hold" as const, st, p };
}
const CARRY_WHY: Record<string, string> = {
  liquidation_near: "the chance the perp leg is liquidated in 4 hours went over 5%",
  funding_turned: "funding turned against the position and a day of it would cost more than closing",
  lock_profit: "funding turned, and closing now keeps the profit made so far",
  short_gone: "the perp leg is gone (liquidated or closed outside Halley)",
};
async function carryApply(c: any, d: any, via: "auto" | "button") {
  const m = (await pac.markets())[c.symbol];
  if (d.act === "close") {
    await runAgent(c.wallet, await carryCloseSteps(c));
    await carryFinish(c, d.why);
    return `closed both legs: ${CARRY_WHY[d.why] ?? d.why}`;
  }
  if (d.act === "margin") {
    await runAgent(c.wallet, [pac.step("/positions/add_isolated_margin", "add_isolated_margin", { symbol: c.symbol, amount: d.usd.toFixed(6) }, "")]);
    await q(`insert into venue_actions (wallet, venue, action, symbol, amount, meta) values ($1,'pacifica','guard_margin',$2,$3,$4)`, [c.wallet, c.symbol, d.usd, JSON.stringify({ carry: c.id, via })]);
    return `added ${d.usd.toFixed(2)} USDC margin to the perp leg (back to ${d.safeLev}×)`;
  }
  if (d.act === "cut") {
    const cut = d.p.qty - d.keepQty;
    const amt = pac.roundDown(Math.min(d.p.qty, cut + m.lot), m.lot);
    const steps = [pac.orderStep({ symbol: c.symbol, amount: amt, side: d.p.side === "long" ? "ask" : "bid", reduceOnly: true, tick: m.tick }, "")];
    if (c.hedge === "spot") { const sp = (await pac.spotMarkets())[c.symbol]; if (sp && Number(amt) * d.st.mark >= sp.minUsd) steps.push(pac.orderStep({ symbol: sp.symbol, amount: pac.roundDown(Number(amt), sp.lot), side: "ask", tick: sp.tick, slippage: "2" }, "")); }
    await runAgent(c.wallet, steps);
    const left = Math.max(0, c.qty - Number(amt));
    await q(`update carries set qty = $2 where id = $1`, [c.id, left]);
    if (left * d.st.mark < m.minUsd) await carryFinish(c, "liquidation_near");
    return `cut both legs by ${amt} ${c.symbol}${c.hedge === "held" ? " on Pacifica; cut your hedge elsewhere by the same amount" : ""}`;
  }
  return "";
}
let carrying = false;
async function carryTick() {
  if (carrying || !pool) return; carrying = true;
  try {
    const rows = await q(`select * from carries where status = 'open' order by id limit 50`);
    for (const c of rows) {
      let d: any;
      try { d = await carryCheck(c); } catch (e: any) { console.error("carry check", c.id, e?.message); continue; }
      if (d.act === "broken") {
        let note = "";
        if (c.hedge === "spot" && c.auto) { try { await runAgent(c.wallet, await carryCloseSteps(c)); note = " Halley sold the spot hedge."; } catch { note = " Sell the spot hedge now."; } }
        else note = c.hedge === "held" ? " Your hedge elsewhere is now a naked position: close it." : " Sell the spot hedge now.";
        await carryFinish(c, "short_gone", "broken");
        await alertOwner(c.wallet, "carry", `<b>Carry ${hx(c.symbol)}: the perp leg is gone</b>\nIt was liquidated or closed outside Halley.${note}`).catch(() => {});
        continue;
      }
      const prev = c.state ?? {};
      await q(`update carries set state = $2 where id = $1`, [c.id, JSON.stringify({ ...d.st, act: d.act, alerted: prev.alerted ?? null })]);
      if (d.act === "hold") continue;
      const key = d.act + ":" + (d.why ?? ""), recent = prev.alerted?.key === key && Date.now() - Date.parse(prev.alerted.at) < 2 * 3600e3;
      if (c.auto && await agentOf(c.wallet)) {
        try {
          const done = await carryApply(c, d, "auto");
          await alertOwner(c.wallet, "carry", `<b>Carry ${hx(c.symbol)}: guard acted</b>\nHalley ${hx(done)}.\nChance of liquidation: 4h ${pc(d.st.t4)}, 24h ${pc(d.st.t24)}.`).catch(() => {});
        } catch (e: any) { console.error("carry apply", c.id, e?.message); if (!recent) await alertOwner(c.wallet, "carry", `<b>Carry ${hx(c.symbol)}: guard could not act</b>\nThe venue refused (${hx(String(e?.detail ?? e?.message).slice(0, 80))}). Open Halley to act yourself.`).catch(() => {}); }
        continue;
      }
      if (recent) continue;
      const what = d.act === "close" ? `Close both legs: ${CARRY_WHY[d.why]}.` : d.act === "margin" ? `Add ${d.usd.toFixed(2)} USDC margin to the perp leg.` : `Cut both legs to ${d.keepQty.toFixed(2)} ${c.symbol}.`;
      const keyed = pac.automation && await agentOf(c.wallet).catch(() => null);
      await alertOwner(c.wallet, "carry", `<b>Carry ${hx(c.symbol)}: act now</b>\n${hx(what)}\nChance the perp leg is liquidated: 4h ${pc(d.st.t4)}, 24h ${pc(d.st.t24)}.`, undefined,
        keyed ? [{ text: d.act === "close" ? "Close both legs" : "Do it", callback_data: `c:${c.id}:${d.act === "close" ? "close" : "do"}` }] : [{ text: "Open in Halley", url: `${SITE()}/app#funding` }]).catch(() => {});
      await q(`update carries set state = jsonb_set(coalesce(state,'{}'), '{alerted}', $2::jsonb) where id = $1`, [c.id, JSON.stringify({ key, at: new Date().toISOString() })]);
    }
  } finally { carrying = false; }
}

/* ---------------- guard for ordinary positions: with an agent key, keep every Pacifica position under the limit ---------------- */
async function guardDecision(wallet: string, sym: string) {
  const pos = (await pac.positions(wallet)).find((p: any) => p.coin === sym);
  if (!pos) throw new HttpError(404, "no_position");
  const card: any = await positionCard(pos);
  if (!card.plan || card.plan.safe) return { act: "hold" as const, card };
  const acct = await pac.account(wallet).catch(() => null), avail = Number(acct?.available_to_spend) || 0;
  const add = Math.ceil(Number(card.plan.addCollateralUsd) * 1.02 * 100) / 100;
  if (pos.marginType === "isolated" && add > 0 && avail >= add) return { act: "margin" as const, usd: add, card, pos };
  return { act: "cut" as const, toUsd: card.plan.cutSizeToUsd, card, pos };
}
async function guardApply(wallet: string, sym: string, via: string) {
  const d: any = await guardDecision(wallet, sym);
  if (d.act === "hold") return "already under the limit";
  const m = (await pac.markets())[sym];
  if (d.act === "margin") {
    await runAgent(wallet, [pac.step("/positions/add_isolated_margin", "add_isolated_margin", { symbol: sym, amount: d.usd.toFixed(6) }, "")]);
    await q(`insert into venue_actions (wallet, venue, action, symbol, amount, meta) values ($1,'pacifica','guard_margin',$2,$3,$4)`, [wallet, sym, d.usd, JSON.stringify({ via })]);
    cache.delete("pos:" + wallet);
    return `added ${d.usd.toFixed(2)} USDC margin to ${sym}`;
  }
  const cutQty = d.pos.qty * (1 - d.toUsd / d.pos.sizeUsd), amt = pac.roundDown(Math.min(d.pos.qty, cutQty + m.lot), m.lot);
  if (!(Number(amt) > 0)) return "nothing to cut";
  await runAgent(wallet, [pac.orderStep({ symbol: sym, amount: amt, side: d.pos.side === "long" ? "ask" : "bid", reduceOnly: true, tick: m.tick }, "")]);
  await q(`insert into venue_actions (wallet, venue, action, symbol, amount, meta) values ($1,'pacifica','guard_cut',$2,$3,$4)`, [wallet, sym, Number(amt), JSON.stringify({ via })]);
  cache.delete("pos:" + wallet);
  return `cut ${sym} by ${amt} to the safe size`;
}
let guarding = false;
async function guardTick() {
  if (guarding || !pool || !pac.automation) return; guarding = true;
  try {
    const ags = await q(`select wallet from agents where venue = 'pacifica' and revoked_at is null and guard`);
    for (const { wallet } of ags) {
      const carried = new Set((await q(`select symbol from carries where wallet = $1 and status = 'open'`, [wallet])).map((r: any) => r.symbol));
      const pos = await pac.positions(wallet).catch(() => []);
      for (const p of pos) {
        if (carried.has(p.coin)) continue;   // carries have their own guard
        try {
          const done = await guardApply(wallet, p.coin, "auto");
          if (!/^already|^nothing/.test(done)) await alertOwner(wallet, "guard", `<b>Guard acted on ${hx(p.coin)} ${p.side}</b>\nHalley ${hx(done)}: the chance of liquidation in 24 hours was over ${MAX_RISK * 100}%.`).catch(() => {});
        } catch (e: any) { console.error("guard", wallet.slice(0, 6), p.coin, e?.message); }
      }
    }
  } finally { guarding = false; }
}
const setGuard = (user: string, on: boolean) => q(`update agents set guard = $2 where wallet = $1 and venue = 'pacifica'`, [user, on]);
async function agentPrepare(user: string, b: any) {
  if (!pac.automation) throw new HttpError(503, "automation_off");
  const ref = randomBytes(12).toString("hex");
  if (b.action === "revoke") {
    const ag = await agentOf(user);
    if (!ag) throw new HttpError(404, "no_agent");
    const steps = [pac.step("/agent/revoke", "revoke_agent_wallet", { agent_wallet: ag.agent }, "Revoke Halley's guard key")];
    pacPending.set(ref, { user, steps, exp: Date.now() + 85e3, meta: { action: "agent_revoke" }, after: async () => {
      await q(`update agents set revoked_at = now(), sealed = '' where wallet = $1 and venue = 'pacifica'`, [user]);
      await q(`update carries set auto = false where wallet = $1 and status = 'open'`, [user]);
      return { agent: null };
    } });
    return { ref, steps: steps.map(s => ({ label: s.label, message: s.message })), summary: { action: "agent_revoke" } };
  }
  if (await agentOf(user)) throw new HttpError(409, "agent_exists");
  const ag = pac.newAgent();
  const steps = [pac.step("/agent/bind", "bind_agent_wallet", { agent_wallet: ag.agent }, "Let Halley's guard key cut, close and add margin (it cannot withdraw)")];
  pacPending.set(ref, { user, steps, exp: Date.now() + 85e3, meta: { action: "agent_bind" }, after: async () => {
    await q(`insert into agents (wallet, venue, agent, sealed) values ($1,'pacifica',$2,$3)
      on conflict (wallet, venue) do update set agent = $2, sealed = $3, created_at = now(), revoked_at = null, guard = true`, [user, ag.agent, ag.sealed]);
    return { agent: ag.agent };
  } });
  return { ref, steps: steps.map(s => ({ label: s.label, message: s.message })), summary: { action: "agent_bind", agent: ag.agent } };
}

/* ---------------- act on Hyperliquid (testnet) ----------------
   The user's EVM wallet signs one EIP-712 message that authorises an agent key for their Hyperliquid account; Halley
   checks the signature recovers to that wallet before relaying it. Hyperliquid signs orders under chain id 1337, which
   browser wallets refuse to sign while on another chain, so orders are signed by that agent key (as Hyperliquid's own app
   does). The agent can trade but never withdraw; the user revokes it with one more signature. The same limits as on
   Pacifica hold here: a position opens only at or under the leverage that keeps the engine's chance of liquidation over
   the holding time under the limit. */
const hlPending = new Map<string, any>();
const hlRef = (v: any) => { const ref = randomBytes(12).toString("hex"); for (const [k, x] of hlPending) if (x.exp < Date.now()) hlPending.delete(k); hlPending.set(ref, { ...v, exp: Date.now() + 120e3 }); return ref; };
async function hlAgentOf(wallet: string) {
  const [a] = await q(`select agent, sealed, guard, account from agents where wallet = $1 and venue = 'hyperliquid' and revoked_at is null`, [wallet]);
  return a ?? null;
}
/** The account's positions in the shape positionCard reads (the venue's mark, liquidation price and funding). */
async function hlPositions(account: string) {
  const [a, mk] = await Promise.all([hl.account(account), hl.markets()]);
  return { a, mk, positions: a.positions.map((p: any) => ({ venue: "hyperliquid", network: "testnet", id: p.coin, coin: p.coin, side: p.side, entry: p.entry, qty: p.qty,
    sizeUsd: p.sizeUsd, collateralUsd: p.margin, leverage: p.margin > 0 ? p.sizeUsd / p.margin : p.leverage, marginType: p.marginType,
    liquidationPrice: p.liquidationPrice, unrealizedPnl: p.pnl, mark: mk[p.coin]?.mark ?? null, fundingHourly: mk[p.coin]?.funding ?? null })) };
}
async function hlState(user: string) {
  const ag = await hlAgentOf(user);
  if (!ag) return { network: "testnet", agent: null, automation: hl.automation };
  const [{ a, mk, positions }, orders] = await Promise.all([hlPositions(ag.account), hl.openOrders(ag.account).catch(() => [])]);
  const cards = [];
  for (const p of positions) cards.push(await positionCard(p).catch(() => p));
  return { network: "testnet", automation: hl.automation, account: ag.account, agent: { address: ag.agent, guard: ag.guard }, funded: a.equity > 0,
    equity: a.equity, available: a.available, positions: cards, markets: Object.keys(mk).length, limits: PAC_LIMITS,
    orders: orders.map((o: any) => ({ id: o.oid, symbol: o.coin, side: o.side === "B" ? "long" : "short", type: o.isTrigger ? (o.orderType ?? "trigger").toLowerCase() : "limit",
      price: Number(o.isTrigger ? o.triggerPx : o.limitPx), amount: Number(o.origSz), filled: Number(o.origSz) - Number(o.sz), reduceOnly: o.reduceOnly })) };
}
/** Step 1 of the key: the message the user's wallet signs (bind a fresh agent, or revoke by replacing it with a key nobody keeps). */
async function hlApprovePrepare(user: string, b: any) {
  if (!hl.automation) throw new HttpError(503, "automation_off");
  const evm = String(b.evm ?? "").toLowerCase(), chainId = Number(b.chainId);
  if (!hl.EVM.test(evm)) throw new HttpError(400, "bad_address");
  if (!Number.isInteger(chainId) || chainId <= 0) throw new HttpError(400, "bad_chain");
  const cur = await hlAgentOf(user);
  if (b.action === "revoke") {
    if (!cur) throw new HttpError(404, "no_agent");
    if (cur.account !== evm) throw new HttpError(409, "other_wallet");
    const nobody = hl.newAgent();   // its sealed key is dropped right here: the slot is taken by a key that cannot be used
    const t = hl.approveTyped(nobody.agent, chainId);
    return { ref: hlRef({ user, evm, kind: "revoke", ...t }), typed: t.typed, summary: { action: "revoke" } };
  }
  if (cur && cur.account === evm) throw new HttpError(409, "agent_exists");
  const ag = hl.newAgent(), t = hl.approveTyped(ag.agent, chainId);
  return { ref: hlRef({ user, evm, kind: "bind", agent: ag, ...t }), typed: t.typed, summary: { action: "bind", agent: ag.agent } };
}
async function hlApproveSubmit(user: string, b: any) {
  const p = hlPending.get(String(b.ref ?? ""));
  if (!p || p.user !== user || p.exp < Date.now() || !p.typed) throw new HttpError(410, "expired");
  let who: any;
  try { who = hl.signerOf(p.typed, String(b.signature ?? "")); } catch { throw new HttpError(400, "bad_signature"); }
  if (who.address !== p.evm) throw new HttpError(400, "bad_signature");
  hlPending.delete(String(b.ref));
  try { await hl.relayApprove(p.action, who.rsv); }
  catch (e: any) { throw Object.assign(new HttpError(409, /deposit/i.test(e?.detail ?? "") ? "hyperliquid_unfunded" : "venue_rejected"), { extra: { detail: e?.detail ?? null } }); }
  if (p.kind === "bind")
    await q(`insert into agents (wallet, venue, agent, sealed, account) values ($1,'hyperliquid',$2,$3,$4)
      on conflict (wallet, venue) do update set agent = $2, sealed = $3, account = $4, created_at = now(), revoked_at = null, guard = true`, [user, p.agent.agent, p.agent.sealed, p.evm]);
  else await q(`update agents set revoked_at = now(), sealed = '' where wallet = $1 and venue = 'hyperliquid'`, [user]);
  await q(`insert into venue_actions (wallet, venue, action, meta) values ($1,'hyperliquid',$2,$3)`, [user, "agent_" + p.kind, JSON.stringify({ account: p.evm })]).catch(() => {});
  return { ok: true, action: p.kind, account: p.evm };
}
/** Orders, leverage, margin, cancels: checked against the limits here, shown to the user, sent once they confirm. */
async function hlPrepare(user: string, b: any) {
  const ag = await hlAgentOf(user);
  if (!ag) throw new HttpError(409, "hl_no_key");
  const action = String(b.action ?? ""), sym = cleanSym(b.symbol);
  const { a: acct, mk, positions } = await hlPositions(ag.account);
  const m = mk[sym], mark = m?.mark;
  if (!m || !(mark > 0)) throw new HttpError(404, "not_listed");
  if (!(acct.equity > 0)) throw new HttpError(409, "hyperliquid_unfunded");
  const pos = positions.find((x: any) => x.coin === sym);
  const steps: { label: string; action: any }[] = []; let meta: any;
  if (action === "cancel") {
    const oid = Number(b.orderId);
    if (!Number.isInteger(oid) || !(await hl.openOrders(ag.account)).some((o: any) => o.oid === oid)) throw new HttpError(404, "no_order");
    steps.push({ label: `Cancel ${sym} order ${oid}`, action: hl.cancelAction(m, oid) });
    meta = { action, symbol: sym, orderId: oid };
  } else if (action === "open" || action === "limit") {
    if (pos) throw new HttpError(409, "position_open");
    const side: "long" | "short" = b.side === "short" ? "short" : "long";
    const days = Number(b.days), margin = Number(b.margin), want = Number(b.leverage);
    if (!Number.isInteger(days) || days < 0 || days > 30) throw new HttpError(400, "bad_days");
    if (!(margin >= PAC_LIMITS.minMargin && margin <= PAC_LIMITS.maxMargin)) throw new HttpError(400, "bad_margin");
    if (margin > acct.available) throw new HttpError(409, "hyperliquid_low_balance");
    const a = await assetInfo("c:" + sym);
    const limit = action === "limit" ? Number(b.price) : null;
    if (limit != null && !(limit > 0 && (side === "long" ? limit < mark : limit > mark) && Math.abs(limit / mark - 1) < 0.5)) throw new HttpError(400, "bad_price");
    const entry = limit ?? mark;
    const risk = await riskOf({ ...a, price: mark }, side, entry, Math.max(1, Math.min(100, want || 1)), days ? days * 24 : 1 / 6);
    const cap = Math.min(m.maxLeverage, Math.floor(risk.maxLeverage ?? 0));
    if (cap < 1) throw new HttpError(422, "no_safe_leverage");
    const lev = Math.floor(want);
    if (!(lev >= 1)) throw new HttpError(400, "bad_leverage");
    if (lev > cap) throw Object.assign(new HttpError(422, "above_safe_leverage"), { extra: { safe: cap } });
    const stop = Number(b.stop) > 0 && (side === "long" ? Number(b.stop) < entry : Number(b.stop) > entry) ? Number(b.stop) : null;
    const tp = Number(b.tp) > 0 && (side === "long" ? Number(b.tp) > entry : Number(b.tp) < entry) ? Number(b.tp) : null;
    const riskUsd = Number(b.riskUsd) > 0 ? Number(b.riskUsd) : null;
    if (riskUsd && !stop) throw new HttpError(400, "stop_needed");
    const byRisk = riskUsd && stop ? riskUsd / (Math.abs(entry - stop) + entry * 0.0009) * entry : Infinity;   // 0.045% taker each way
    const notional = Math.min(margin * lev, PAC_LIMITS.maxNotional, byRisk);
    const sz = hl.roundSz(notional / entry, m.szDecimals);
    if (sz * entry < 10) throw new HttpError(400, "too_small");                                                   // Hyperliquid's $10 minimum
    steps.push({ label: `Use isolated margin on ${sym} at ${lev}×`, action: hl.leverageAction(m, lev, true) });
    const px = hl.roundPx(entry, m.szDecimals);
    steps.push({ label: limit != null ? `${side === "long" ? "Buy" : "Sell"} ${sz} ${sym} at ${px} (limit)` : `${side === "long" ? "Buy" : "Sell"} ${sz} ${sym} at market`
      + (tp ? `, take-profit ${hl.roundPx(tp, m.szDecimals)}` : "") + (stop ? `, stop ${hl.roundPx(stop, m.szDecimals)}` : ""),
      action: hl.orderAction(m, { isBuy: side === "long", sz, px: entry, limit: limit != null, tp, sl: stop }) });
    const A: Asset = { ...a, price: mark }, H = days ? days * 24 : 24;
    const [fill, pStop, pTp] = await Promise.all([limit != null ? touchSafe(A, limit, H) : 1, stop ? touchSafe(A, stop, H) : null, tp ? touchSafe(A, tp, H) : null]);
    meta = { action, symbol: sym, side, leverage: lev, safe: cap, margin, amount: sz, notionalUsd: sz * entry, mark, entry, days, stop, tp, riskUsd,
      sizedByRisk: byRisk < margin * lev, fillChance: fill, stopChance: pStop, tpChance: pTp, touch: risk.touch, liquidationPrice: risk.liquidationPrice, source: risk.source };
  } else if (action === "close" || action === "reduce" || action === "margin") {
    if (!pos) throw new HttpError(404, "no_position");
    if (action === "close") {
      steps.push({ label: `Close ${sym} ${pos.side}`, action: hl.orderAction(m, { isBuy: pos.side === "short", sz: hl.roundSz(pos.qty, m.szDecimals), px: mark, reduceOnly: true, slip: 0.03 }) });
      meta = { action, symbol: sym, amount: pos.qty, mark };
    } else {
      const d = await hlDecision(pos, m, acct.available);
      if (d.act === "hold") throw new HttpError(409, "already_safe");
      if (action === "margin") {
        if (pos.marginType !== "isolated") throw new HttpError(409, "cross_margin");
        if (!(d.usd! >= 1) || d.usd! > acct.available) throw new HttpError(409, "hyperliquid_low_balance");
        steps.push({ label: `Add ${d.usd!.toFixed(2)} USDC margin to ${sym}`, action: hl.marginAction(m, d.usd!) });
        meta = { action, symbol: sym, usd: d.usd, safe: d.safe, mark };
      } else {
        if (!(d.cut! > 0)) throw new HttpError(409, "no_plan");
        steps.push({ label: `Cut ${sym} ${pos.side} by ${d.cut}`, action: hl.orderAction(m, { isBuy: pos.side === "short", sz: d.cut!, px: mark, reduceOnly: true, slip: 0.03 }) });
        meta = { action, symbol: sym, amount: d.cut, safe: d.safe, mark };
      }
    }
  } else if (action === "tpsl") {
    if (!pos) throw new HttpError(404, "no_position");
    const tp = Number(b.tp) > 0 && (pos.side === "long" ? Number(b.tp) > mark : Number(b.tp) < mark) ? Number(b.tp) : null;
    const sl = Number(b.stop) > 0 && (pos.side === "long" ? Number(b.stop) < mark : Number(b.stop) > mark) ? Number(b.stop) : null;
    if (!tp && !sl) throw new HttpError(400, "bad_level");
    const o = hl.orderAction(m, { isBuy: pos.side === "long", sz: hl.roundSz(pos.qty, m.szDecimals), px: mark, tp, sl });
    steps.push({ label: `Set ${sym}${tp ? " take-profit " + hl.roundPx(tp, m.szDecimals) : ""}${sl ? " stop " + hl.roundPx(sl, m.szDecimals) : ""}`,
      action: { type: "order", orders: o.orders.slice(1), grouping: "positionTpsl" } });
    meta = { action, symbol: sym, tp, stop: sl, mark };
  } else throw new HttpError(400, "bad_action");
  return { ref: hlRef({ user, steps, meta }), steps: steps.map(s => ({ label: s.label })), summary: meta };
}
async function hlSubmit(user: string, b: any) {
  const p = hlPending.get(String(b.ref ?? ""));
  if (!p || p.user !== user || p.exp < Date.now() || !p.steps) throw new HttpError(410, "expired");
  hlPending.delete(String(b.ref));
  const ag = await hlAgentOf(user);
  if (!ag) throw new HttpError(409, "hl_no_key");
  const done: any[] = [];
  for (let i = 0; i < p.steps.length; i++) {
    try { done.push(await hl.act(ag.sealed, p.steps[i].action, ag.account)); }
    catch (e: any) { throw Object.assign(new HttpError(409, "venue_rejected"), { extra: { detail: e?.detail ?? e?.message ?? null, step: p.steps[i].label, done: i } }); }
  }
  const m = p.meta;
  await q(`insert into venue_actions (wallet, venue, action, symbol, side, leverage, amount, notional, meta) values ($1,'hyperliquid',$2,$3,$4,$5,$6,$7,$8)`,
    [user, m.action, m.symbol, m.side ?? null, m.leverage ?? null, m.amount ?? m.usd ?? null, m.notionalUsd ?? (m.amount && m.mark ? m.amount * m.mark : m.usd ?? null), JSON.stringify(m)]).catch(() => {});
  const st = done.at(-1)?.statuses?.[0];
  return { ok: true, action: m.action, symbol: m.symbol, orderId: st?.resting?.oid ?? st?.filled?.oid ?? null, filled: st?.filled ?? null };
}
/** What the guard would do for one Hyperliquid position: hold, add margin, or cut to the safe size. */
async function hlDecision(pos: any, m: any, available: number) {
  const card: any = await positionCard(pos);
  const plan = card.plan;
  if (!plan || plan.safe || !(plan.addCollateralUsd > 0 || plan.cutSizeToUsd >= 0)) return { act: "hold" as const, card };
  const usd = Math.ceil(Number(plan.addCollateralUsd) * 1.02 * 100) / 100;
  const cutQty = pos.qty * (1 - Number(plan.cutSizeToUsd) / pos.sizeUsd);
  const cut = hl.roundSz(Math.min(pos.qty, cutQty + 10 ** -m.szDecimals), m.szDecimals);
  if (pos.marginType === "isolated" && usd > 0 && available >= usd) return { act: "margin" as const, usd, cut, safe: plan.safeLeverage, card };
  return { act: "cut" as const, usd, cut, safe: plan.safeLeverage, card };
}
/** The Hyperliquid guard on or off (a module-level function: inside api() the name q is the URL's parameters). */
async function hlSetGuard(wallet: string, on: boolean) { await q(`update agents set guard = $2 where wallet = $1 and venue = 'hyperliquid'`, [wallet, on]); }
async function hlGuardApply(wallet: string, ag: any, pos: any, m: any, available: number) {
  const d = await hlDecision(pos, m, available);
  if (d.act === "hold") return null;
  if (d.act === "margin") await hl.act(ag.sealed, hl.marginAction(m, d.usd), ag.account);
  else if (d.cut > 0) await hl.act(ag.sealed, hl.orderAction(m, { isBuy: pos.side === "short", sz: d.cut, px: m.mark, reduceOnly: true, slip: 0.03 }), ag.account);
  else return null;
  await q(`insert into venue_actions (wallet, venue, action, symbol, amount, meta) values ($1,'hyperliquid',$2,$3,$4,$5)`,
    [wallet, "guard_" + d.act, pos.coin, d.act === "margin" ? d.usd : d.cut, JSON.stringify({ via: "auto" })]).catch(() => {});
  return d.act === "margin" ? `added ${d.usd.toFixed(2)} USDC margin to ${pos.coin}` : `cut ${pos.coin} by ${d.cut} to the safe size`;
}
let hlGuarding = false;
async function hlGuardTick() {
  if (hlGuarding || !pool || !hl.automation) return; hlGuarding = true;
  try {
    for (const ag of await q(`select wallet, agent, sealed, account from agents where venue = 'hyperliquid' and revoked_at is null and guard`)) {
      try {
        const { a, mk, positions } = await hlPositions(ag.account);
        for (const p of positions) {
          const done = await hlGuardApply(ag.wallet, ag, p, mk[p.coin], a.available).catch((e: any) => { console.error("hl guard", p.coin, e?.detail ?? e?.message); return null; });
          if (done) await alertOwner(ag.wallet, "guard", `<b>Guard acted on ${hx(p.coin)} ${p.side} (Hyperliquid)</b>\nHalley ${hx(done)}: the chance of liquidation in 24 hours was over ${MAX_RISK * 100}%.`).catch(() => {});
        }
      } catch (e: any) { console.error("hl guard", ag.wallet.slice(0, 6), e?.message); }
    }
  } finally { hlGuarding = false; }
}
/** Hyperliquid fills in the shape the court reads. */
async function hlFills(account: string) {
  return (await hl.fills(account)).filter((f: any) => /^(Open|Close) (Long|Short)$/.test(f.dir)).map((f: any) => {
    const [k, s] = f.dir.toLowerCase().split(" ");
    return { symbol: f.coin, side: `${k}_${s}`, amount: f.sz, price: f.px, created_at: f.time, fee: f.fee };
  });
}

/* ---------------- path extremes for touch markets (settlement) ---------------- */
async function pathExtreme(key: string, from: Date, to: Date, dir: string, proof?: any): Promise<number> {
  const lo = dir === "below";
  if (key.startsWith("c:")) {
    const { id } = await cgCoin(key.slice(2).toUpperCase());
    // hourly candles that lie wholly inside the term, plus CoinGecko's finest prices for the edges
    // (5-minute points for terms up to a day): a touch outside the term never counts, a touch between samples does
    const candles = (await qaPath(id, +from, +to)).filter(r => r.t - 3600e3 >= +from - 60e3 && r.t <= +to + 60e3);
    const j = await cg(`/coins/${id}/market_chart/range?vs_currency=usd&from=${Math.floor(+from / 1000)}&to=${Math.ceil(+to / 1000)}`);
    const px = (j.prices ?? []).filter((p: number[]) => p[0] >= +from - 60e3 && p[0] <= +to + 60e3).map((p: number[]) => Number(p[1])).filter((v: number) => v > 0);
    const pts = [...(j.prices ?? []).filter((p: number[]) => p[0] >= +from - 60e3 && p[0] <= +to + 60e3 && Number(p[1]) > 0).map((p: number[]) => ({ t: p[0], v: Number(p[1]), s: "price" })),
      ...candles.map(r => ({ t: r.t, v: lo ? r.l : r.h, s: "hourly candle" }))];
    if (!pts.length) throw new Error("no_path");
    const best = pts.reduce((a, b) => (lo ? b.v < a.v : b.v > a.v) ? b : a);
    if (proof) Object.assign(proof, { at: new Date(best.t).toISOString(), from: best.s, source: `CoinGecko /coins/${id}`, points: pts.length });
    return best.v;
  }
  // long tail: the pool's own minute candles from CoinGecko onchain (1-minute up to 15 hours, then 5 and 15), hourly as a fallback
  const t = await tokenInfo(key);
  const mins = Math.max(1, (+to - +from) / 60e3), agg = mins <= 900 ? 1 : mins <= 4500 ? 5 : 15;
  let rows: number[][] = [], tf = `${agg}-minute`;
  try {
    const j = await cg(`/onchain/networks/solana/pools/${t.pool}/ohlcv/minute?aggregate=${agg}&limit=${Math.min(1000, Math.ceil(mins / agg) + 4)}&currency=usd&token=${key}&before_timestamp=${Math.ceil(+to / 1000) + 60}`);
    rows = (j.data?.attributes?.ohlcv_list ?? []).filter((r: number[]) => r[0] * 1000 >= +from - agg * 60e3 && r[0] * 1000 <= +to);
  } catch {}
  if (!rows.length) {
    tf = "hourly";
    const j = await cg(`/onchain/networks/solana/pools/${t.pool}/ohlcv/hour?aggregate=1&limit=${Math.min(1000, Math.ceil(mins / 60) + 2)}&currency=usd&token=${key}`);
    rows = (j.data?.attributes?.ohlcv_list ?? []).filter((r: number[]) => r[0] * 1000 >= +from - 3600e3 && r[0] * 1000 <= +to);
  }
  if (!rows.length) throw new Error("no_path");
  const best = rows.reduce((a, b) => (lo ? Number(b[3]) < Number(a[3]) : Number(b[2]) > Number(a[2])) ? b : a);
  if (proof) Object.assign(proof, { at: new Date(best[0] * 1000).toISOString(), from: `${tf} candle`, source: `CoinGecko onchain pool ${t.pool}`, points: rows.length });
  return Number(lo ? best[3] : best[2]);
}

/* ---------------- markets on pm-AMM (Solana devnet) ---------------- */
const MARKET_LIQUIDITY = Number(process.env.MARKET_LIQUIDITY ?? 50);   // mUSDC Halley seeds into each market
const PER_WALLET_DAY = Number(process.env.MARKETS_PER_WALLET_DAY ?? 5);
const GLOBAL_DAY = Number(process.env.MARKETS_PER_DAY ?? 60);
const DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const PDA = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const sessionOf = (req: IncomingMessage): string | null => untoken(cookies(req).hl_s)?.address ?? null;
const fmtStrike = (v: number) => v >= 100 ? "$" + v.toFixed(0) : v >= 1 ? "$" + v.toFixed(2) : "$" + Number(v.toPrecision(4)).toString();
const pad = (n: number) => String(n).padStart(2, "0");
function questionText(symbol: string, dir: string, strike: number, end: Date) {
  const mon = end.toLocaleString("en-GB", { month: "short", timeZone: "UTC" });
  const sym = symbol.replace(/^\$/, "").slice(0, 10).toUpperCase();
  return `${sym} ${dir} ${fmtStrike(strike)} by ${end.getUTCDate()} ${mon} ${pad(end.getUTCHours())}:${pad(end.getUTCMinutes())} UTC?`;
}

async function chainState(pdas: string[]) {
  if (!pdas.length) return new Map<string, any>();
  const key = "cs:" + pdas.join(",");
  const states = await cached(key, 15e3, async () => { try { return await chain.readMarkets(pdas); } catch { return []; } });
  return new Map<string, any>(states.filter(Boolean).map((s: any) => [s.pda, s]));
}
function publicMarket(r: any, s?: any) {
  return { pda: r.pda, marketId: Number(r.market_id), mint: r.mint, symbol: r.symbol, question: r.question, dir: r.dir, strike: r.strike,
    spot: r.spot, days: r.days, fair: r.fair, seedBps: r.seed_bps, source: r.source, coverage80: r.coverage80, liquidity: r.liquidity_usdc,
    creator: r.creator, tx: r.tx, createdAt: r.created_at, endAt: r.end_at, settledAt: r.settled_at, settlePrice: r.settle_price, settleProof: r.settle_proof ?? null, settleTx: r.settle_tx ?? null, outcome: r.outcome,
    crowd: s && !s.resolved ? s.price : null, poolLiquidity: s?.liquidity ?? null, resolvedOnChain: s?.resolved ?? null,
    program: r.program ? { name: r.program, id: guard.programId()?.toBase58() ?? null, touchAccount: (() => { try { return guard.touchPda(r.pda); } catch { return null; } })(), touchTx: r.program_touch_tx ?? null } : null,
    trades: r.trades != null ? Number(r.trades) : undefined, kind: r.kind ?? "close", position: r.position ?? null,
    touchedAt: r.touched_at ?? null, touchPrice: r.touch_price ?? null, closeNote: r.close_note ?? null };
}

async function listMarkets(status: string, mine: string | null) {
  const where = status === "settled" ? "m.settled_at is not null" : status === "all" ? "true" : "m.settled_at is null";
  const rows = await q(`select m.*, (select count(*) from trades t where t.pda = m.pda) as trades from markets m
    where ${where} ${mine ? "and (m.creator = $1 or exists (select 1 from trades t where t.pda = m.pda and t.wallet = $1))" : ""}
    order by ${status === "settled" ? "m.settled_at desc" : "m.end_at asc"} limit 100`, mine ? [mine] : []);
  const st = status === "settled" ? new Map() : await chainState(rows.map((r: any) => r.pda));
  return rows.map((r: any) => publicMarket(r, st.get(r.pda)));
}
const LP_DEPS = () => ({ q, getMarket, HttpError, cache });
let LPI: any = null;
const LP = () => (LPI ??= initLp(LP_DEPS()));
async function getMarket(pda: string) {
  if (!PDA.test(pda)) throw new HttpError(400, "bad_market");
  const [r] = await q(`select m.*, (select count(*) from trades t where t.pda = m.pda) as trades from markets m where pda = $1`, [pda]);
  if (!r) throw new HttpError(404, "not_found");
  const st = await chainState([pda]);
  return publicMarket(r, st.get(pda));
}

async function openMarket(creator: string, b: any) {
  const mint = String(b.mint ?? ""), dir = b.dir === "below" ? "below" : "above", days = Number(b.days), strike = Number(b.strike);
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new HttpError(400, "bad_days");
  const [{ n: mineToday }] = await q(`select count(*)::int n from markets where creator = $1 and created_at > now() - interval '1 day'`, [creator]);
  if (mineToday >= PER_WALLET_DAY) throw new HttpError(429, "market_limit");
  const [{ n: allToday }] = await q(`select count(*)::int n from markets where created_at > now() - interval '1 day' and ladder is null`);
  if (allToday >= GLOBAL_DAY) throw new HttpError(429, "market_limit_global");
  const o: any = await odds(mint, strike, days);          // priced here, never trusted from the browser
  const fair = dir === "above" ? o.above : o.below;
  const seedBps = Math.max(100, Math.min(9900, Math.round(fair * 10000)));
  const dup = await q(`select pda from markets where mint = $1 and dir = $2 and strike = $3 and days = $4 and settled_at is null and created_at > now() - interval '1 hour'`, [mint, dir, strike, days]);
  if (dup.length) return getMarket(dup[0].pda);
  const b0 = await chain.builderStatus();
  if (!b0.configured) throw new HttpError(503, "chain_not_configured");
  if (b0.sol < 0.06) throw new HttpError(503, "maker_needs_sol");
  if (b0.usdc < MARKET_LIQUIDITY) { chain.topUpBuilder().catch(() => {}); throw new HttpError(503, "maker_needs_usdc"); }
  const durationSecs = days * 86400, end = new Date(Date.now() + durationSecs * 1000);
  const question = questionText(o.token.symbol, dir, strike, end);
  const r = await chain.createMarket({ name: question, durationSecs, initialPriceBps: seedBps, depositUsdc: MARKET_LIQUIDITY });
  const cov = o.calibration?.coverage80 ?? null;
  await q(`insert into markets (market_id, pda, mint, symbol, question, dir, strike, spot, days, fair, seed_bps, source, coverage80, liquidity_usdc, creator, tx, end_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [r.marketId, r.pda, mint, o.token.symbol, question, dir, strike, o.token.price, days, fair, seedBps, o.source, cov, MARKET_LIQUIDITY, creator, r.signature, end]);
  chain.topUpBuilder().catch(() => {});
  return getMarket(r.pda);
}

/* liquidation insurance: a touch market at the position's liquidation price, seeded at the engine's touch chance */
function touchQuestion(symbol: string, barrier: number, end: Date) {
  const mon = end.toLocaleString("en-GB", { month: "short", timeZone: "UTC" });
  const sym = symbol.replace(/^\$/, "").slice(0, 10).toUpperCase();
  return `Will ${sym} touch ${fmtStrike(barrier)} by ${end.getUTCDate()} ${mon} ${pad(end.getUTCHours())}:${pad(end.getUTCMinutes())} UTC?`;
}
async function openInsurance(creator: string, b: any) {
  if (b.barrier != null) return openPolicy(creator, b);
  const c: any = await checkTrade(b);
  const [{ n: mineToday }] = await q(`select count(*)::int n from markets where creator = $1 and created_at > now() - interval '1 day'`, [creator]);
  if (mineToday >= PER_WALLET_DAY) throw new HttpError(429, "market_limit");
  const [{ n: allToday }] = await q(`select count(*)::int n from markets where created_at > now() - interval '1 day' and ladder is null`);
  if (allToday >= GLOBAL_DAY) throw new HttpError(429, "market_limit_global");
  if (c.asset.liquidityUsd != null && !c.asset.engine && c.asset.liquidityUsd < 100_000) throw new HttpError(422, "pool_too_thin");
  if (c.tail) await issuerGuard(c.asset.key);
  const barrier = Number(c.insurance.barrier.toPrecision(5)), dir = c.insurance.dir, days = c.days;
  const dup = await q(`select pda from markets where kind = 'touch' and mint = $1 and dir = $2 and abs(strike - $3) / $3 < 0.002 and days = $4
    and settled_at is null and created_at > now() - interval '1 hour'`, [c.asset.key, dir, barrier, days]);
  if (dup.length) return getMarket(dup[0].pda);
  const b0 = await chain.builderStatus();
  if (!b0.configured) throw new HttpError(503, "chain_not_configured");
  if (b0.sol < 0.06) throw new HttpError(503, "maker_needs_sol");
  if (b0.usdc < MARKET_LIQUIDITY) { chain.topUpBuilder().catch(() => {}); throw new HttpError(503, "maker_needs_usdc"); }
  const durationSecs = days ? days * 86400 : 600, end = new Date(Date.now() + durationSecs * 1000);
  const question = touchQuestion(c.asset.symbol, barrier, end);
  const r = await chain.createMarket({ name: question, durationSecs, initialPriceBps: c.insurance.seedBps, depositUsdc: MARKET_LIQUIDITY });
  await q(`insert into markets (market_id, pda, mint, symbol, question, dir, strike, spot, days, fair, seed_bps, source, coverage80, liquidity_usdc, creator, tx, end_at, kind, position)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'touch',$18)`,
    [r.marketId, r.pda, c.asset.key, c.asset.symbol, question, dir, barrier, c.asset.price, days, c.insurance.fair, c.insurance.seedBps,
     c.liquidation.source, c.liquidation.calibration?.coverage80 ?? null, MARKET_LIQUIDITY, creator, r.signature, end,
     JSON.stringify({ side: c.side, leverage: c.leverage, entry: c.entry })]);
  chain.topUpBuilder().catch(() => {});
  return getMarket(r.pda);
}

/** Policy on any level for a term in hours (from a live position or by hand): YES pays if the level is touched. */
async function openPolicy(creator: string, b: any) {
  const a0 = await assetInfo(String(b.asset ?? ""));
  const hours = Number(b.hours);
  if (!POLICY_HOURS.includes(hours)) throw new HttpError(400, "bad_hours");
  const spot = Number(b.mark) > 0 && Math.abs(Number(b.mark) / a0.price - 1) < 0.03 ? Number(b.mark) : a0.price;
  const a: Asset = { ...a0, price: spot };
  const barrier = Number(Number(b.barrier).toPrecision(5));
  if (!(barrier > 0) || Math.abs(Math.log(barrier / spot)) < 0.001) throw new HttpError(400, "bad_level");
  if (a.mint && !a.engine && (a.liquidityUsd ?? 0) < 100_000) throw new HttpError(422, "pool_too_thin");
  if (a.mint && !a.engine) await issuerGuard(a.mint);
  const dir = barrier < spot ? "below" : "above", days = hours / 24;
  const [{ n: mineToday }] = await q(`select count(*)::int n from markets where creator = $1 and created_at > now() - interval '1 day'`, [creator]);
  if (mineToday >= PER_WALLET_DAY) throw new HttpError(429, "market_limit");
  const [{ n: allToday }] = await q(`select count(*)::int n from markets where created_at > now() - interval '1 day' and ladder is null`);
  if (allToday >= GLOBAL_DAY) throw new HttpError(429, "market_limit_global");
  const dup = await q(`select pda from markets where kind = 'touch' and mint = $1 and dir = $2 and abs(strike - $3) / $3 < 0.002 and days = $4
    and settled_at is null and created_at > now() - interval '1 hour'`, [a.key, dir, barrier, days]);
  if (dup.length) return getMarket(dup[0].pda);
  const position = b.position && typeof b.position === "object" ? await policyPosition(b.position) : null;
  const t = await touchOf(a, barrier, hours);                     // priced here, never trusted from the browser
  const seedBps = seedWithLoad(t.p);              // fair price plus the premium load
  const b0 = await chain.builderStatus();
  if (!b0.configured) throw new HttpError(503, "chain_not_configured");
  if (b0.sol < 0.06) throw new HttpError(503, "maker_needs_sol");
  if (b0.usdc < MARKET_LIQUIDITY) { chain.topUpBuilder().catch(() => {}); throw new HttpError(503, "maker_needs_usdc"); }
  const durationSecs = hours * 3600, end = new Date(Date.now() + durationSecs * 1000);
  const question = touchQuestion(a.symbol, barrier, end);
  const r = await chain.createMarket({ name: question, durationSecs, initialPriceBps: seedBps, depositUsdc: MARKET_LIQUIDITY });
  await q(`insert into markets (market_id, pda, mint, symbol, question, dir, strike, spot, days, fair, seed_bps, source, coverage80, liquidity_usdc, creator, tx, end_at, kind, position)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'touch',$18)`,
    [r.marketId, r.pda, a.key, a.symbol, question, dir, barrier, spot, days, t.p, seedBps, t.source, null, MARKET_LIQUIDITY, creator, r.signature, end,
     position ? JSON.stringify(position) : null]);
  chain.topUpBuilder().catch(() => {});
  return getMarket(r.pda);
}

/* ---------------- funding cover: pays if a perp's funding costs your side more than a line over the term ----------------
   Funding is the other way a leveraged position bleeds. The record is Hyperliquid's own hourly funding (public, mainnet):
   the market asks whether the sum of the hourly rates over the term goes past the line, against longs (positive) or
   shorts (negative). Priced on that history: the share of all past windows of the same length that crossed the line,
   half on 90 days, half on the last 14 (the regime now), never under 2%. Settled on the same record at the close. */
const HL_MAIN = "https://api.hyperliquid.xyz/info";
const FC_DAYS = [1, 3, 7];
async function hlFunding(coin: string, fromMs: number, toMs = Date.now()): Promise<{ t: number; r: number }[]> {
  const out: { t: number; r: number }[] = [];
  let start = fromMs;
  for (let i = 0; i < 12 && start < toMs; i++) {
    const r = await fetch(HL_MAIN, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "fundingHistory", coin, startTime: start, endTime: toMs }), signal: AbortSignal.timeout(15e3) });
    if (!r.ok) throw new HttpError(503, "funding_unavailable");
    const j: any[] = await r.json();
    if (!Array.isArray(j) || !j.length) break;
    for (const x of j) out.push({ t: Number(x.time), r: Number(x.fundingRate) });
    start = Number(j[j.length - 1].time) + 1;
    if (j.length < 500) break;
  }
  return out.filter(x => Number.isFinite(x.r) && x.t <= toMs);
}
const hlHist = (coin: string) => cached("hlf:" + coin, 3600e3, () => hlFunding(coin, Date.now() - 90 * 86400e3));
/** P(sum of the next `hours` hourly rates, signed against `side`, >= need). */
function fundingP(rates: number[], hours: number, need: number) {
  const share = (xs: number[]) => {
    if (xs.length < hours + 24) return null;
    let sum = 0, hit = 0, n = 0;
    for (let i = 0; i < xs.length; i++) { sum += xs[i]; if (i >= hours) sum -= xs[i - hours]; if (i >= hours - 1) { n++; if (sum >= need) hit++; } }
    return (hit + 0.5) / (n + 1);
  };
  const all = share(rates), recent = share(rates.slice(-14 * 24));
  if (all == null) return null;
  return Math.min(0.95, Math.max(0.02, recent == null ? all : 0.5 * all + 0.5 * recent));
}
const fcSign = (side: string) => side === "short" ? -1 : 1;
async function fundingQuote(b: any) {
  const coin = String(b.coin ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12), side = b.side === "short" ? "short" : "long";
  const days = FC_DAYS.includes(Number(b.days)) ? Number(b.days) : 7, hours = days * 24;
  const h = await hlHist(coin);
  if (h.length < 30 * 24) throw new HttpError(404, "no_funding_history");
  const sg = fcSign(side), rates = h.map(x => x.r * sg);           // positive = this side pays
  const win: number[] = []; let sum = 0;
  for (let i = 0; i < rates.length; i++) { sum += rates[i]; if (i >= hours) sum -= rates[i - hours]; if (i >= hours - 1) win.push(sum); }
  const sorted = [...win].sort((x, y) => x - y), qt = (f: number) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))];
  const now = h.slice(-24).reduce((a, x) => a + x.r * sg, 0) / Math.min(24, h.length);
  const floor = hours * 0.0000025;                                  // a fifth of the base rate (0.00125%/h): the line is always a real cost
  const lines = [...new Set([0.75, 0.9, 0.97].map(f => Math.max(floor, qt(f))).map(x => Number(x.toPrecision(2))))].sort((x, y) => x - y);
  const options = lines.map(line => ({ line, p: fundingP(rates, hours, line), perTenK: line * 10000 }));
  return { coin, side, days, hours, nowHourly: now, typical: qt(0.5), worst: sorted.at(-1), points: h.length, options,
    source: "Hyperliquid hourly funding, 90 days", note: "YES pays 1 mUSDC each if funding over the term costs this side more than the line. A $10,000 position pays the line × $10,000 in funding at that point." };
}
function fundingQuestion(coin: string, side: string, line: number, end: Date) {
  const mon = end.toLocaleString("en-GB", { month: "short", timeZone: "UTC" });
  return `Will ${coin} funding cost ${side}s over ${(line * 100).toFixed(line < 0.01 ? 2 : 1)}% by ${end.getUTCDate()} ${mon} ${pad(end.getUTCHours())}:${pad(end.getUTCMinutes())} UTC?`;
}
async function openFundingCover(creator: string, b: any) {
  const qt = await fundingQuote(b);
  const line = Number(b.line);
  const opt = qt.options.find(o => Math.abs(o.line - line) < 1e-12) ?? (line > 0 && line < 0.5 ? { line, p: fundingP((await hlHist(qt.coin)).map(x => x.r * fcSign(qt.side)), qt.hours, line), perTenK: line * 1e4 } : null);
  if (!opt || opt.p == null) throw new HttpError(400, "bad_line");
  const dir = qt.side === "short" ? "below" : "above", strike = qt.side === "short" ? -opt.line : opt.line, days = qt.days, mint = "hl:" + qt.coin;
  const dup = await q(`select pda from markets where kind = 'funding' and mint = $1 and dir = $2 and abs(strike - $3) < 1e-9 and days = $4 and settled_at is null and created_at > now() - interval '1 hour'`, [mint, dir, strike, days]);
  if (dup.length) return getMarket(dup[0].pda);
  const [{ n: mineToday }] = await q(`select count(*)::int n from markets where creator = $1 and created_at > now() - interval '1 day'`, [creator]);
  if (mineToday >= PER_WALLET_DAY) throw new HttpError(429, "market_limit");
  const b0 = await chain.builderStatus();
  if (!b0.configured) throw new HttpError(503, "chain_not_configured");
  if (b0.sol < 0.06) throw new HttpError(503, "maker_needs_sol");
  if (b0.usdc < MARKET_LIQUIDITY) { chain.topUpBuilder().catch(() => {}); throw new HttpError(503, "maker_needs_usdc"); }
  const durationSecs = qt.hours * 3600, end = new Date(Date.now() + durationSecs * 1000);
  const question = fundingQuestion(qt.coin, qt.side, opt.line, end);
  const seedBps = seedWithLoad(opt.p);
  const r = await chain.createMarket({ name: question, durationSecs, initialPriceBps: seedBps, depositUsdc: MARKET_LIQUIDITY });
  await q(`insert into markets (market_id, pda, mint, symbol, question, dir, strike, spot, days, fair, seed_bps, source, coverage80, liquidity_usdc, creator, tx, end_at, kind, position)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'funding',$18)`,
    [r.marketId, r.pda, mint, qt.coin, question, dir, strike, qt.nowHourly * fcSign(qt.side), days, opt.p, seedBps, qt.source, null, MARKET_LIQUIDITY, creator, r.signature, end,
     JSON.stringify({ venue: "hyperliquid", coin: qt.coin, side: qt.side, line: opt.line })]);
  chain.topUpBuilder().catch(() => {});
  return getMarket(r.pda);
}
/** Funding over a market's term, as Hyperliquid recorded it; null until the record covers the whole term. */
async function fundingSettle(m: any) {
  const from = +new Date(m.created_at), to = +new Date(m.end_at), coin = String(m.mint).slice(3);
  const pts = (await hlFunding(coin, from, to)).filter(x => x.t > from && x.t <= to);
  const hours = (to - from) / 3600e3;
  if (pts.length < Math.floor(hours) - 1) return null;
  const sum = pts.reduce((a, x) => a + x.r, 0);
  return { sum, points: pts.length, first: new Date(pts[0].t).toISOString(), last: new Date(pts.at(-1)!.t).toISOString() };
}

/** The position a policy insures. With the wallet given, its margin is read again from the venue (the cached positions
    report); a margin only the browser vouches for is held to COVER_UNVERIFIED. The wallet is not stored: markets are public. */
const COVER_UNVERIFIED = 50;
async function policyPosition(p: any) {
  const w = String(p.wallet ?? "").trim(), coin = String(p.coin ?? "").toUpperCase().slice(0, 20), side = p.side === "short" ? "short" : "long", venue = String(p.venue ?? "").slice(0, 20);
  const live = w && coin ? (await report(w).catch(() => null))?.positions?.find((x: any) => String(x.coin).toUpperCase() === coin && x.side === side && (!venue || x.venue === venue)) : null;
  const coll = Number(live?.collateralUsd) > 0 ? Number(live.collateralUsd) : Math.min(COVER_UNVERIFIED, Number(p.collateralUsd) || COVER_UNVERIFIED);
  return { venue, side, coin: coin || null, leverage: Number(p.leverage) || null, entry: Number(p.entry) || null,
    sizeUsd: Number(p.sizeUsd) || null, collateralUsd: Number(coll.toFixed(2)), verified: Boolean(live) };
}
/** Cover is sized to the position it insures: on a market with a position, one wallet's YES can't pay out more than that
    position's margin. YES out <= amount * 0.98 / price (2% fee in, the price only rises as you buy), so maxAmount can't buy
    past the cap. A newer prepared buy replaces the wallet's earlier unsigned ones, so two quotes can't double the cover.
    Call from prepareTrade before the build: await coverCheck(m, user, action, amount); */
async function coverCheck(m: any, user: string, action: string, amount: number) {
  if (action !== "buyYes" || !m?.position) return;
  const P = m.position, cap = Number(P.collateralUsd) > 0 ? Number(P.collateralUsd) : Math.min(COVER_UNVERIFIED, Number(P.sizeUsd) / Number(P.leverage) || COVER_UNVERIFIED);
  for (const [k, v] of pending) if (v.user === user && v.pda === m.pda && v.action === "buyYes") pending.delete(k);
  const [{ y }] = await q(`select coalesce(sum(case when action = 'buyYes' then coalesce(shares, 0) when action = 'sellYes' then -coalesce(amount, 0) else 0 end), 0)::float8 y
    from trades where pda = $1 and wallet = $2`, [m.pda, user]);
  const held = Math.max(0, Number(y)), price = Math.min(1, Math.max(0.01, Number(m.crowd ?? m.fair) || 0.01));
  const maxAmount = Math.floor(Math.max(0, cap - held) * price / 0.98 * 100) / 100;
  if (amount > maxAmount) throw Object.assign(new HttpError(422, maxAmount >= 0.1 ? "over_cover" : "cover_full"), { extra: { maxAmount, coverUsdc: cap, heldYes: Number(held.toFixed(2)) } });
}

/* trades: we build the transaction, the wallet signs, we relay only what we built */
/* transactions built and waiting for the user's signature (2 minutes). Kept in memory and in Postgres, so a deploy
   between "build" and "sign" does not lose them. */
class PendingStore extends Map<string, any> {
  set(k: string, v: any) {
    super.set(k, v);
    if (pool) q(`insert into pending_tx (ref, data, exp) values ($1,$2,to_timestamp($3 / 1000.0)) on conflict (ref) do update set data = excluded.data, exp = excluded.exp`, [k, JSON.stringify(v), v.exp]).catch(() => {});
    return this;
  }
  delete(k: string) {
    if (pool) q(`delete from pending_tx where ref = $1 or exp < now() - interval '1 hour'`, [k]).catch(() => {});
    return super.delete(k);
  }
  async load(k: string) {
    if (super.has(k) || !pool) return super.get(k);
    const [r] = await q(`select data from pending_tx where ref = $1 and exp > now()`, [k]).catch(() => []);
    if (r) super.set(k, typeof r.data === "string" ? JSON.parse(r.data) : r.data);
    return super.get(k);
  }
}
const pending = new PendingStore();
/* ---------------- plans: how Halley earns ----------------
   1. Market creator share: pm-AMM takes 2% of the USDC leg of every swap and pays half to the market's creator.
      Halley opens every policy and market, so it earns 1% of the volume, on chain, with no extra step.
   2. Pro: a monthly plan paid in mUSDC to the treasury. More watched wallets and checks every minute. */
const PLANS = {
  free: { name: "Free", wallets: 5, every: [5, 10, 30, 60] },
  pro: { name: "Pro", price: Number(process.env.PRO_PRICE ?? 9), days: 30, wallets: 25, every: [1, 5, 10, 30, 60] },
};
const SWAP_FEE = 0.02, CREATOR_SHARE = 0.5;
const planOf = (a: any) => a?.plan_until && +new Date(a.plan_until) > Date.now() ? "pro" : "free";
async function preparePro(user: string) {
  const t = await chain.buildPayment(user, PLANS.pro.price, { sponsor: true });
  const ref = randomBytes(12).toString("hex");
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  pending.set(ref, { message: t.message, user, pda: "", action: "pro", amount: PLANS.pro.price, shares: null, exp: Date.now() + 120e3, kind: "pro" });
  return { ref, tx: t.tx, message: t.message, summary: { ...t.summary, plan: "pro", days: PLANS.pro.days, to: chain.treasury() } };
}
async function prepareTrade(user: string, b: any) {
  const pda = String(b.pda ?? ""), action = String(b.action ?? ""), amount = Number(b.amount ?? 0);
  const m = await getMarket(pda);
  if (action === "payNow") return preparePayNow(user, m, amount);
  if (action === "keepCovered") return prepareKeep(user, m, amount, b);
  if (action !== "claim" && (m.settledAt || m.resolvedOnChain)) throw new HttpError(409, "market_closed");
  if (m.touchedAt && (action === "buyYes" || action === "buyNo")) throw new HttpError(409, "touched");
  if ((action === "buyYes" || action === "buyNo") && closingSoon(m)) throw new HttpError(409, "closing");
  await coverCheck(m, user, action, amount);
  const [{ n: today }] = await q(`select count(*)::int n from trades where wallet = $1 and at > now() - interval '1 day'`, [user]);
  const t = await chain.buildTrade(user, pda, action, amount, { sponsor: today < 40 });
  const ref = randomBytes(12).toString("hex");
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  pending.set(ref, { message: t.message, user, pda, action, amount, shares: Number(t.summary?.out) || null, exp: Date.now() + 120e3 });
  return { ref, tx: t.tx, message: t.message, summary: t.summary };
}
/* pay at the touch: on a market Halley's program resolves, once the program has a touch on record, YES is sold to the
   program's reserve at 1 mUSDC each right away. The program checks the touch and pays; Halley only builds the transaction. */
async function preparePayNow(user: string, m: any, amount: number) {
  if (!m.program) throw new HttpError(409, "not_program_market");
  const t: any = await guard.touch(m.pda);
  if (!t?.touched) throw new HttpError(409, "not_touched");
  if (t.outcome !== "open") throw new HttpError(409, "market_closed");
  const w = await chain.wallet(user, [m.pda]);
  const yes = w.positions.find((p: any) => p.pda === m.pda)?.yes ?? 0;
  const rsv = await guard.reserve();
  const pay = Math.floor(Math.min(amount > 0 ? amount : yes, yes, rsv) * 1e6) / 1e6;
  if (yes <= 0) throw new HttpError(409, "no_yes");
  if (pay <= 0) throw new HttpError(503, "reserve_empty");
  const t2 = await guard.buildPayAtTouch(user, m.pda, pay, { sponsor: true });
  const ref = randomBytes(12).toString("hex");
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  pending.set(ref, { message: t2.message, user, pda: m.pda, action: "payNow", amount: pay, shares: pay, exp: Date.now() + 120e3 });
  return { ref, tx: t2.tx, message: t2.message, summary: { out: pay, fee: 0, payNow: true, reserve: rsv } };
}
/* keep me covered: one approve (signed by the owner) lets Halley spend amount × times mUSDC to renew this policy at
   each close, at the position's liquidation price then. Halley never holds more than one renewal's premium, and only
   for the seconds between pulling it and sending the YES it bought. Stop any time; revoking the approve stops it too. */
async function prepareKeep(user: string, m: any, amount: number, b: any) {
  if (m.kind !== "touch" || !m.days) throw new HttpError(409, "not_a_policy");
  const hours = Math.round(Number(m.days) * 24);
  if (!POLICY_HOURS.includes(hours)) throw new HttpError(409, "not_a_policy");
  const times = Math.round(Number(b.times ?? 4));
  if (!(amount >= 0.1 && amount <= 100)) throw new HttpError(400, "bad_amount");
  if (!(times >= 1 && times <= 12)) throw new HttpError(400, "bad_times");
  const [{ n }] = await q(`select count(*)::int n from cover_renewals where owner = $1 and active`, [user]);
  if (n >= 5) throw new HttpError(429, "keep_limit");
  const pos = m.position ?? {};
  const t = await chain.buildApprove(user, amount * times);
  const ref = randomBytes(12).toString("hex");
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  pending.set(ref, { kind: "keep", message: t.message, user, pda: m.pda, action: "keepCovered", amount, exp: Date.now() + 120e3,
    keep: { asset: m.mint ?? ("c:" + m.symbol), symbol: m.symbol, hours, times, wallet: String(b.wallet ?? "").trim().slice(0, 64) || null,
      coin: pos.coin ?? m.symbol, side: pos.side ?? (m.dir === "below" ? "long" : "short"), venue: pos.venue ?? null } });
  return { ref, tx: t.tx, message: t.message, summary: { keep: true, amount, times, budget: amount * times, hours, sponsored: t.sponsored } };
}
async function submitTrade(user: string, b: any) {
  const p = await pending.load(String(b.ref ?? ""));
  if (!p || p.user !== user || p.exp < Date.now()) throw new HttpError(410, "expired");
  let sig: string;
  if (typeof b.signed === "string") {
    if (chain.messageOf(b.signed) !== p.message) throw new HttpError(400, "tx_changed");
    sig = await chain.submit({ signed: b.signed, user });
  } else if (typeof b.signature === "string" && typeof b.tx === "string") {
    if (chain.messageOf(b.tx) !== p.message) throw new HttpError(400, "tx_changed");
    sig = await chain.submit({ tx: b.tx, signature: b.signature, user });
  } else throw new HttpError(400, "bad_request");
  pending.delete(String(b.ref));
  if (p.kind === "pfund") {
    await q(`insert into venue_actions (wallet, venue, action, amount, tx) values ($1,'pacifica','fund',$2,$3)`, [user, p.amount, sig]).catch(() => {});
    return { signature: sig, funded: p.amount };
  }
  if (p.kind === "keep") {
    const k = p.keep;
    const [r] = await q(`insert into cover_renewals (owner, pda, asset, symbol, hours, amount, times_left, wallet, coin, side, venue, approve_tx)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id`, [user, p.pda, k.asset, k.symbol, k.hours, p.amount, k.times, k.wallet, k.coin, k.side, k.venue, sig]);
    return { signature: sig, keep: { id: r.id, amount: p.amount, times: k.times } };
  }
  if (p.kind === "mcp") return mcpPaid(user, p.action, p.amount, sig);
  if (p.kind === "pro") {   // the payment confirmed on chain: extend the plan from today or from its current end
    const [a] = await q(`update accounts set plan_until = greatest(coalesce(plan_until, now()), now()) + make_interval(days => $2) where address = $1 returning plan_until`, [user, PLANS.pro.days]);
    await q(`insert into payments (wallet, kind, amount, tx, until) values ($1,'pro',$2,$3,$4) on conflict do nothing`, [user, p.amount, sig, a?.plan_until ?? null]);
    await alertOwner(user, "plan", `<b>Halley Pro is on</b> until ${new Date(a.plan_until).toUTCString().slice(5, 16)}. Up to ${PLANS.pro.wallets} watched wallets, checks every minute.`).catch(() => {});
    return { signature: sig, plan: "pro", until: a?.plan_until };
  }
  await q(`insert into trades (pda, wallet, action, amount, shares, tx) values ($1,$2,$3,$4,$5,$6) on conflict do nothing`, [p.pda, user, p.action, p.amount || null, p.shares, sig]);
  cache.forEach((_, k) => { if (k.startsWith("cs:")) cache.delete(k); });
  return { signature: sig };
}
/** Fallback when the public faucet is busy: a little mUSDC from Halley's own stock, once a day per wallet. */
async function grantTestFunds(me: string) {
  const [{ n: had }] = await q(`select count(*)::int n from payments where wallet = $1 and kind = 'grant' and at > now() - interval '1 day'`, [me]);
  if (had) return null;
  const g = await chain.grantUsdc(me).catch((e: any) => ({ ok: false, error: e?.message }));
  if (!g.ok) { console.error("grant", g.error); return null; }
  await q(`insert into payments (wallet, kind, amount, tx) values ($1,'grant',$2,$3) on conflict do nothing`, [me, g.amount, g.signature]);
  return g;
}
async function myWallet(user: string) {
  const rows = await q(`select distinct pda from trades where wallet = $1 union select pda from markets where creator = $1`, [user]);
  return chain.wallet(user, rows.map((r: any) => r.pda));
}

/* settlement: at the close, read the CoinGecko price and resolve on chain. Halley is the market authority (the oracle). */
let settling = false;
async function settleDue() {
  if (settling || !pool || !CG_KEY) return; settling = true;
  try {
    const due = await q(`select * from markets where settled_at is null and end_at <= now() order by end_at limit 10`);
    for (const m of due) {
      try {
        if (m.program === "halley-guard") { await settleProgramMarket(m); continue; }
        let price: number, yes: boolean;
        const proof: any = {};
        if (m.kind === "funding") {
          const f = await fundingSettle(m);
          if (!f) { if (Date.now() - +new Date(m.end_at) < 6 * 3600e3) continue; throw new Error("funding_record_incomplete"); }
          price = f.sum; Object.assign(proof, { from: "Hyperliquid fundingHistory", points: f.points, at: f.last, first: f.first });
          yes = m.dir === "below" ? price <= Number(m.strike) : price >= Number(m.strike);
        } else if (m.kind === "touch") {
          price = await pathExtreme(m.mint, new Date(m.created_at), new Date(m.end_at), m.dir, proof);
          if (Number(m.spot) > 0 && (m.dir === "below" ? Number(m.spot) < price : Number(m.spot) > price)) { price = Number(m.spot); Object.assign(proof, { at: new Date(m.created_at).toISOString(), from: "opening price" }); }   // the period starts at the opening price
          yes = m.dir === "below" ? price <= m.strike : price >= m.strike;
        } else {
          cache.delete("tok:" + m.mint);
          price = (await assetInfo(m.mint)).price;
          yes = m.dir === "above" ? price > m.strike : price < m.strike;
        }
        const sig = await chain.resolveMarket(m.pda, yes ? "yes" : "no");
        await q(`update markets set settled_at = now(), settle_price = $2, outcome = $3, settle_tx = $4, settle_error = null, settle_proof = $5 where pda = $1`, [m.pda, price, yes ? "yes" : "no", sig, JSON.stringify(proof)]);
        alertSettled(m, yes, price).catch(e => console.error("alert settled", e?.message));
      } catch (e) {
        await q(`update markets set settle_error = $2 where pda = $1`, [m.pda, String((e as Error)?.message ?? e).slice(0, 200)]).catch(() => {});
      }
    }
  } finally { settling = false; }
}

/* underwriting: where the crowd prices a live market away from the engine now. Selling cover = buying NO. */
const FEE = 0.02;
async function fairNow(m: any): Promise<{ p: number | null; why?: string }> {
  const hours = (+new Date(m.end_at) - Date.now()) / 3600e3;
  if (hours < 0.1) return { p: null, why: "closing" };
  if (m.kind === "funding") {   // what is left to cross: the line minus the funding already paid, over the hours left
    const sg = m.dir === "below" ? -1 : 1, h = await hlHist(String(m.mint).slice(3));
    const paid = h.filter(x => x.t > +new Date(m.created_at)).reduce((a, x) => a + x.r * sg, 0), need = Number(m.strike) * sg - paid;
    if (need <= 0) return { p: 1, why: "touched" };
    return { p: fundingP(h.map(x => x.r * sg), Math.max(1, Math.round(hours)), need) };
  }
  const a = await assetInfo(m.mint);
  if (m.kind === "touch") {
    const hit = (x: number) => m.dir === "below" ? x <= m.strike : x >= m.strike;
    if (hit(a.price)) return { p: 1, why: "touched" };
    const ext = await cached("ext:" + m.pda, 300e3, () => pathExtreme(m.mint, new Date(m.created_at), new Date(), m.dir)).catch(() => null);
    if (ext != null && hit(ext)) return { p: 1, why: "touched" };          // settles YES on the path extreme: nothing left to sell
    try { return { p: (await touchOf(a, m.strike, hours)).p }; }
    catch (e) { if (e instanceof HttpError && e.status === 400) return { p: null, why: "far" }; throw e; }
  }
  const body: any = { asset: engineName(a), spot: a.price, strike: m.strike, hours };
  if (!a.engine) body.dailyCloses = (await assetCloses(a)).slice(-400);
  const r = await engine("/v1/odds", body);
  if (!r || !Number.isFinite(r.above)) throw unavailable();
  return { p: m.dir === "above" ? r.above : r.below };
}
/* keeper: every 5 minutes each live policy is priced again (the engine's odds now, recalibrated, plus the premium load).
   Where the pool sits more than 2 points or a fifth away, the treasury trades it back: at most 25 mUSDC a market and
   100 a run, never below a 400 mUSDC floor, never in a policy's last 15 minutes or after its level is touched.
   Every trade is logged at /api/keeper. Keeper trades are Halley's own and never count as volume. */
const KEEP = { everyMin: 5, perMarket: 25, perRun: 100, floor: 400, lastMin: 15 };
let keepBusy = false;
async function keeperRun() {
  if (!pool || keepBusy || process.env.KEEPER_OFF) return;
  keepBusy = true;
  try {
    const rows = await q(`select * from markets where kind = 'touch' and settled_at is null and touched_at is null and end_at > now() + interval '${KEEP.lastMin} minutes'`);
    if (!rows.length) return;
    const states = await chainState(rows.map((r: any) => r.pda));
    let spent = 0, bal = Number(await chain.treasuryUsdc().catch(() => 0)) || 0;
    for (const m of rows) {
      const st = states.get(m.pda); if (!st || st.resolved || st.price == null) continue;
      let f: { p: number | null };
      try { f = await fairNow(m); } catch { continue; }
      if (f.p == null || f.p >= 0.99) continue;
      const target = Math.min(0.99, f.p + Math.min(0.015, f.p * 0.25));
      if (Math.abs(st.price - target) <= Math.max(0.02, target * 0.2)) continue;
      const room = Math.min(KEEP.perMarket, KEEP.perRun - spent, bal - KEEP.floor);
      if (room < 1) break;
      let r: any;
      try { r = await chain.keeperNudge(m.pda, target, room); }
      catch (e) { r = { note: "error: " + String((e as Error)?.message ?? e).split("\n")[0].slice(0, 120), from: st.price }; }
      if (r.usdc) { spent += r.usdc; bal -= r.usdc; }
      if (r.note !== "small") await q(`insert into keeper (pda, fair, target, from_price, to_price, dir, usdc, tx, note) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [m.pda, f.p, target, r.from ?? st.price, r.to ?? null, r.dir ?? null, r.usdc ?? null, r.tx ?? null, r.note]);
    }
    if (spent) { cache.forEach((_, k) => { if (k.startsWith("cs:")) cache.delete(k); }); console.log("keeper", spent.toFixed(2), "mUSDC"); }
  } finally { keepBusy = false; }
}
setInterval(() => keeperRun().catch(e => console.error("keeper", e?.message)), KEEP.everyMin * 60e3);
async function underwrite() {
  const rows = (await listMarkets("live", null)).filter((m: any) => m.crowd != null).slice(0, 24);
  const out = [];
  for (const m of rows) {
    let f: { p: number | null; why?: string };
    try { f = await cached("fn:" + m.pda, 120e3, () => fairNow({ ...m, mint: m.mint, end_at: m.endAt, created_at: m.createdAt })); }
    catch { f = { p: null, why: "engine" }; }
    const c = Math.min(.99, Math.max(.01, m.crowd));
    const evNo = f.p != null ? (1 - f.p) / (1 - c) * (1 - FEE) - 1 : null;     // per mUSDC spent on NO, held to the close
    const evYes = f.p != null ? f.p / c * (1 - FEE) - 1 : null;
    const side = evNo == null ? null : evNo >= evYes! ? "no" : "yes";
    out.push({ pda: m.pda, question: m.question, symbol: m.symbol, kind: m.kind, endAt: m.endAt, crowd: m.crowd, fairAtOpen: m.fair,
      fairNow: f.p, why: f.why ?? null, pool: m.poolLiquidity, position: m.position,
      edge: f.p != null ? m.crowd - f.p : null, side, ev: side === "no" ? evNo : side === "yes" ? evYes : null });
  }
  out.sort((a, b) => (b.ev ?? -9) - (a.ev ?? -9));
  return { markets: out, fee: FEE, at: new Date().toISOString() };
}

/* court: luck or skill, on the bets placed through Halley. The verdict comes from the engine. */
async function court(wallet: string | null) {
  const rows = await q(`select t.wallet, t.action, t.amount, t.shares, t.at, m.pda, m.question, m.kind, m.dir, m.fair, m.outcome
    from trades t join markets m on m.pda = t.pda
    where m.outcome is not null and t.action in ('buyYes','buyNo') ${wallet ? "and t.wallet = $1" : ""} order by t.at desc limit 2000`, wallet ? [wallet] : []);
  const bets = rows.map((r: any) => {
    const yes = r.action === "buyYes";
    // price paid per share, fee included; old rows without shares fall back to Halley's price at open
    const price = r.shares && r.amount ? Math.min(.99, Math.max(.01, r.amount / r.shares)) : yes ? r.fair : 1 - r.fair;
    const won = (r.outcome === "yes") === yes;
    const upIfYes = r.kind === "touch" ? r.dir === "above" : r.dir === "above";
    return { event: r.pda, price: Number(price.toFixed(4)), won, move: (yes === upIfYes) ? "up" : "down",
      question: r.question, side: yes ? "YES" : "NO", amount: r.amount, payout: won && r.shares ? r.shares : 0, at: r.at };
  });
  let verdict: any = null;
  if (bets.length) {
    verdict = (await engine("/v1/court/bets", { bets: bets.map(({ event, price, won, move }) => ({ event, price, won, move })) })) ?? { verdict: "ENGINE_OFF" };
  }
  const staked = bets.reduce((a, b) => a + (b.amount || 0), 0), paid = bets.reduce((a, b) => a + b.payout, 0);
  return { wallet, n: bets.length, staked, paid, verdict, bets: bets.slice(0, 40) };
}

/* court on real trades: the wallet's Pacifica fills, paired into round trips, judged by the engine against the market */
async function closesByDay(sym: string): Promise<Record<string, number>> {
  return cached("cgday:" + sym, 6 * 3600e3, async () => {
    const { id } = await cgCoin(sym);
    const j = await cg(`/coins/${id}/market_chart?vs_currency=usd&days=365&interval=daily`);
    const out: Record<string, number> = {};
    for (const [t, v] of j.prices ?? []) if (Number(v) > 0) out[new Date(t).toISOString().slice(0, 10)] = Number(v);
    return out;
  });
}
function roundTrips(fills: any[]) {
  const open: Record<string, { side: string; qty: number; px: number; at: number }[]> = {}, out: any[] = [];
  for (const f of [...fills].sort((a, b) => a.created_at - b.created_at)) {
    const sym = String(f.symbol); if (sym.includes("-")) continue;               // perps only
    const [kind, side] = String(f.side).split("_"), qty = Number(f.amount), px = Number(f.price), at = Number(f.created_at);
    if (!(qty > 0 && px > 0) || !side) continue;
    const book = (open[sym] ??= []);
    if (kind === "open") { book.push({ side, qty, px, at }); continue; }
    let left = qty;
    while (left > 1e-12 && book.length) {
      const o = book[0], t = Math.min(left, o.qty);
      out.push({ asset: sym, side: o.side, qty: t, entry: o.px, exit: px, entryAt: o.at, exitAt: at, pnl: (o.side === "long" ? 1 : -1) * t * (px - o.px) });
      o.qty -= t; left -= t; if (o.qty <= 1e-12) book.shift();
    }
  }
  return out;
}
async function courtTrades(wallet: string) {
  const isHl = venues.EVM.test(wallet);
  const fills = isHl ? await hlFills(wallet) : await pac.tradeHistory(wallet);
  const trips = roundTrips(fills);
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  // the engine judges by day: a trade opened and closed on the same day has no daily move to compare with the market
  const judged = trips.filter(t => day(t.entryAt) < day(t.exitAt));
  const fees = fills.reduce((a: number, f: any) => a + (Number(f.fee) || 0), 0), pnl = trips.reduce((a, t) => a + t.pnl, 0);
  let verdict: any = null;
  if (judged.length) {
    const assets = [...new Set(judged.map(t => t.asset))].slice(0, 59);
    const closes: Record<string, Record<string, number>> = { market: await closesByDay("BTC") };
    for (const a of assets) closes[a] = await closesByDay(a).catch(() => ({}));
    const trades = judged.filter(t => closes[t.asset] && Object.keys(closes[t.asset]).length).slice(0, 2000)
      .map(t => ({ asset: t.asset, side: t.side, entryDay: day(t.entryAt), exitDay: day(t.exitAt), entry: t.entry, exit: t.exit }));
    verdict = trades.length ? (await engine("/v1/court/trades", { trades, closes })) ?? { verdict: "ENGINE_OFF" } : null;
  }
  return { wallet, venue: isHl ? "hyperliquid" : "pacifica", network: "testnet", fills: fills.length, trips: trips.length, judged: judged.length, pnl, fees, verdict,
    trades: trips.slice(-30).reverse().map(t => ({ ...t, entryAt: new Date(t.entryAt).toISOString(), exitAt: new Date(t.exitAt).toISOString() })),
    benchmark: "BTC, CoinGecko daily closes" };
}

/* track record: what we priced against what happened */
async function record() {
  const rows = await q(`select fair, outcome from markets where outcome is not null`);
  const bins = [0, .2, .4, .6, .8, 1.0001].slice(0, -1).map((lo, i, a) => ({ lo, hi: [.2, .4, .6, .8, 1][i], n: 0, yes: 0, fair: 0 }));
  let brier = 0;
  for (const r of rows) {
    const b = bins.find(x => r.fair >= x.lo && r.fair < x.hi) ?? bins[bins.length - 1];
    const y = r.outcome === "yes" ? 1 : 0; b.n++; b.yes += y; b.fair += r.fair; brier += (r.fair - y) ** 2;
  }
  const settled = await listMarkets("settled", null);
  return { n: rows.length, brier: rows.length ? brier / rows.length : null,
    bins: bins.map(b => ({ from: b.lo, to: b.hi, n: b.n, priced: b.n ? b.fair / b.n : null, happened: b.n ? b.yes / b.n : null })),
    settled: settled.slice(0, 30) };
}

/* Blinks (Solana Actions) */
const ACTION_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Action-Version, X-Blockchain-Ids",
  "access-control-expose-headers": "X-Action-Version, X-Blockchain-Ids",
  "x-action-version": "2.4", "x-blockchain-ids": DEVNET,
};
const origin = (req: IncomingMessage) => PUBLIC_BASE_URL || `https://${req.headers.host ?? "halley.live"}`;
async function actionGet(req: IncomingMessage, pda: string) {
  const m = await getMarket(pda), o = origin(req), base = `/api/actions/m/${pda}`;
  const closed = Boolean(m.settledAt || m.resolvedOnChain || m.touchedAt);
  const now = m.crowd != null ? ` Crowd now ${(m.crowd * 100).toFixed(1)}%.` : "";
  return {
    type: "action", icon: `${o}/api/og?pda=${pda}`, title: m.question,
    description: closed ? `Settled ${m.outcome?.toUpperCase() ?? ""}${m.kind === "touch" ? ", path extreme" : ""} at ${m.settlePrice != null ? fmtStrike(m.settlePrice) : "the close"} (CoinGecko). Halley priced YES at ${(m.fair * 100).toFixed(1)}%.`
      : m.kind === "touch"
        ? `Liquidation insurance. YES pays 1 mUSDC if the price touches the level at any moment before the close. Halley priced it at ${(m.fair * 100).toFixed(1)}%.${now} Settles on the CoinGecko low/high over the period. Solana devnet, test mUSDC.`
        : `Halley's fair price at open: ${(m.fair * 100).toFixed(1)}% YES, from onchain history on CoinGecko.${now} Settles on the CoinGecko price at the close. Solana devnet, test mUSDC.`,
    label: closed ? "Settled" : "Trade", disabled: closed,
    links: closed ? undefined : { actions: [
      { type: "transaction", label: "Buy YES · 10", href: `${base}?action=buyYes&amount=10` },
      { type: "transaction", label: "Buy NO · 10", href: `${base}?action=buyNo&amount=10` },
      { type: "transaction", label: "Buy YES", href: `${base}?action=buyYes&amount={amount}`, parameters: [{ type: "number", name: "amount", label: "mUSDC", required: true, min: 1, max: 500 }] },
    ] },
  };
}
async function actionPost(req: IncomingMessage, url: URL, pda: string) {
  const b = await body(req);
  if (typeof b.account !== "string" || !MINT.test(b.account)) throw new HttpError(400, "bad_account");
  const m = await getMarket(pda);
  if (m.settledAt || m.resolvedOnChain) throw new HttpError(409, "market_closed");
  if (m.touchedAt) throw new HttpError(409, "touched");
  if (closingSoon(m)) throw new HttpError(409, "closing");
  await coverCheck(m, b.account, url.searchParams.get("action") ?? "", Number(url.searchParams.get("amount")));
  const action = url.searchParams.get("action") ?? "", amount = Number(url.searchParams.get("amount"));
  if (!["buyYes", "buyNo"].includes(action)) throw new HttpError(400, "bad_action");
  const t = await chain.buildTrade(b.account, pda, action, amount);
  return { type: "transaction", transaction: t.tx, message: `${action === "buyYes" ? "YES" : "NO"} on: ${m.question}` };
}
function ogSvg(m: any) {
  const e = (s: string) => s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" } as any)[c]);
  const p = m.crowd ?? m.fair, w = Math.round(520 * p);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600"><rect width="600" height="600" fill="#09090A"/>
<path d="M60 70 L140 128 L130 138 Z" fill="#FF6A3D" opacity=".55"/><circle cx="142" cy="140" r="16" fill="#FF6A3D"/>
<text x="180" y="150" font-family="Helvetica,Arial,sans-serif" font-size="34" fill="#EDEDEF">Halley</text>
<text x="40" y="300" font-family="Helvetica,Arial,sans-serif" font-size="30" fill="#EDEDEF">${e(m.question.slice(0, 34))}</text>
<text x="40" y="340" font-family="Helvetica,Arial,sans-serif" font-size="30" fill="#EDEDEF">${e(m.question.slice(34))}</text>
<text x="40" y="440" font-family="Menlo,monospace" font-size="72" fill="#FF6A3D">${(p * 100).toFixed(1)}%</text>
<text x="40" y="478" font-family="Helvetica,Arial,sans-serif" font-size="22" fill="#A6A6AE">${m.settledAt ? "settled " + (m.outcome ?? "").toUpperCase() : m.crowd != null ? "YES now · fair at open " + (m.fair * 100).toFixed(1) + "%" : "fair YES"}</text>
<rect x="40" y="520" width="520" height="8" fill="#242428"/><rect x="40" y="520" width="${w}" height="8" fill="#FF6A3D"/>
<text x="40" y="570" font-family="Helvetica,Arial,sans-serif" font-size="18" fill="#85858E">Solana devnet · Data by CoinGecko · pm-AMM</text></svg>`;
}

/* ---------------- http ---------------- */
const SEC_HEADERS: Record<string, string> = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://cloudflareinsights.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};
/* the Telegram mini app: framed by Telegram Web, SDK from telegram.org */
const { ["x-frame-options"]: _xfo, ...SEC_NOFRAME } = SEC_HEADERS;
const TG_HEADERS = { ...SEC_NOFRAME, "content-security-policy": "default-src 'self'; script-src 'self' https://telegram.org https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://cloudflareinsights.com; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org; base-uri 'self'; form-action 'self'" };
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".json": "application/json", ".webmanifest": "application/manifest+json" };

/* per-IP limit: 120 api calls a minute */
const hits = new Map<string, { n: number; at: number }>();
function limited(ip: string) {
  const now = Date.now(), h = hits.get(ip);
  if (!h || now - h.at > 60e3) { hits.set(ip, { n: 1, at: now }); return false; }
  h.n++; if (hits.size > 50000) hits.clear();
  return h.n > 120;
}

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  res.writeHead(status, { ...SEC_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra });
  res.end(JSON.stringify(body));
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
  const ip = String(req.headers["cf-connecting-ip"] ?? req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0].trim();
  const gate = await apiGate(req, ip);
  if (gate && !gate.ok) return send(res, gate.status ?? 429, { error: gate.error, plan: gate.plan, docs: "https://halley.live/mcp/" }, gateHeaders(gate));
  if (!gate?.key && req.headers["x-halley-internal"] !== INTERNAL && limited(ip)) return send(res, 429, { error: "too_many_requests" });
  if (gate) res.setHeader("x-halley-plan", gate.plan);
  if (gate?.left != null) res.setHeader("x-ratelimit-remaining", String(gate.left));
  const q = url.searchParams;
  if (req.headers["x-lang"] || req.headers.cookie?.includes("hl_lang=")) { let tid: number | null = null; try { if (req.headers["x-tg-init"]) tid = Number(tgUser(req).id); } catch {} noteLang(req, sessionOf(req), tid); }
  switch (url.pathname) {
    case "/api/health": return send(res, 200, { ok: true, data: Boolean(CG_KEY), model: ENGINE.url && ENGINE.key ? "engine" : "open", engine: await engineStatus(), coins: await universe().then(u => u.size).catch(() => null), time: new Date().toISOString() });
    case "/api/auth/nonce": {
      const address = q.get("address") ?? ""; if (!MINT.test(address)) throw new HttpError(400, "bad_address");
      const host = String(req.headers.host ?? "halley.live"), nonce = randomBytes(12).toString("hex"), issuedAt = new Date().toISOString();
      const message = signInMessage(host, address, nonce, issuedAt);
      return send(res, 200, { message, ticket: token({ address, message, exp: Date.now() + 5 * 60e3 }) });
    }
    case "/api/auth/verify": {
      if (req.method !== "POST" || !sameOrigin(req)) throw new HttpError(403, "forbidden");
      const b = await body(req); const t = untoken(b.ticket);
      if (!t || typeof b.signature !== "string") throw new HttpError(401, "expired");
      const ok = verifyEd25519(t.address, Buffer.from(t.message), Buffer.from(b.signature, "base64"));
      if (!ok) throw new HttpError(401, "bad_signature");
      // how the wallet first signed in: a browser, or a script (our end-to-end tests run from node); scripts count as ours
      const ua = String(req.headers["user-agent"] ?? ""), client = /Mozilla\//.test(ua) ? "browser" : "script";
      await dbq(`insert into accounts (address, client) values ($1,$2) on conflict (address) do update set client = coalesce(accounts.client, excluded.client)`, [t.address, client]).catch(() => {});
      const sess = token({ address: t.address, exp: Date.now() + 7 * 864e5 });
      return send(res, 200, { address: t.address }, { "set-cookie": COOKIE(sess, 7 * 86400) });
    }
    case "/api/auth/logout": {
      if (req.method !== "POST" || !sameOrigin(req)) throw new HttpError(403, "forbidden");
      return send(res, 200, { ok: true }, { "set-cookie": COOKIE("", 0) });
    }
    case "/api/me": { const s = untoken(cookies(req).hl_s); return send(res, 200, { address: s?.address ?? null }); }
    case "/api/search": {
      const s = (q.get("q") ?? "").trim().slice(0, 64);
      if (s.length < 2) return send(res, 200, []);
      if (MINT.test(s)) { const t = await tokenInfo(s); return send(res, 200, [{ mint: t.mint, symbol: t.symbol, name: t.name, price: t.price, liquidityUsd: t.liquidityUsd }]); }
      return send(res, 200, await search(s), { "cache-control": "public, max-age=60" });
    }
    case "/api/token": return send(res, 200, await tokenInfo(q.get("mint") ?? ""), { "cache-control": "public, max-age=60" });
    case "/api/odds": return send(res, 200, await odds(q.get("mint") ?? "", Number(q.get("strike")), Number(q.get("days"))));
    case "/api/radar": return send(res, 200, RADAR, { "cache-control": RADAR.rows.length ? "public, max-age=60" : "no-store" });
    case "/api/board": return send(res, 200, await board(), { "cache-control": "public, max-age=60" });
    case "/api/markets": {
      if (req.method === "POST") { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await openMarket(me, await body(req))); }
      const mine = q.get("mine") ? sessionOf(req) : null;
      return send(res, 200, await listMarkets(q.get("status") ?? "live", mine));
    }
    case "/api/icon": {
      const ic = await coinIcon(q.get("s") ?? "", q.get("m") ?? "");
      if (!ic) { res.writeHead(404, { ...SEC_HEADERS, "cache-control": "public, max-age=3600" }); return res.end(); }
      res.writeHead(200, { ...SEC_HEADERS, "content-type": ic.type, "cache-control": "public, max-age=604800, immutable" });
      return res.end(ic.body);
    }
    case "/api/bot": return send(res, 200, { telegram: BOT_USERNAME || null });
    case "/api/revenue": return send(res, 200, await cached("rev", 60e3, revenue), { "cache-control": "public, max-age=60" });
    case "/api/tg/me": case "/api/tg/profile": case "/api/tg/settings": case "/api/tg/watch": case "/api/tg/unwatch": case "/api/tg/test": return send(res, 200, await tgApi(req, url.pathname));
    case "/api/underwrite": return send(res, 200, await cached("uw", 60e3, underwrite));
    case "/api/positions/examples": {
      // only wallets that hold an open position right now
      // served from a copy refreshed in the background: finding live wallets reads mainnet and takes up to a minute
      if (EXAMPLES) return send(res, 200, EXAMPLES);
      return send(res, 200, await cached("pos:examples", 600e3, examplesScan));
    }
    case "/api/positions": {
      const addr = (q.get("address") ?? "").trim();
      if (!venues.EVM.test(addr) && !venues.SOL.test(addr)) throw new HttpError(400, "bad_address");
      return send(res, 200, await cached("pos:" + (venues.EVM.test(addr) ? addr.toLowerCase() : addr), 30e3, () => positionsReport(addr)));
    }
    case "/api/guard": return send(res, 200, await cached("guard", 20e3, async () => {
      const st: any = await guard.status().catch((e: any) => ({ error: String(e?.message ?? e).slice(0, 120) }));
      if (st.deployed) {
        st.config = await guard.config().catch(() => null);
        st.reserveUsdc = await guard.reserve();
        st.authority = guard.authority();
        // long-tail feeds are shown once Halley keeps them fresh (a stale devnet price would only confuse)
        st.feeds = Object.fromEntries((await Promise.all(Object.keys(guard.FEEDS).map(async (s: string) => [s, await guard.readPrice(s).catch(() => null)])))
          .filter(([s, p]: any) => !guard.pulled(s) || (p && Date.now() / 1000 - p.publishTime < 86400)));
      }
      return st;
    }));
    case "/api/cohorts.csv": {
      /* trades by who made them: the team's own wallets (internal-wallets.json, treasury, script sign-ins), wallets that
         hand Halley an agent or a renewal budget (automation), and everyone else (outside). Public, no wallet addresses. */
      const ours = await internalWallets();
      const rows = await dbq(`with c as (
          select t.*, case when t.wallet = any($1) then 'team'
            when exists (select 1 from agents a where a.wallet = t.wallet and a.revoked_at is null) or exists (select 1 from cover_renewals r where r.owner = t.wallet) then 'automation'
            else 'outside' end cohort, m.kind from trades t left join markets m on m.pda = t.pda)
        select cohort, count(distinct wallet)::int wallets, count(*) filter (where action <> 'claim')::int trades,
          coalesce(sum(amount) filter (where action in ('buyYes','buyNo')),0)::float bought_musdc,
          count(*) filter (where action = 'buyYes' and kind in ('touch','funding'))::int cover_bought,
          count(*) filter (where action = 'claim')::int claims, min(at) first_trade, max(at) last_trade
        from c group by cohort order by cohort`, [ours]);
      const cols = ["cohort", "wallets", "trades", "bought_musdc", "cover_bought", "claims", "first_trade", "last_trade"];
      const csv = [cols.join(","), ...rows.map((r: any) => cols.map(k => r[k] instanceof Date ? r[k].toISOString() : r[k] ?? "").join(","))].join("\n") + "\n";
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
      return res.end(csv);
    }
    case "/api/watch": return send(res, 200, await cached("watch", 300e3, () => watchSummary(dbq)), { "cache-control": "public, max-age=300" });
    case "/api/watch/ledger": return send(res, 200, await cached("watch-ledger", 300e3, () => watchLedger(dbq)), { "cache-control": "public, max-age=300" });
    case "/api/direction": {
      // the closed engine's view on direction: numbers only (side, probability, record against the coin's base rate)
      if (!TRADERS) throw new HttpError(404, "off");
      const asset = (q.get("asset") ?? "").toUpperCase();
      if (asset && !/^[A-Z0-9]{1,20}$/.test(asset)) throw new HttpError(400, "bad_asset");
      const j = await cached("dirapi:" + asset, 60e3, async () => {
        const r = await fetch(ENGINE.url!.replace(/\/+$/, "") + "/v1/traders" + (asset ? "?asset=" + asset : ""), { headers: { "x-engine-key": ENGINE.key! }, signal: AbortSignal.timeout(8000) });
        return { status: r.status, body: await r.json().catch(() => null) };
      });
      if (j.status !== 200) return send(res, j.status === 404 ? 404 : 503, { error: j.body?.error ?? j.body?.detail?.error ?? "engine_unavailable" });
      return send(res, 200, { ...j.body, label: "closed engine view on direction" }, { "cache-control": "public, max-age=60" });
    }
    case "/api/checks.csv": {
      // every scored forecast, raw odds as logged: recompute any accuracy number on the site yourself
      const run = ["back", "fwd", "pos"].includes(q.get("run") ?? "") ? q.get("run")! : "fwd";
      const model = ["engine", "open"].includes(q.get("model") ?? "") ? q.get("model")! : "engine";
      const csv = await cached(`checkscsv:${run}:${model}`, 10 * 60e3, async () => {
        const rows = await dbq(`select id, asset, made_at, spot, level, dist, hours, p, due_at, touched, extreme, p_dir from checks where run = $1 and model = $2 and touched is not null order by made_at, id limit 200000`, [run, model]);
        return "id,asset,made_at,spot,level,dist,hours,p,due_at,touched,extreme,touchDirection\n" + rows.map((r: any) =>
          [r.id, r.asset, new Date(r.made_at).toISOString(), r.spot, r.level, Number(r.dist).toFixed(5), r.hours, Number(r.p).toFixed(5), new Date(r.due_at).toISOString(), r.touched ? 1 : 0, r.extreme ?? "", r.p_dir == null ? "" : Number(r.p_dir).toFixed(5)].join(",")).join("\n") + "\n";
      });
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "cache-control": "public, max-age=600", "access-control-allow-origin": "*" });
      return res.end(csv);
    }
    case "/api/phoenix/liquidations": {
      const sym = (q.get("coin") ?? "SOL").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) || "SOL";
      return send(res, 200, await cached("phxliq:" + sym, 60e3, async () => {
        const list = await venues.phoenixLiquidations(sym, 3);
        return { venue: "phoenix", network: "mainnet", coin: sym, count: list.length, liquidations: list.slice(0, 50), at: new Date().toISOString() };
      }));
    }
    case "/api/phoenix/digest": return send(res, 200, await cached("phxdig", 300e3, () => phoenixDigest()));
    case "/api/phoenix/autopsy": {
      const sym = (q.get("coin") ?? "SOL").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) || "SOL";
      return send(res, 200, await cached("phxaut:" + sym, 600e3, () => phoenixAutopsy(sym)));
    }
    case "/api/check": return send(res, 200, await checkTrade(Object.fromEntries(q)));
    case "/api/fcover/quote": { const b = Object.fromEntries(q.entries()); return send(res, 200, await cached(`fcq:${b.coin}:${b.side}:${b.days}`, 600e3, () => fundingQuote(b))); }
    case "/api/fcover": { if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await openFundingCover(me, await body(req))); }
    case "/api/insure": { if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await openInsurance(me, await body(req))); }
    case "/api/assets": return send(res, 200, { engine: [...(await universe())].sort() }, { "cache-control": "public, max-age=3600" });
    case "/api/market": {
      const m: any = await getMarket(q.get("pda") ?? "");
      const exit = m.crowd != null && !m.touchedAt ? await cached("exit:" + m.pda, 60e3, () => chain.exitClock(m.pda, 10)).catch(() => null) : null;
      const onchain = m.program ? await cached("gt:" + m.pda, 15e3, async () => {
        const t: any = await guard.touch(m.pda).catch(() => null);
        return t ? { touched: t.touched, touchPrice: t.touchAt, touchPublishTs: t.touchPublishTs || null, touchedBy: t.touched ? t.touchedBy : null,
          outcome: t.outcome, line: t.line, open: t.open, paidAtTouch: t.paidAtTouch, reserve: await guard.reserve() } : null;
      }).catch(() => null) : null;
      const me = sessionOf(req);
      const keep = me ? (await dbq(`select id, amount, times_left, renewals, active, note from cover_renewals where owner = $1 and pda = $2 order by id desc limit 1`, [me, m.pda]))[0] ?? null : null;
      return send(res, 200, { ...m, exit, onchain, keep });
    }
    case "/api/cover/keep/stop": {
      const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed");
      const b = await body(req);
      await dbq(`update cover_renewals set active = false, note = 'stopped', updated_at = now() where owner = $1 and id = $2`, [me, Number(b.id)]);
      return send(res, 200, { ok: true });
    }
    case "/api/pacifica": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await pacState(me), { "cache-control": "no-store" }); }
    case "/api/pacifica/fund": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); return send(res, 200, await pacFund(me)); }
    case "/api/pacifica/prepare": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); return send(res, 200, await pacPrepare(me, await body(req))); }
    case "/api/pacifica/levels": return send(res, 200, await pacLevels(Object.fromEntries(q.entries())));
    case "/api/court/trades": { const me = sessionOf(req); const w = String(q.get("wallet") ?? me ?? "");
      if (!venues.SOL.test(w) && !venues.EVM.test(w)) throw new HttpError(400, "bad_address");
      return send(res, 200, await cached("ctr:" + w, 60e3, () => courtTrades(w))); }
    case "/api/carry/quote": { const me = sessionOf(req); const b = Object.fromEntries(q.entries());
      return send(res, 200, await cached(`cq:${b.symbol}:${b.usd}:${b.days}:${b.hedge}:${me ?? ""}`, 60e3, () => carryQuote(me, b)), { "cache-control": "no-store" }); }
    case "/api/carry": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await carryList(me), { "cache-control": "no-store" }); }
    case "/api/carry/prepare": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); return send(res, 200, await carryPrepare(me, await body(req))); }
    case "/api/carry/close": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); return send(res, 200, await carryClosePrepare(me, await body(req))); }
    case "/api/agent/prepare": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); return send(res, 200, await agentPrepare(me, await body(req))); }
    case "/api/agent/guard": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed");
      const b = await body(req); await setGuard(me, b.on === true); return send(res, 200, await carryList(me)); }
    case "/api/hl": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await hlState(me), { "cache-control": "no-store" }); }
    case "/api/hl/key/prepare": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); return send(res, 200, await hlApprovePrepare(me, await body(req))); }
    case "/api/hl/key/submit": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); return send(res, 200, await hlApproveSubmit(me, await body(req))); }
    case "/api/hl/prepare": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); return send(res, 200, await hlPrepare(me, await body(req))); }
    case "/api/hl/submit": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); return send(res, 200, await hlSubmit(me, await body(req))); }
    case "/api/hl/guard": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed");
      const b = await body(req); await hlSetGuard(me, b.on === true); return send(res, 200, { ok: true }); }
    case "/api/pacifica/submit": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); return send(res, 200, await pacSubmit(me, await body(req))); }
    case "/api/trade": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await prepareTrade(me, await body(req))); }
    case "/api/submit": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await submitTrade(me, await body(req))); }
    case "/api/wallet": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await myWallet(me)); }
    case "/api/faucet": {
      const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in");
      const r = await chain.faucet(me, "player");
      if (r.ok) return send(res, 200, { ok: true, usdc: r.amount, sol: r.sol ?? 0 });
      // the public faucet is busy: Halley sends a little from its own stock, once a day per wallet
      const g = await grantTestFunds(me);
      if (g) return send(res, 200, { ok: true, usdc: g.amount, sol: 0, source: "halley" });
      return send(res, r.status === 429 ? 429 : 502, { error: r.status === 429 ? "faucet_wait" : "faucet_error", detail: r.error });
    }
    case "/api/maker": return send(res, 200, await cached("maker", 30e3, () => chain.builderStatus()));
    case "/api/court": {
      const w = url.searchParams.get("wallet");
      if (w && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(w)) throw new HttpError(400, "bad_wallet");
      return send(res, 200, await cached("court:" + (w || "all"), 30e3, () => court(w || null)));
    }
    case "/api/lp": { const w = String(q.get("wallet") ?? sessionOf(req) ?? ""); return send(res, 200, await LP().lpList(w), { "cache-control": "no-store" }); }
    case "/api/lp/prepare": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); return send(res, 200, await LP().lpPrepare(me, await body(req))); }
    case "/api/lp/submit": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); return send(res, 200, await LP().lpSubmit(me, await body(req))); }
    case "/api/ladder": return send(res, 200, await ladder.api(), { "cache-control": "public, max-age=30" });
    case "/api/record": return send(res, 200, await cached("record", 60e3, record), { "cache-control": "public, max-age=60" });
    case "/api/quality": {
      const r: any = await cached("quality", 5 * 60e3, quality);
      return send(res, 200, { ...r, back: { ...r.back, progress: { ...BACK, running: backRunning } } }, { "cache-control": "public, max-age=60" });
    }
    case "/api/og": {
      const m = await getMarket(q.get("pda") ?? "");
      res.writeHead(200, { ...SEC_HEADERS, "content-type": "image/svg+xml", "cache-control": "public, max-age=60", "access-control-allow-origin": "*" });
      return res.end(ogSvg(m));
    }
    default: {
      if (url.pathname === "/api/keeper") return send(res, 200, await cached("keeper", 30e3, async () => ({ rules: KEEP,
        log: await dbq(`select k.at, k.pda, m.question, k.fair, k.target, k.from_price, k.to_price, k.dir, k.usdc, k.tx, k.note from keeper k left join markets m on m.pda = k.pda order by k.id desc limit 60`) })));
      if (url.pathname === "/api/commits" || url.pathname.startsWith("/api/commits/")) return send(res, 200, await commitsApi(url.pathname), { "cache-control": "no-store" });
      if (url.pathname === "/api/account" || url.pathname.startsWith("/api/account/")) return send(res, 200, await accountApi(req, url.pathname, url), { "cache-control": "no-store" });
      const am = url.pathname.match(/^\/api\/actions\/m\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
      if (am) {
        if (req.method === "OPTIONS") { res.writeHead(204, ACTION_HEADERS); return res.end(); }
        try {
          const out = req.method === "POST" ? await actionPost(req, url, am[1]) : await actionGet(req, am[1]);
          return send(res, 200, out, ACTION_HEADERS);
        } catch (e) { const st = e instanceof HttpError ? e.status : 500; return send(res, st, { message: (e as Error).message }, ACTION_HEADERS); }
      }
      return send(res, 404, { error: "not_found" });
    }
  }
}

/* ---------------- languages ----------------
   The site is written in English; other languages are dictionaries in i18n/<lang>/*.json (whole sentences, written for
   that language, not word for word), applied in the browser by public/i18n.js. The language comes from ?lang=, then the
   hl_lang cookie, then /uk links, then the browser's Accept-Language. */
const LANGS = ["en", "uk"] as const;
type Lang = typeof LANGS[number];
const I18N: Record<string, Record<string, string>> = {};
async function loadI18n() {
  const { readdir } = await import("node:fs/promises");
  for (const l of LANGS) {
    if (l === "en") continue;
    const dir = join(import.meta.dirname, "i18n", l), out: Record<string, string> = {};
    try { for (const f of (await readdir(dir)).filter(f => f.endsWith(".json")).sort()) Object.assign(out, JSON.parse(await readFile(join(dir, f), "utf8"))); }
    catch (e: any) { console.error("i18n", l, e?.message); }
    I18N[l] = out;
  }
}
await loadI18n();
function langOf(req: IncomingMessage, url: URL): Lang {
  const q = url.searchParams.get("lang");
  if (q && (LANGS as readonly string[]).includes(q)) return q as Lang;
  const c = cookies(req).hl_lang;
  if (c && (LANGS as readonly string[]).includes(c)) return c as Lang;
  return /^uk\b/i.test(String(req.headers["accept-language"] ?? "")) ? "uk" : "en";
}
/** A sentence in the reader's language (server-side texts: page title, description, Telegram). */
/** Server texts in the reader's language (page title, Telegram alerts and buttons), line by line, from the same
    dictionary as the pages: exact sentences, then patterns with {0} runs (translated in turn) and {0:один|кілька|багато}. */
type I18nPat = { re: RegExp; order: number[]; to: string; lit: number };
const I18P: Record<string, I18nPat[]> = {};
for (const [l, d] of Object.entries(I18N)) {
  // a key with <b> also serves the same sentence without it (the account feed keeps alerts as plain text)
  for (const [k, v] of Object.entries(d)) if (/<\/?b>/.test(k)) { const pk = k.replace(/<\/?b>/g, ""); if (!(pk in d)) d[pk] = v.replace(/<\/?b>/g, ""); }
  const pats: I18nPat[] = [];
  for (const [k, v] of Object.entries(d)) {
    if (!/\{\d+\}/.test(k)) continue;
    const order: number[] = [];
    const src = "^" + k.split(/(\{\d+\})/).map(part => { const m = /^\{(\d+)\}$/.exec(part); if (m) { order.push(+m[1]); return "(.+?)"; } return part.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&"); }).join("") + "$";
    pats.push({ re: new RegExp(src), order, to: v, lit: k.replace(/\{\d+\}/g, "").length });
  }
  I18P[l] = pats.sort((a, b) => b.lit - a.lit);
}
const MON3 = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
function plural(v: string, f: string[]) {
  const n = Math.abs(parseFloat(String(v).replace(/[^\d.-]/g, "")));
  if (!Number.isFinite(n) || f.length < 3) return f[f.length - 1] ?? "";
  if (n % 1) return f[1];
  const a = n % 10, b = n % 100;
  return a === 1 && b !== 11 ? f[0] : a >= 2 && a <= 4 && (b < 12 || b > 14) ? f[1] : f[2];
}
function trLine(lang: string, s: string, depth = 0): string | null {
  const d = I18N[lang]; if (!d || !/[A-Za-z]/.test(s)) return null;
  const n = s.trim(); if (!n) return null;
  if (d[n] != null) return d[n];
  const mon = (d.__months ?? "").split("|");
  if (mon.length === 12 && /^\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)( \d{4})?(,? \d{2}:\d{2})?$/.test(n)) return n.replace(/ ([A-Z][a-z]{2})\b/, (_x, M) => " " + mon[MON3.indexOf(M)]);
  for (const p of I18P[lang] ?? []) {
    const m = p.re.exec(n); if (!m) continue;
    const vals: Record<number, string> = {};
    p.order.forEach((idx, j) => { const v = m[j + 1], t = depth < 3 ? trLine(lang, v, depth + 1) : null; vals[idx] = t ?? v; });
    return p.to.replace(/\{(\d+):([^}]*)\}/g, (_x, i, f) => plural(m[p.order.indexOf(+i) + 1], f.split("|"))).replace(/\{(\d+)\}/g, (_x, i) => vals[+i] ?? "");
  }
  return null;
}
const tl = (lang: string | null | undefined, en: string) => !lang || lang === "en" || !I18N[lang] ? en : en.split("\n").map(line => trLine(lang, line) ?? line).join("\n");
const langCode = (code?: string | null) => /^uk/i.test(String(code ?? "")) ? "uk" : "en";
/** The language each reader chose on the site or in the mini app (the hl_lang cookie), kept for their alerts. */
const langNoted = new Map<string, string>();
/** The language the page on screen is in: the mini app says it in a header (Telegram may keep no cookies), the site in its cookie. */
function reqLang(req: IncomingMessage): string | null {
  const h = String(req.headers["x-lang"] ?? ""), c = cookies(req).hl_lang ?? "";
  return (LANGS as readonly string[]).includes(h) ? h : (LANGS as readonly string[]).includes(c) ? c : null;
}
function noteLang(req: IncomingMessage, owner?: string | null, tgId?: number | null) {
  const c = reqLang(req);
  if (!pool || !c) return;
  if (owner && langNoted.get(owner) !== c) { langNoted.set(owner, c); q(`update accounts set lang = $2 where address = $1`, [owner, c]).catch(() => {}); }
  if (tgId && langNoted.get("tg:" + tgId) !== c) { langNoted.set("tg:" + tgId, c); q(`update tg_users set lang = $2 where user_id = $1`, [tgId, c]).catch(() => {}); }
}

/* one-click links: /c/sol-10x-long (optional -3d, default 7 days) opens the check filled in, and the link preview
   already carries the answer, so a trader can paste it in a chat and the odds show before anyone clicks */
const CLINK = /^\/c\/([a-z0-9]{1,12})-(\d{1,3}(?:\.5)?)x-(long|short)(?:-(\d{1,2})d)?\/?$/i;
async function clinkMeta(path: string, site: string) {
  const m = CLINK.exec(path); if (!m) return null;
  const sym = m[1].toUpperCase(), lev = Number(m[2]), side = m[3].toLowerCase(), days = m[4] ? Number(m[4]) : 7;
  if (!(lev >= 1 && lev <= 100) || days > 30) return null;
  const r: any = await cached(`clink:${sym}:${lev}:${side}:${days}`, 300e3, () => checkTrade({ asset: "c:" + sym, side, leverage: lev, days })).catch(() => null);
  const t = Array.isArray(r?.liquidation?.touch) ? r.liquidation.touch.at(-1) : r?.liquidation?.touch;
  const pc = (x: number) => x < 0.001 ? "under 0.1%" : (x * 100).toFixed(x < 0.1 ? 1 : 0) + "%";
  const title = r ? `${sym} ${lev}× ${side}: ${pc(Number(t))} chance of liquidation in ${days} day${days > 1 ? "s" : ""}` : `${sym} ${lev}× ${side}: liquidation odds`;
  const desc = r ? `Liquidation at ${fmtStrike(r.liquidation.price)}, ${((r.liquidation.movePct ?? r.liquidation.distance) * 100).toFixed(1)}% away. The safest leverage for this hold is ${r.liquidation.maxLeverage ?? "—"}×. Check it, then insure it on Solana.` : "Check the chance a perp position gets liquidated, then insure it on Solana.";
  const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return { title: title + " · Halley", head: `<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:url" content="${esc(site + path)}"><meta property="og:site_name" content="Halley"><meta name="twitter:card" content="summary"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}">`, desc: esc(desc) };
}
/* what killed the trade: /k/<tx> is one Phoenix liquidation as a link. The preview tells the story (size, price,
   what Halley said before and how long before); the page is /judge, opened at the autopsy row. */
const KLINK = /^\/k\/([1-9A-HJ-NP-Za-km-z]{60,90})\/?$/;
async function killMeta(path: string, site: string) {
  const m = KLINK.exec(path); if (!m) return null;
  let e: any = null;
  for (const c of PHX_COINS) {
    const a: any = await cached("phxaut:" + c, 600e3, () => phoenixAutopsy(c)).catch(() => null);
    e = a?.events?.find((x: any) => x.tx === m[1]); if (e) break;
  }
  if (!e) return null;
  const usd = (v: number) => v >= 1e3 ? "$" + (v / 1e3).toFixed(1) + "K" : "$" + v.toFixed(0);
  const h = e.halley;
  const title = `${e.coin} ${e.side} liquidated on Phoenix: ${usd(e.notional)} at ${fmtStrike(e.price)}`;
  const move = h ? `${e.coin} went from ${fmtStrike(h.spot)} to ${fmtStrike(e.price)}` : `${e.coin} hit ${fmtStrike(e.price)}`;
  const desc = h ? `What killed it: ${move}. ${h.beforeH < 1 ? Math.round(h.beforeH * 60) + " min" : h.beforeH.toFixed(1) + " h"} before, Halley put a move to ${fmtStrike(h.level)} at ${(h.p * 100).toFixed(0)}% (its nearest published level), sealed on Solana. Check your own position before it happens.`
    : `What killed it: ${move}. Check the odds for your own position before it happens.`;
  const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return { title: title + " · Halley", head: `<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:url" content="${esc(site + path)}"><meta property="og:site_name" content="Halley"><meta name="twitter:card" content="summary"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}">`, desc: esc(desc) };
}
async function serveStatic(res: ServerResponse, path: string, lang: Lang = "en", setLang = false) {
  const km = KLINK.test(path) ? await killMeta(path, SITE()) : null;
  const cm = km ?? (CLINK.test(path) ? await clinkMeta(path, SITE()) : null);
  if (km) path = "/judge/index.html"; else if (cm) path = "/index.html";
  let p = normalize(decodeURIComponent(path)).replace(/^(\.\.[/\\])+/, "");
  if (p === "/" || p === "") p = "/index.html";
  let file = join(PUBLIC, p);
  if (!file.startsWith(PUBLIC)) return send(res, 400, { error: "bad_path" });
  try { if ((await stat(file)).isDirectory()) file = join(file, "index.html"); }
  catch { file = join(PUBLIC, "index.html"); if (p !== "/app") p = "/index.html"; } // single page: unknown paths get the app
  try {
    let body: Buffer | string = await readFile(file);
    const ext = extname(file);
    if (ext === ".html") {
      body = body.toString().replaceAll("__V__", BUILD);
      if (cm && !/<meta name="description"/.test(body)) body = body.replace("</head>", `<meta name="description" content="">\n</head>`);
      if (cm) body = body.replace(/<title>[^<]*<\/title>/, `<title>${cm.title.replace(/</g, "&lt;")}</title>`).replace(/(<meta name="description" content=")[^"]*"/, `$1${cm.desc}"`).replace("</head>", cm.head + "</head>");
      // every public page: a canonical address and a preview card built from its own title and description
      if (!cm && !/rel="canonical"/.test(body)) {
        const t = /<title>([^<]*)<\/title>/.exec(body)?.[1] ?? "Halley", d = /<meta name="description" content="([^"]*)"/.exec(body)?.[1] ?? "";
        const u = SITE() + (p === "/index.html" ? "/" : p.replace(/index\.html$/, ""));
        body = body.replace("</head>", `<link rel="canonical" href="${u}">` + (/property="og:title"/.test(body) ? "" :
          `<meta property="og:title" content="${t}"><meta property="og:description" content="${d}"><meta property="og:url" content="${u}"><meta property="og:site_name" content="Halley"><meta property="og:type" content="website"><meta name="twitter:card" content="summary"><meta name="twitter:title" content="${t}"><meta name="twitter:description" content="${d}">`) + "</head>");
      }
      if (lang !== "en") {
        // the page is translated before it is shown: hidden until public/i18n.js has run over it
        body = body.replace(/<html lang="en"/i, `<html lang="${lang}" class="i18n-wait"`)
          .replace(/<title>([^<]*)<\/title>/, (_m, t) => `<title>${tl(lang, t)}</title>`)
          .replace(/(<meta name="description" content=")([^"]*)"/, (_m, a, d) => `${a}${tl(lang, d).replace(/"/g, "&quot;")}"`)
          .replace("</head>", `<style>.i18n-wait body{visibility:hidden}</style><script src="/i18n/${lang}.js?v=${BUILD}" defer></script><script src="/i18n.js?v=${BUILD}" defer></script></head>`);
      }
    }
    const headers: Record<string, string> = { ...(p.startsWith("/tg/") || p === "/tg" ? TG_HEADERS : SEC_HEADERS), "content-type": TYPES[ext] ?? "application/octet-stream",
      "cache-control": ext === ".html" ? "no-cache" : "public, max-age=3600" };
    if (ext === ".html") headers["vary"] = "Cookie, Accept-Language";
    if (setLang) headers["set-cookie"] = `hl_lang=${lang}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`;
    res.writeHead(200, headers);
    res.end(body);
  } catch { send(res, 404, { error: "not_found" }); }
}

/* ---------------- MCP and API keys: paid access for agents and code ----------------
   A key goes to a wallet that signed in and paid a plan (Pro includes Basic). The key sets how much and how often.
   Without a key the open MCP package gets a small trial. The site itself keeps using the API as before. */
const MCP_PLANS: Record<string, { name: string; price: number; days: number; day: number; min: number; keys: number; hooks: number }> = {
  trial: { name: "Without a key", price: 0, days: 0, day: 20, min: 5, keys: 0, hooks: 0 },
  basic: { name: "Basic", price: Number(process.env.MCP_BASIC_PRICE ?? 9), days: 30, day: 2000, min: 30, keys: 1, hooks: 1 },
  builder: { name: "Builder", price: Number(process.env.MCP_BUILDER_PRICE ?? 29), days: 30, day: 20000, min: 120, keys: 5, hooks: 10 },
};
const MCP_TRIAL_TOOLS = ["liquidation_odds", "program_markets", "forecast_record"];
const MCP_TOPUP = { calls: 10000, price: 5 };
const INTERNAL = randomBytes(16).toString("hex");
const keyHash = (k: string) => createHash("sha256").update(k).digest("hex");
async function mcpPlanOf(wallet: string): Promise<{ id: string; until: string | null; extra: number }> {
  const [a] = await q(`select mcp_plan, mcp_until, plan_until, mcp_extra from accounts where address = $1`, [wallet]).catch(() => []);
  const extra = Number(a?.mcp_extra ?? 0);
  if (a?.mcp_until && +new Date(a.mcp_until) > Date.now() && MCP_PLANS[a.mcp_plan]) return { id: a.mcp_plan, until: a.mcp_until, extra };
  if (planOf(a) === "pro") return { id: "basic", until: a.plan_until, extra };
  return { id: "none", until: null, extra };
}
const keyCache = new Map<string, { at: number; v: { id: number; wallet: string; plan: string; extra: number } | null }>();
async function keyInfo(key: string) {
  const h = keyHash(key), hit = keyCache.get(h);
  if (hit && Date.now() - hit.at < 60e3) return hit.v;
  const [k] = await q(`select id, wallet from api_keys where hash = $1 and revoked_at is null`, [h]).catch(() => []);
  const v = k ? { id: Number(k.id), wallet: k.wallet, ...(await mcpPlanOf(k.wallet).then(p => ({ plan: p.id, extra: p.extra }))) } : null;
  keyCache.set(h, { at: Date.now(), v });
  if (keyCache.size > 5000) keyCache.clear();
  return v;
}
/* counters: per minute in memory; per day in memory, loaded from and written back to api_usage for keys */
const meters = new Map<string, { minAt: number; min: number; day: string; n: number; keyId?: number; dirty?: boolean }>();
async function meter(bucket: string, plan: { day: number; min: number }, keyId?: number, extra = 0) {
  const now = Date.now(), day = new Date().toISOString().slice(0, 10);
  let m = meters.get(bucket);
  if (!m || m.day !== day) {
    let n = 0;
    if (keyId) { const [u] = await q(`select n from api_usage where key_id = $1 and day = $2`, [keyId, day]).catch(() => []); n = Number(u?.n ?? 0); }
    m = { minAt: now, min: 0, day, n, keyId }; meters.set(bucket, m);
  }
  if (now - m.minAt > 60e3) { m.minAt = now; m.min = 0; }
  if (m.min >= plan.min) return { ok: false, status: 429, error: "rate_limited", retry: Math.ceil((60e3 - (now - m.minAt)) / 1000) };
  if (m.n >= plan.day + extra) return { ok: false, status: 429, error: "daily_limit", retry: Math.ceil((Date.parse(day + "T00:00:00Z") + 864e5 - now) / 1000) };
  m.min++; m.n++; m.dirty = Boolean(keyId);
  return { ok: true, left: plan.day + extra - m.n };
}
setInterval(async () => {
  for (const m of meters.values()) if (m.dirty && m.keyId) {
    m.dirty = false;
    await q(`insert into api_usage (key_id, day, n) values ($1,$2,$3) on conflict (key_id, day) do update set n = greatest(api_usage.n, excluded.n)`, [m.keyId, m.day, m.n]).catch(() => {});
  }
  if (meters.size > 20000) meters.clear();
}, 60e3);
/** Who is asking and may they: a valid key (its plan), the open MCP package without a key (trial, per IP), or neither (null). */
async function apiGate(req: IncomingMessage, ip: string): Promise<null | { ok: boolean; status?: number; error?: string; retry?: number; left?: number; key?: any; plan: string }> {
  if (req.headers["x-halley-internal"] === INTERNAL) return null;
  const auth = String(req.headers.authorization ?? ""), ua = String(req.headers["user-agent"] ?? "");
  if (/^Bearer hly_/.test(auth)) {
    const k = await keyInfo(auth.slice(7).trim());
    if (!k) return { ok: false, status: 401, error: "bad_key", plan: "none" };
    if (!MCP_PLANS[k.plan] || k.plan === "trial") return { ok: false, status: 402, error: "plan_expired", plan: k.plan };
    return { ...(await meter("k:" + k.id, MCP_PLANS[k.plan], k.id, k.extra)), key: k, plan: k.plan };
  }
  if (/^halley-mcp\//.test(ua)) return { ...(await meter("ip:" + ip, MCP_PLANS.trial)), plan: "trial" };
  return null;
}
const gateHeaders = (g: any): Record<string, string> => g?.retry ? { "retry-after": String(g.retry) } : g?.left != null ? { "x-ratelimit-remaining": String(g.left) } : {};

/* the tools, shared by the hosted endpoint (/mcp) and described for the page; each one reads Halley's own API */
async function selfGet(path: string): Promise<any> {
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`, { headers: { "x-halley-internal": INTERNAL, accept: "application/json" }, signal: AbortSignal.timeout(60e3) });
  const ct = r.headers.get("content-type") ?? "";
  const v = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok) throw new Error(typeof v === "object" && v?.error ? v.error : "http_" + r.status);
  return v;
}
const MCP_TOOLS: { name: string; description: string; inputSchema: any; builder?: boolean; run: (a: any, k: any) => Promise<any> }[] = [
  { name: "liquidation_odds", description: "Chance a leveraged perp position gets its liquidation price touched before the hold ends, the liquidation price, and the highest leverage that keeps the chance under Halley's limit.",
    inputSchema: { type: "object", required: ["coin", "side", "leverage"], properties: { coin: { type: "string" }, side: { type: "string", enum: ["long", "short"] }, leverage: { type: "number", minimum: 1, maximum: 100 }, days: { type: "integer", minimum: 1, maximum: 30, default: 7 }, entry: { type: "number" } } },
    run: async a => {
      const p = new URLSearchParams({ asset: "c:" + String(a.coin).toUpperCase(), side: a.side, leverage: String(a.leverage), days: String(a.days ?? 7) });
      if (a.entry) p.set("entry", String(a.entry));
      const r = await selfGet("/api/check?" + p);
      return { coin: r.asset?.symbol, price: r.asset?.price, side: r.side, leverage: r.leverage, entry: r.entry, closesAt: r.closesAt, liquidation: r.liquidation,
        link: `${SITE()}/c/${String(a.coin).toLowerCase()}-${a.leverage}x-${a.side}${(a.days ?? 7) !== 7 ? "-" + a.days + "d" : ""}` };
    } },
  { name: "wallet_positions", description: "A wallet's open perp positions on Phoenix and Jupiter (Solana address) or Hyperliquid (0x address), each with its liquidation price, the odds of touching it in 4 hours, a day and a week, and a plan to get under the limit.",
    inputSchema: { type: "object", required: ["address"], properties: { address: { type: "string" } } },
    run: async a => selfGet("/api/positions?address=" + encodeURIComponent(String(a.address).trim())) },
  { name: "phoenix_liquidations", description: "Recent liquidations on Phoenix perps (Solana mainnet) grouped into events with their transactions. With autopsy=true each event carries the odds Halley published for that level before it happened.",
    inputSchema: { type: "object", properties: { coin: { type: "string", default: "SOL" }, autopsy: { type: "boolean", default: false } } },
    run: async a => selfGet(`/api/phoenix/${a.autopsy ? "autopsy" : "liquidations"}?coin=${encodeURIComponent(a.coin ?? "SOL")}`) },
  { name: "funding_cover_quote", description: "Three lines priced on 90 days of Hyperliquid hourly funding: the chance funding over the hold costs that side more than each line.",
    inputSchema: { type: "object", required: ["coin", "side"], properties: { coin: { type: "string" }, side: { type: "string", enum: ["long", "short"] }, days: { type: "integer", enum: [1, 3, 7], default: 7 } } },
    run: async a => selfGet(`/api/fcover/quote?coin=${encodeURIComponent(a.coin)}&side=${a.side}&days=${a.days ?? 7}`) },
  { name: "program_markets", description: "Markets resolved by Halley's Solana program (devnet) on Pyth prices: the program id, the feeds and the open markets.",
    inputSchema: { type: "object", properties: {} }, run: async () => selfGet("/api/guard") },
  { name: "forecast_record", description: "Halley's scored forecast record: the first rows of the public CSV of every live check against what the price did, and its link.",
    inputSchema: { type: "object", properties: { rows: { type: "integer", minimum: 1, maximum: 200, default: 20 } } },
    run: async a => { const t: string = await selfGet("/api/checks.csv"); return { file: `${SITE()}/api/checks.csv`, rows: t.split("\n").slice(0, (a.rows ?? 20) + 1).join("\n") }; } },
  { name: "open_cover", description: "Open (or reuse) a cover market for a perp position: YES pays 1 mUSDC per unit if the liquidation price is touched before the term ends. Give coin, side, leverage and days, or a level and a term in hours. Devnet. Returns the market (pda, price of YES). Then build_cover_tx to buy.",
    inputSchema: { type: "object", required: ["coin"], properties: { coin: { type: "string" }, side: { type: "string", enum: ["long", "short"] }, leverage: { type: "number", minimum: 1, maximum: 100 }, days: { type: "integer", minimum: 1, maximum: 14 }, entry: { type: "number" }, level: { type: "number", description: "a price level instead of a position" }, hours: { type: "integer", description: "term for a level: 4, 24, 72 or 168" } } },
    run: async (a, k) => {
      const asset = "c:" + String(a.coin).toUpperCase();
      const m: any = a.level != null ? await openInsurance(k.wallet, { asset, barrier: Number(a.level), hours: Number(a.hours ?? 24) })
        : await openInsurance(k.wallet, { asset, side: a.side, leverage: Number(a.leverage), days: Number(a.days ?? 7), entry: a.entry });
      return { pda: m.pda, question: m.question, yesPrice: m.crowd ?? null, fair: m.fair ?? null, endAt: m.endAt ?? m.end_at ?? null, link: `${SITE()}/m/${m.pda}` };
    } },
  { name: "build_cover_tx", description: "Build an unsigned Solana devnet transaction for your key's wallet: buy YES (cover) or NO on a market, claim after the close, or sell YES to the program's reserve right after a touch (payNow). Sign it with that wallet and pass it to submit_tx within 2 minutes. Halley never holds your key.",
    inputSchema: { type: "object", required: ["pda", "action"], properties: { pda: { type: "string" }, action: { type: "string", enum: ["buyYes", "buyNo", "claim", "payNow"] }, amount: { type: "number", minimum: 0, description: "mUSDC to spend (buy) or YES units (payNow); 0 for all on payNow" } } },
    run: async (a, k) => { const t: any = await prepareTrade(k.wallet, { pda: a.pda, action: a.action, amount: Number(a.amount ?? 0) }); return { ref: t.ref, tx: t.tx, signer: k.wallet, summary: t.summary, next: "sign tx (base64, versioned) with signer, then submit_tx { ref, signed }" }; } },
  { name: "keep_covered", description: "Keep a cover policy renewed at every close, at the position's liquidation price then. Builds one unsigned approve for your key's wallet: Halley may spend amount × times mUSDC, nothing else. Sign it and pass it to submit_tx. Stop any time with stop_keep_covered.",
    inputSchema: { type: "object", required: ["pda", "amount"], properties: { pda: { type: "string" }, amount: { type: "number", minimum: 0.1, maximum: 100 }, times: { type: "integer", minimum: 1, maximum: 12, default: 4 }, wallet: { type: "string", description: "the trading wallet whose position the cover follows" } } },
    run: async (a, k) => { const t: any = await prepareTrade(k.wallet, { pda: a.pda, action: "keepCovered", amount: Number(a.amount), times: Number(a.times ?? 4), wallet: a.wallet }); return { ref: t.ref, tx: t.tx, signer: k.wallet, summary: t.summary, next: "sign tx with signer, then submit_tx { ref, signed }" }; } },
  { name: "stop_keep_covered", description: "Stop renewing a kept policy (id from submit_tx's result).",
    inputSchema: { type: "object", required: ["id"], properties: { id: { type: "integer" } } },
    run: async (a, k) => { await q(`update cover_renewals set active = false, note = 'stopped', updated_at = now() where owner = $1 and id = $2`, [k.wallet, Number(a.id)]); return { ok: true }; } },
  { name: "submit_tx", description: "Send a transaction from build_cover_tx or keep_covered, signed by your key's wallet. Returns the signature.",
    inputSchema: { type: "object", required: ["ref", "signed"], properties: { ref: { type: "string" }, signed: { type: "string", description: "the signed transaction, base64" } } },
    run: async (a, k) => submitTrade(k.wallet, { ref: a.ref, signed: a.signed }) },
  { name: "watch_wallet", builder: true, description: "Builder plan. Watch a wallet: Halley checks its perps every 5 minutes and POSTs JSON to your URL when the chance of liquidation in the next day reaches the threshold (at most once in 6 hours per wallet).",
    inputSchema: { type: "object", required: ["address", "url"], properties: { address: { type: "string" }, url: { type: "string", description: "https URL that receives the POST" }, threshold: { type: "number", minimum: 0.01, maximum: 0.99, default: 0.15 } } },
    run: async (a, k) => hookAdd(k.wallet, String(a.address ?? "").trim(), String(a.url ?? ""), Number(a.threshold ?? 0.15)) },
  { name: "list_watches", builder: true, description: "Builder plan. The wallets you watch with their webhook URL and threshold.",
    inputSchema: { type: "object", properties: {} }, run: async (_a, k) => ({ watches: await q(`select id, address, url, threshold, fired_at from api_hooks where owner = $1 order by id`, [k.wallet]) }) },
  { name: "unwatch_wallet", builder: true, description: "Builder plan. Stop watching a wallet (by the id from list_watches).",
    inputSchema: { type: "object", required: ["id"], properties: { id: { type: "integer" } } },
    run: async (a, k) => { await q(`delete from api_hooks where owner = $1 and id = $2`, [k.wallet, Number(a.id)]); return { ok: true }; } },
];
async function hookAdd(owner: string, address: string, url: string, threshold: number) {
  if (!venues.EVM.test(address) && !venues.SOL.test(address)) throw new HttpError(400, "bad_address");
  let u: URL; try { u = new URL(url); } catch { throw new HttpError(400, "bad_url"); }
  if (u.protocol !== "https:" || /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(u.hostname)) throw new HttpError(400, "bad_url");
  const plan = await mcpPlanOf(owner), max = MCP_PLANS[plan.id]?.hooks ?? 0;
  const [{ n }] = await q(`select count(*)::int n from api_hooks where owner = $1`, [owner]);
  if (n >= max) throw new HttpError(429, "watch_limit");
  const [r] = await q(`insert into api_hooks (owner, address, url, threshold) values ($1,$2,$3,$4) returning id`, [owner, address, u.toString(), Math.min(0.99, Math.max(0.01, threshold || 0.15))]);
  return { id: r.id, address, url: u.toString(), threshold, every: "5 minutes" };
}
async function hookTick() {
  if (!pool) return;
  const hooks = await q(`select h.id, h.owner, h.address, h.url, h.threshold, h.fired_at from api_hooks h`).catch(() => []);
  for (const h of hooks) {
    if (h.fired_at && Date.now() - +new Date(h.fired_at) < 6 * 3600e3) continue;
    if ((await mcpPlanOf(h.owner)).id !== "builder") continue;
    const r: any = await report(h.address).catch(() => null);
    const hot = (r?.positions ?? []).filter((p: any) => Array.isArray(p.liquidation?.touch) && p.liquidation.touch[1] >= Number(h.threshold));
    if (!hot.length) continue;
    const payload = { source: "halley", kind: "liquidation_risk", wallet: h.address, threshold: Number(h.threshold), at: new Date().toISOString(),
      positions: hot.map((p: any) => ({ venue: p.venue, coin: p.coin, side: p.side, leverage: p.leverage, sizeUsd: p.sizeUsd ?? null, liquidation: p.liquidation?.price, odds: { h4: p.liquidation.touch[0], d1: p.liquidation.touch[1], d7: p.liquidation.touch[2] } })) };
    await fetch(h.url, { method: "POST", headers: { "content-type": "application/json", "user-agent": "halley-webhook/1" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(8000) }).catch(() => {});
    await q(`update api_hooks set fired_at = now() where id = $1`, [h.id]);
  }
}
setInterval(() => hookTick().catch(e => console.error("hooks", e?.message)), 5 * 60e3);

/* the hosted MCP endpoint: Streamable HTTP, stateless, JSON responses. Needs a key (Basic or Builder). */
async function mcpHttp(req: IncomingMessage, res: ServerResponse) {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id", "access-control-allow-methods": "POST, OPTIONS" };
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  if (req.method !== "POST") return send(res, 405, { error: "use_post", docs: `${SITE()}/mcp/` }, { ...cors, allow: "POST, OPTIONS" });
  const ip = String(req.headers["cf-connecting-ip"] ?? req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0].trim();
  const auth = String(req.headers.authorization ?? "");
  const k = /^Bearer hly_/.test(auth) ? await keyInfo(auth.slice(7).trim()) : null;
  const rpcErr = (id: any, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  if (!k) return send(res, 401, rpcErr(null, -32001, `A Halley key is needed: ${SITE()}/mcp/`), { ...cors, "www-authenticate": "Bearer" });
  if (!MCP_PLANS[k.plan] || k.plan === "trial") return send(res, 402, rpcErr(null, -32002, `The plan for this key has ended. Renew it: ${SITE()}/app#plan`), cors);
  let msg: any; try { msg = await body(req); } catch { return send(res, 400, rpcErr(null, -32700, "parse_error"), cors); }
  const one = async (m: any) => {
    if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return rpcErr(m?.id, -32600, "invalid_request");
    if (m.id === undefined) return null;   // a notification
    const tools = MCP_TOOLS.filter(t => !t.builder || k.plan === "builder");
    switch (m.method) {
      case "initialize": return { jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} },
        serverInfo: { name: "halley", version: "1.0.0" }, instructions: "Halley prices the chance a perp position gets liquidated. Ask before opening or adding to leverage." } };
      case "ping": return { jsonrpc: "2.0", id: m.id, result: {} };
      case "tools/list": return { jsonrpc: "2.0", id: m.id, result: { tools: tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) } };
      case "tools/call": {
        const t = tools.find(x => x.name === m.params?.name);
        if (!t) return rpcErr(m.id, -32602, MCP_TOOLS.some(x => x.name === m.params?.name) ? "builder_plan_tool" : "unknown_tool");
        const g = await meter("k:" + k.id, MCP_PLANS[k.plan], k.id, k.extra);
        if (!g.ok) return { jsonrpc: "2.0", id: m.id, result: { isError: true, content: [{ type: "text", text: `${g.error}: try again in ${g.retry} s, or raise the limit at ${SITE()}/app#plan` }] } };
        try {
          const v = await t.run(m.params?.arguments ?? {}, k);
          return { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify(v, null, 1) }], structuredContent: typeof v === "object" ? v : undefined } };
        } catch (e) { return { jsonrpc: "2.0", id: m.id, result: { isError: true, content: [{ type: "text", text: String((e as Error)?.message ?? e) }] } }; }
      }
      default: return rpcErr(m.id, -32601, "method_not_found");
    }
  };
  const out = Array.isArray(msg) ? (await Promise.all(msg.map(one))).filter(Boolean) : await one(msg);
  if (out == null || (Array.isArray(out) && !out.length)) { res.writeHead(202, cors); return res.end(); }
  return send(res, 200, out, cors);
}

/* account side: pay a plan, issue and revoke keys, see the use */
async function mcpView(me: string) {
  const plan = await mcpPlanOf(me), day = new Date().toISOString().slice(0, 10);
  const keys = await q(`select k.id, k.prefix, k.name, k.created_at, coalesce(u.n, 0)::int today from api_keys k left join api_usage u on u.key_id = k.id and u.day = $2
    where k.wallet = $1 and k.revoked_at is null order by k.id`, [me, day]);
  for (const k of keys) { const m = meters.get("k:" + k.id); if (m && m.day === day) k.today = Math.max(k.today, m.n); }
  const [{ n: hooks }] = await q(`select count(*)::int n from api_hooks where owner = $1`, [me]);
  const P = MCP_PLANS[plan.id];
  return { plan: plan.id, name: P?.name ?? "None", until: plan.until, extra: plan.extra, limits: P ? { day: P.day, min: P.min, keys: P.keys, hooks: P.hooks } : null, keys, hooks,
    plans: { basic: MCP_PLANS.basic, builder: MCP_PLANS.builder, trial: MCP_PLANS.trial }, topup: MCP_TOPUP, endpoint: `${SITE()}/mcp` };
}
async function mcpPrepare(user: string, what: string) {
  const amount = what === "topup" ? MCP_TOPUP.price : MCP_PLANS[what]?.price;
  if (!amount || what === "trial") throw new HttpError(400, "bad_plan");
  const t = await chain.buildPayment(user, amount, { sponsor: true });
  const ref = randomBytes(12).toString("hex");
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  pending.set(ref, { message: t.message, user, pda: "", action: "mcp:" + what, amount, shares: null, exp: Date.now() + 120e3, kind: "mcp" });
  return { ref, tx: t.tx, message: t.message, summary: { ...t.summary, plan: what, days: MCP_PLANS[what]?.days ?? null, to: chain.treasury() } };
}
async function mcpPaid(user: string, action: string, amount: number, sig: string) {
  const what = action.slice(4);
  if (what === "topup") {
    await q(`update accounts set mcp_extra = coalesce(mcp_extra, 0) + $2 where address = $1`, [user, MCP_TOPUP.calls]);
    await q(`insert into payments (wallet, kind, amount, tx, until) values ($1,'mcp-topup',$2,$3,null) on conflict do nothing`, [user, amount, sig]);
    keyCache.clear(); return { signature: sig, topup: MCP_TOPUP.calls };
  }
  const P = MCP_PLANS[what];
  // a new plan starts today; the same plan again extends from its current end
  const [a] = await q(`update accounts set mcp_until = case when mcp_plan = $2 and mcp_until > now() then mcp_until else now() end + make_interval(days => $3), mcp_plan = $2
    where address = $1 returning mcp_until`, [user, what, P.days]);
  await q(`insert into payments (wallet, kind, amount, tx, until) values ($1,$2,$3,$4,$5) on conflict do nothing`, [user, "mcp-" + what, amount, sig, a?.mcp_until ?? null]);
  keyCache.clear();
  await alertOwner(user, "plan", `<b>Halley ${P.name} for agents is on</b> until ${new Date(a.mcp_until).toUTCString().slice(5, 16)}. ${P.day.toLocaleString("en")} calls a day. Your key is in the account, Plan.`).catch(() => {});
  return { signature: sig, plan: what, until: a?.mcp_until };
}
async function mcpKeyNew(me: string, name: string) {
  const plan = await mcpPlanOf(me), P = MCP_PLANS[plan.id];
  if (!P || plan.id === "trial") throw new HttpError(402, "plan_needed");
  const [{ n }] = await q(`select count(*)::int n from api_keys where wallet = $1 and revoked_at is null`, [me]);
  if (n >= P.keys) throw new HttpError(429, "key_limit");
  const key = "hly_" + randomBytes(24).toString("base64url");
  await q(`insert into api_keys (hash, prefix, wallet, name) values ($1,$2,$3,$4)`, [keyHash(key), key.slice(0, 10), me, String(name || "key").slice(0, 40)]);
  return { key, shownOnce: true, ...(await mcpView(me)) };
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/mcp") {
      if (req.method === "GET" && String(req.headers.accept ?? "").includes("text/html")) { res.writeHead(302, { location: "/mcp/" }); return res.end(); }
      return await mcpHttp(req, res);
    }
    if (url.pathname === "/actions.json") {
      res.writeHead(200, { ...ACTION_HEADERS, "content-type": "application/json" });
      return res.end(JSON.stringify({ rules: [{ pathPattern: "/m/*", apiPath: "/api/actions/m/*" }, { pathPattern: "/api/actions/**", apiPath: "/api/actions/**" }] }));
    }
    const isAction = url.pathname.startsWith("/api/actions/");
    const isPost = req.method === "POST" && url.pathname.startsWith("/api/");
    if (isPost && !isAction && !sameOrigin(req)) return send(res, 403, { error: "forbidden" });
    if (req.method !== "GET" && req.method !== "HEAD" && !isPost && !(isAction && req.method === "OPTIONS")) return send(res, 405, { error: "method_not_allowed" });
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    // /uk, /uk/app#… : the same pages in Ukrainian (the choice is kept in a cookie)
    const ul = /^\/(uk|en)(\/.*)?$/.exec(url.pathname);
    if (ul) {
      const rest = ul[2] && ul[2] !== "/" ? ul[2] : "/";
      res.writeHead(302, { location: rest + (url.search ? url.search : ""), "set-cookie": `hl_lang=${ul[1]}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`, "cache-control": "no-store" });
      return res.end();
    }
    const im = /^\/i18n\/([a-z]{2})\.js$/.exec(url.pathname);
    if (im && I18N[im[1]]) {
      res.writeHead(200, { ...SEC_HEADERS, "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=3600" });
      return res.end("window.I18N=" + JSON.stringify(I18N[im[1]]) + ";");
    }
    // crawl rules and the map of public pages (the single-page fallback must not answer these with the app's HTML)
    if (url.pathname === "/robots.txt") {
      res.writeHead(200, { ...SEC_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" });
      return res.end(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /tg/\n\nSitemap: ${SITE()}/sitemap.xml\n`);
    }
    if (url.pathname === "/sitemap.xml") {
      res.writeHead(200, { ...SEC_HEADERS, "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=86400" });
      return res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
        ["/", "/app", "/watch", "/judge", "/mcp/"].map(u => `  <url><loc>${SITE()}${u}</loc></url>`).join("\n") + `\n</urlset>\n`);
    }
    const lang = langOf(req, url);
    return await serveStatic(res, url.pathname, lang, url.searchParams.has("lang"));
  } catch (e) {
    // our own modules (chain, venues) throw plain errors with a status and a short code: pass those through as they are
    const own = !(e instanceof HttpError) && Number.isInteger((e as any)?.status) && /^[a-z_0-9]{3,40}$/.test(String((e as Error)?.message));
    const status = e instanceof HttpError || own ? (e as any).status : e instanceof RangeError ? 400 : 500;
    const msg = e instanceof HttpError || own ? (e as Error).message : e instanceof RangeError ? "bad_request" : "server_error";
    if (status >= 500 && !(e instanceof HttpError)) console.error("error", (e as Error)?.message);
    send(res, status, { error: msg, ...((e as any)?.extra ?? {}) });
  }
}).listen(PORT, () => console.log(`halley listening on ${PORT}; data ${CG_KEY ? "on" : "off"}; model ${ENGINE.url ? "engine" : "open"}`));

migrate().then(() => migrateWatch(q)).then(() => console.log("db ready")).catch(e => console.error("db migrate failed", e?.message));
/* Halley Watch: registry of public perp wallets (daily), a snapshot of their positions and the events between (hourly) */
let walletWatchBusy = false;
const walletWatchTick = async (registry = false) => {
  if (!pool || walletWatchBusy) return; walletWatchBusy = true;
  try { if (registry) await fillRegistry(q, () => venues.examples()); await snapshotRound(q, (a: string) => venues.positionsOf(a)); await settleWarnings(q); }
  catch (e) { console.error("watch", (e as Error)?.message); } finally { walletWatchBusy = false; }
};
setTimeout(() => walletWatchTick(true), 90e3);
setTimeout(() => { if (pool) settleWarnings(q).catch(e => console.error("watch warnings", e?.message)); }, 75e3);
setTimeout(() => { if (pool) recheckLiquidations(q).catch(e => console.error("watch recheck", e?.message)); }, 60e3);
setInterval(() => walletWatchTick(new Date().getUTCHours() === 3), 3600e3);
/* ---------------- Telegram: the bot only greets and opens the mini app; signals follow each user's settings ---------------- */
const TG = process.env.TELEGRAM_BOT_TOKEN ?? "";
let BOT_USERNAME = "";
const SITE = () => PUBLIC_BASE_URL || "https://halley.live";
const APP_URL = (w?: string) => `${SITE()}/tg/${w ? "?w=" + encodeURIComponent(w) : ""}`;
async function tg(method: string, body: any = {}, timeoutMs = 15e3) {
  const r = await fetch(`https://api.telegram.org/bot${TG}/${method}`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const j: any = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`tg_${method}_${j.error_code ?? r.status}`);
  return j.result;
}
const openBtn = (text: string, w?: string) => ({ inline_keyboard: [[{ text, web_app: { url: APP_URL(w) } }]] });
const say = (chat: number | string, text: string, w?: string, lang?: string | null, rows: any[][] = []) => tg("sendMessage", { chat_id: chat, text: tl(lang, text), parse_mode: "HTML",
  disable_web_page_preview: true, reply_markup: { inline_keyboard: [...rows.map(r => r.map(b => ({ ...b, text: tl(lang, b.text) }))), ...openBtn(tl(lang, w ? "Open wallet in Halley" : "Open Halley"), w).inline_keyboard] } });
/** One tap from a risk alert to cover: opens the app on this position, cover set to its margin, ready to confirm. */
const insureBtn = (w: string, p?: any) => p?.coin && p.collateralUsd > 0 && p.policies?.some((x: any) => x.fair != null && x.fair >= 0.01)
  ? [{ text: `Insure ${p.coin}`, web_app: { url: `${APP_URL(w)}&ins=${encodeURIComponent(p.coin)}&side=${p.side}&venue=${encodeURIComponent(p.venue ?? "")}` } }] : [];
const hx = (s: string) => String(s).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" } as any)[c]);
const px = (v: number) => !Number.isFinite(v) ? "—" : v >= 1000 ? "$" + Math.round(v).toLocaleString("en") : v >= 1 ? "$" + v.toFixed(2) : "$" + v.toPrecision(3);
const usd0 = (v: number) => "$" + Math.round(v).toLocaleString("en");
const pc = (p: number | null) => p == null ? "far" : p < 0.001 ? "<0.1%" : (p * 100).toFixed(1) + "%";
const normA = (a: string) => venues.EVM.test(a) ? a.toLowerCase() : a;
const shortA = (a: string) => a.slice(0, 4) + "…" + a.slice(-4);
const posKey = (p: any) => `${p.venue}:${p.id}`;
const posName = (p: any) => `${p.coin} ${p.side} ${p.leverage ? Number(p.leverage).toFixed(1) + "×" : ""} (${p.venue === "jupiter" ? "Jupiter" : "Hyperliquid"})`;
const HZ = [4, 24, 168], hzName = (h: number) => h === 4 ? "4 hours" : h === 24 ? "24 hours" : "7 days";
const report = (a: string) => cached("pos:" + normA(a), 30e3, () => positionsReport(a));

/** Signal settings, one row per Telegram user. Defaults are what a new user gets. */
const DEFAULTS = { alerts: true, horizon: 24, thresholds: [5, 15, 30], riskDown: true, openClose: true, everyMin: 10, quiet: { on: false, from: 23, to: 8 }, tz: 0 };
function cleanSettings(s: any, pro = false) {
  const o: any = { ...DEFAULTS };
  if (typeof s?.alerts === "boolean") o.alerts = s.alerts;
  if (HZ.includes(Number(s?.horizon))) o.horizon = Number(s.horizon);
  if (Array.isArray(s?.thresholds)) { const t = [...new Set(s.thresholds.map(Number).filter((x: number) => x >= 1 && x <= 90))].sort((a: any, b: any) => a - b).slice(0, 5); if (t.length) o.thresholds = t; }
  if (typeof s?.riskDown === "boolean") o.riskDown = s.riskDown;
  if (typeof s?.openClose === "boolean") o.openClose = s.openClose;
  if ((pro ? PLANS.pro.every : PLANS.free.every).includes(Number(s?.everyMin))) o.everyMin = Number(s.everyMin);
  if (s?.quiet && typeof s.quiet === "object") o.quiet = { on: !!s.quiet.on, from: Math.min(23, Math.max(0, Math.round(Number(s.quiet.from) || 0))), to: Math.min(23, Math.max(0, Math.round(Number(s.quiet.to) || 0))) };
  if (Number.isFinite(Number(s?.tz))) o.tz = Math.max(-840, Math.min(840, Math.round(Number(s.tz))));
  return o;
}
const levelOf = (t: number | null, th: number[]) => t == null ? 0 : th.filter(x => t * 100 >= x).length;
function quietNow(s: any) {
  if (!s.quiet?.on) return false;
  const h = new Date(Date.now() - s.tz * 60e3).getUTCHours();   // tz: minutes, as JS getTimezoneOffset()
  return s.quiet.from <= s.quiet.to ? h >= s.quiet.from && h < s.quiet.to : h >= s.quiet.from || h < s.quiet.to;
}
function posLine(p: any, hz: number) {
  const L = p.liquidation, k = HZ.indexOf(hz);
  if (!p.covered || !L) return `${hx(posName(p))}`;
  if (L.note) return `<b>${hx(posName(p))}</b> at or past liquidation ${px(L.price)}`;
  return `<b>${hx(posName(p))}</b>\nLiquidation ${px(L.price)}, ${((L.movePct ?? L.distance) * 100).toFixed(1)}% away · chance in ${hzName(hz)}: <b>${pc(L.touch[k])}</b>`;
}
function planLine(p: any) {
  const pl = p.plan; if (!pl || pl.safe) return "";
  const opts = [pl.addCollateralUsd ? `add ${usd0(pl.addCollateralUsd)} margin` : null, pl.cutSizeToUsd != null ? `cut size to ${usd0(pl.cutSizeToUsd)}` : null, "or insure it"].filter(Boolean);
  return `\nTo get under ${Math.round(pl.maxRisk * 100)}% a day: ${opts.join(", ")}.`;
}
const stateOf = (r: any) => Object.fromEntries(r.positions.map((p: any) => [posKey(p), { name: posName(p), t: p.liquidation?.touch ?? null, past: !!p.liquidation?.note }]));

/* mini app auth: Telegram signs initData with the bot token (HMAC-SHA256, key "WebAppData") */
function tgUser(req: IncomingMessage): { id: number; first_name?: string; username?: string } {
  const raw = String(req.headers["x-tg-init"] ?? "");
  if (!TG || !raw) throw new HttpError(401, "telegram_only");
  const p = new URLSearchParams(raw), hash = p.get("hash") ?? "";
  p.delete("hash");
  const check = [...p.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(TG).digest();
  const want = createHmac("sha256", secret).update(check).digest();
  const got = Buffer.from(hash, "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new HttpError(401, "bad_telegram_auth");
  if (Date.now() / 1000 - Number(p.get("auth_date")) > 7 * 86400) throw new HttpError(401, "telegram_auth_expired");
  const u = JSON.parse(p.get("user") ?? "null");
  if (!u?.id) throw new HttpError(401, "bad_telegram_auth");
  return u;
}
async function tgMe(uid: number) {
  const [u] = await q(`insert into tg_users (user_id) values ($1) on conflict (user_id) do update set seen_at = now() returning settings`, [uid]);
  const ws = await q(`select address, created_at from watches where chat_id = $1 order by created_at`, [uid]);
  const [acc] = await q(`select address from accounts where tg_user = $1`, [uid]);
  return { settings: cleanSettings(u?.settings ?? {}), watches: ws.map((w: any) => w.address), bot: BOT_USERNAME || null, account: acc?.address ?? null };
}
async function tgApi(req: IncomingMessage, path: string) {
  const u = tgUser(req), uid = Number(u.id);
  if (path === "/api/tg/me") return tgMe(uid);
  if (path === "/api/tg/profile") {   // the profile of the site account this chat is linked to
    const [acc] = await q(`select address from accounts where tg_user = $1`, [uid]);
    return acc ? { linked: true, ...(await cached("prof:" + acc.address, 10e3, () => profile(acc.address))) } : { linked: false, bot: BOT_USERNAME || null };
  }
  if (req.method !== "POST") throw new HttpError(405, "method_not_allowed");
  const b = await body(req);
  if (path === "/api/tg/settings") {
    await q(`insert into tg_users (user_id, settings) values ($1,$2) on conflict (user_id) do update set settings = $2`, [uid, JSON.stringify(cleanSettings(b.settings))]);
    return tgMe(uid);
  }
  if (path === "/api/tg/watch") {
    const a = normA(String(b.address ?? "").trim());
    if (!venues.EVM.test(a) && !venues.SOL.test(a)) throw new HttpError(400, "bad_address");
    const [{ n }] = await q(`select count(*)::int n from watches where chat_id = $1`, [uid]);
    if (n >= 5) throw new HttpError(429, "watch_limit");
    const [{ n: all }] = await q(`select count(*)::int n from watches`);
    if (all >= 500) throw new HttpError(429, "watch_full");
    const r: any = await report(a).catch(() => { throw new HttpError(502, "venue_unavailable"); });
    await q(`insert into watches (chat_id, address, checked_at, state) values ($1,$2,now(),$3) on conflict (chat_id, address) do nothing`, [uid, a, JSON.stringify(stateOf(r))]);
    return tgMe(uid);
  }
  if (path === "/api/tg/unwatch") {
    await q(`delete from watches where chat_id = $1 and address = $2`, [uid, normA(String(b.address ?? ""))]);
    return tgMe(uid);
  }
  if (path === "/api/tg/test") {   // a sample alert so the user sees what a signal looks like
    const [tu] = await q(`select lang from tg_users where user_id = $1`, [uid]);
    await say(uid, `<b>Test signal</b>\nThis is how Halley alerts look. They follow your settings in the app.`, undefined, reqLang(req) ?? tu?.lang ?? langCode((u as any).language_code));
    return { ok: true };
  }
  throw new HttpError(404, "not_found");
}

/* the bot itself: a greeting and a button, nothing else */
const GREETING = (name?: string) => `Hi${name ? " " + hx(name) : ""}, this is <b>Halley</b>.

Halley reads your perp positions on Jupiter Perps and Hyperliquid, prices the chance of liquidation, and insures it in one tap on Solana. Signals arrive here, set up the way you choose in the app.`;
const GREETING_UK = (name?: string) => `Привіт${name ? ", " + hx(name) : ""}! Це <b>Halley</b>.

Я підтягую твої перп-позиції з Jupiter Perps і Hyperliquid, рахую ризик ліквідації й страхую його в один тап на Solana. Сигнали надходитимуть сюди, а налаштувати їх можна в застосунку.`;
async function onMessage(m: any) {
  const chat = m.chat?.id; if (!chat || m.chat?.type !== "private") return;
  const [tu] = pool ? await q(`insert into tg_users (user_id, lang) values ($1,$2) on conflict (user_id) do update set seen_at = now(), lang = coalesce(tg_users.lang, excluded.lang) returning lang`, [chat, langCode(m.from?.language_code)]).catch(() => [null]) : [null];
  const L = tu?.lang ?? langCode(m.from?.language_code);
  const [cmd, arg = ""] = String(m.text ?? "").trim().split(/\s+/, 2);
  if (cmd === "/start" && arg.startsWith("link_")) {
    const owner = await linkTelegram(arg.slice(5), chat).catch(() => false);
    if (owner) await q(`update accounts set lang = coalesce(lang, $2) where address = $1`, [owner, L]).catch(() => {});
    await tg("sendMessage", { chat_id: chat, parse_mode: "HTML", disable_web_page_preview: true, text: tl(L, owner
      ? `Linked to wallet <b>${hx(shortA(String(owner)))}</b>. Alerts from your Halley account will arrive here, and the wallets you watch on the site are now in the app. You can change or turn off alerts in either place.`
      : "This link has expired. Open your account on halley.live and press Connect Telegram again."),
      reply_markup: owner
        ? { inline_keyboard: [[{ text: tl(L, "Open Halley"), web_app: { url: APP_URL() } }], [{ text: tl(L, "Open my Halley account"), url: `${SITE()}/app?linked=1#wallets` }]] }
        : { inline_keyboard: [[{ text: tl(L, "Open my Halley account"), url: `${SITE()}/app#wallets` }]] } }).catch(e => console.error("tg", e?.message));
    return;
  }
  if (cmd === "/phoenix") {
    let note = "";
    if (/^(daily|on|off|stop)$/i.test(arg)) {
      const on = /^(daily|on)$/i.test(arg);
      await q(`update tg_users set settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('phoenixDaily', $2::boolean) where user_id = $1`, [chat, on]).catch(() => {});
      note = on ? "\n\nDaily digest is on: every morning at 08:00 UTC. /phoenix off stops it." : "\n\nDaily digest is off.";
    } else note = "\n\n/phoenix daily: get this every morning.";
    const d = await cached("phxdig", 300e3, () => phoenixDigest()).catch(() => null);
    await tg("sendMessage", { chat_id: chat, parse_mode: "HTML", disable_web_page_preview: true, text: (d ? digestHtml(d) : "Phoenix did not answer. Try again in a minute.") + note }).catch(e => console.error("tg", e?.message));
    return;
  }
  const w = cmd === "/start" && (venues.EVM.test(arg) || venues.SOL.test(arg)) ? arg : undefined;
  await tg("sendMessage", { chat_id: chat, text: L === "en" ? GREETING(m.from?.first_name) : GREETING_UK(m.from?.first_name), parse_mode: "HTML", reply_markup: openBtn(tl(L, w ? "Open this wallet in Halley" : "Open Halley"), w) })
    .catch(e => console.error("tg", e?.message));
}
async function pollTelegram() {
  let offset = 0;
  for (;;) {
    try {
      const ups = await tg("getUpdates", { offset, timeout: 25, allowed_updates: ["message", "callback_query"] }, 35e3);
      for (const u of ups) { offset = u.update_id + 1; if (u.message) await onMessage(u.message); if (u.callback_query) await onCallback(u.callback_query); }
    } catch (e: any) { if (!/_409$/.test(e?.message)) console.error("tg poll", e?.message); await new Promise(r => setTimeout(r, 5e3)); }
  }
}
let watching = false;
async function watchTick() {
  if (watching || !pool || !TG) return; watching = true;
  try {
    const rows = await q(`select w.*, u.settings, u.lang from watches w left join tg_users u on u.user_id = w.chat_id
      where w.checked_at is null or w.checked_at < now() - make_interval(mins => coalesce((u.settings->>'everyMin')::int, 10)) - interval '30 seconds'
      order by w.checked_at nulls first limit 40`);
    for (const w of rows) {
      const s = cleanSettings(w.settings ?? {});
      if (!s.alerts || quietNow(s)) continue;
      let r: any;
      try { r = await report(w.address); } catch { continue; }
      const prev = w.state ?? {}, now = stateOf(r), msgs: string[] = [], ins: any[][] = [], k = HZ.indexOf(s.horizon);
      const tOf = (x: any) => Array.isArray(x?.t) ? x.t[k] : x?.t24 ?? null;
      for (const p of r.positions) {
        const key = posKey(p), was = prev[key], t = tOf(now[key]);
        if (!was) { if (s.openClose) msgs.push(`<b>New position</b>\n${posLine(p, s.horizon)}${planLine(p)}`); continue; }
        if (now[key].past && !was.past) { msgs.push(`<b>At or past liquidation</b>\n${posLine(p, s.horizon)}`); continue; }
        const lv = levelOf(t, s.thresholds), lw = levelOf(tOf(was), s.thresholds);
        if (lv > lw) { msgs.push(`<b>Risk up</b>: chance of liquidation in ${hzName(s.horizon)}: ${pc(tOf(was))} → <b>${pc(t)}</b>\n${posLine(p, s.horizon)}${planLine(p)}`); const b = insureBtn(w.address, p); if (b.length && ins.length < 3) ins.push(b); }
        else if (s.riskDown && lv === 0 && lw > 0) msgs.push(`<b>Risk down</b> under ${s.thresholds[0]}%\n${posLine(p, s.horizon)}`);
      }
      if (s.openClose) for (const key of Object.keys(prev)) if (!now[key]) msgs.push(`<b>Closed or liquidated</b>: ${hx(prev[key].name)}`);
      if (msgs.length) await say(w.chat_id, `${hx(shortA(w.address))}\n\n${msgs.join("\n\n")}`, w.address, w.lang, ins).catch(e => console.error("tg alert", e?.message));
      await q(`update watches set checked_at = now(), state = $2 where id = $1`, [w.id, JSON.stringify(now)]);
    }
  } finally { watching = false; }
}
if (TG) {
  tg("getMe").then(me => { BOT_USERNAME = me.username; pollTelegram(); }).catch(e => console.error("tg getMe", e?.message));
  tg("deleteMyCommands").catch(() => {});
  tg("setChatMenuButton", { menu_button: { type: "web_app", text: "Open", web_app: { url: APP_URL() } } }).catch(e => console.error("tg menu", e?.message));
  tg("setMyShortDescription", { short_description: "Liquidation risk of your perps, priced and insured on Solana." }).catch(() => {});
  tg("setMyDescription", { description: "Halley reads your positions on Jupiter Perps and Hyperliquid, gives each one an honest chance of liquidation, and insures it in one tap as a market on Solana (devnet, test funds). Signals arrive here. Not investment advice." }).catch(() => {});
  tg("setMyShortDescription", { language_code: "uk", short_description: "Ризик ліквідації твоїх перпів у цифрах і страховка від неї на Solana." }).catch(() => {});
  tg("setMyDescription", { language_code: "uk", description: "Halley підтягує твої позиції з Jupiter Perps і Hyperliquid, чесно рахує ризик ліквідації кожної й страхує його в один тап через ринок на Solana (devnet, тестові кошти). Сигнали надходять сюди. Не є інвестиційною порадою." }).catch(() => {});
  setInterval(() => watchTick().catch(e => console.error("watch", e?.message)), 60e3);
}

/* ---------------- quality: how often the odds tell the truth ----------------
   Two tests, both stored row by row in `checks` and scored the same way.
   back: the open model on history. At each past date it gets CoinGecko daily closes up to that date only, so it never sees the future;
         the outcome is the real hourly high or low over the next 24 hours or 7 days.
   fwd:  every 6 hours, from now on, both the engine and the open model price the same levels; each check is scored when its term ends.
   A level is "touched" if any hourly high (for a level above) or low (below) reaches it: the same rule policies settle on. */
const QA = {
  back: ["SOL", "ETH", "BTC", "HYPE", "JUP", "BONK", "WIF", "PENGU", "POPCAT", "FARTCOIN", "MEW", "PNUT"],
  fwdEngine: ["SOL", "ETH", "BTC", "JUP", "BONK", "WIF", "PENGU"],
  fwdOpen: ["SOL", "ETH", "BTC", "HYPE", "JUP", "BONK", "WIF", "PENGU", "POPCAT", "FARTCOIN", "MEW", "PNUT"],
  levels: { 24: [0.03, 0.06, 0.10, 0.15], 168: [0.05, 0.10, 0.15, 0.25] } as Record<number, number[]>,
  backDays: 87, backStep: 3, fwdEveryH: 6,
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let qaNext = 0;
/** Background jobs share at most 45 engine calls a minute, leaving room under the engine's 60 for live pages. */
async function qaPace() { const now = Date.now(), t = Math.max(now, qaNext); qaNext = t + 1340; if (t > now) await sleep(t - now); }
/** Touch chance of `level` within `hours` from `spot`. model "engine": the engine's own data; "open": open model on the closes given. */
const QA_DIR = new Map<string, number>();
async function qaTouch(sym: string, model: "engine" | "open", spot: number, level: number, hours: number, closes?: number[]) {
  const below = level < spot, lev = below ? 1 / (1 + MM - level / spot) : 1 / (level / spot - 1 + MM);
  const body: any = { asset: model === "engine" ? sym : "QA" + sym, spot, entry: spot, leverage: lev, side: below ? "long" : "short", hours, maintenanceMargin: MM, maxRisk: MAX_RISK };
  if (model === "open") body.dailyCloses = closes!.slice(-400);
  else if (TRADERS) body.view = "traders";
  for (let i = 0; i < 3; i++) {
    await qaPace();
    const r = unshift(await engine("/v1/risk", body));
    if (r && Number.isFinite(r.touchProbability)) {
      if (model === "engine" && r.source !== "engine") return null;           // the engine fell back: not an engine check
      if (r.dir != null) QA_DIR.set(`${sym}|${level}|${hours}`, r.dir);       // second arm of the live test
      return Number(r.touchProbability);
    }
    await sleep(5000 * (i + 1));
  }
  return null;
}
/** Hourly highs and lows from CoinGecko (OHLC; falls back to hourly prices). Candle time is its close. */
async function qaPath(id: string, from: number, to: number): Promise<{ t: number; h: number; l: number }[]> {
  const out: { t: number; h: number; l: number }[] = [];
  for (let s = from; s < to; s += 30 * 864e5) {
    const e = Math.min(to, s + 30 * 864e5);
    let rows: { t: number; h: number; l: number }[] = [];
    try {
      const j = await cg(`/coins/${id}/ohlc/range?vs_currency=usd&from=${Math.floor(s / 1000)}&to=${Math.ceil(e / 1000)}&interval=hourly`);
      rows = (Array.isArray(j) ? j : []).map((r: number[]) => ({ t: r[0], h: Number(r[2]), l: Number(r[3]) })).filter(r => r.h > 0 && r.l > 0);
    } catch { rows = []; }
    if (!rows.length) {
      const j = await cg(`/coins/${id}/market_chart/range?vs_currency=usd&from=${Math.floor(s / 1000)}&to=${Math.ceil(e / 1000)}`);
      rows = (j.prices ?? []).map((p: number[]) => ({ t: p[0], h: Number(p[1]), l: Number(p[1]) })).filter((r: any) => r.h > 0);
    }
    out.push(...rows);
  }
  const seen = new Set<number>();
  return out.filter(r => !seen.has(r.t) && seen.add(r.t)).sort((a, b) => a.t - b.t);
}
function qaOutcome(path: { t: number; h: number; l: number }[], t0: number, hours: number, level: number, spot: number) {
  const t1 = t0 + hours * 3600e3, win = path.filter(r => r.t - 3600e3 >= t0 - 60e3 && r.t <= t1 + 60e3);   // candles wholly inside the term
  if (win.length < (hours - 1) * 0.8) return null;                       // too many missing hours to score honestly
  if (level > spot) { const m = Math.max(...win.map(r => r.h)); return { touched: m >= level, extreme: m }; }
  const m = Math.min(...win.map(r => r.l)); return { touched: m <= level, extreme: m };
}
async function qaDaily(id: string): Promise<{ t: number; p: number }[]> {
  return cached("qa:d:" + id, 3600e3, async () => {
    const j = await cg(`/coins/${id}/market_chart?vs_currency=usd&days=365&interval=daily`);
    return (j.prices ?? []).map((p: number[]) => ({ t: p[0], p: Number(p[1]) })).filter((x: any) => x.p > 0);
  });
}
async function qaInsert(rows: any[]) {
  for (const r of rows) {
    const k = `${r.asset}|${r.level}|${r.hours}`, dir = r.model === "engine" ? QA_DIR.get(k) ?? null : null; QA_DIR.delete(k);
    await q(`insert into checks (run, model, asset, made_at, spot, level, dist, hours, p, due_at, touched, extreme, resolved_at, p_dir)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) on conflict do nothing`,
    [r.run, r.model, r.asset, new Date(r.madeAt), r.spot, r.level, Math.log(r.level / r.spot), r.hours, r.p, new Date(r.madeAt + r.hours * 3600e3),
     r.touched ?? null, r.extreme ?? null, r.touched == null ? null : new Date(), dir]);
  }
}

let backRunning = false;
const BACK = { total: 0, done: 0, startedAt: null as string | null, finishedAt: null as string | null, errors: 0 };
async function runBacktest() {
  if (backRunning || !pool || !CG_KEY || !ENGINE.url) return; backRunning = true;
  try {
    const day0 = Math.floor(Date.now() / 864e5) * 864e5, now = Date.now();
    const starts = Array.from({ length: Math.floor(QA.backDays / QA.backStep) }, (_, k) => day0 - (k + 1) * QA.backStep * 864e5);
    const have = new Set((await q(`select asset, made_at, level, hours from checks where run = 'back'`))
      .map((r: any) => `${r.asset}|${+new Date(r.made_at)}|${r.hours}|${Number(r.level).toPrecision(8)}`));
    const data = new Map<string, { id: string; daily: { t: number; p: number }[]; path: { t: number; h: number; l: number }[] }>();
    for (const sym of QA.back) {
      try {
        const { id } = await cgCoin(sym);
        const daily = await qaDaily(id);
        const path = await qaPath(id, starts[starts.length - 1] - 3600e3, now);
        data.set(sym, { id, daily, path });
      } catch (e) { BACK.errors++; console.error("qa data", sym, (e as Error)?.message); }
    }
    const tasks: any[] = [];
    for (const t0 of starts) for (const sym of QA.back) for (const hours of [24, 168]) {
      if (t0 + hours * 3600e3 > now - 2 * 3600e3) continue;
      const d = data.get(sym); if (!d) continue;
      const at = d.daily.findIndex(x => Math.abs(x.t - t0) < 2 * 3600e3); if (at < 60) continue;
      const spot = d.daily[at].p, closes = d.daily.slice(0, at + 1).map(x => x.p);
      for (const k of QA.levels[hours]) for (const sgn of [1, -1]) {
        const level = Number((spot * (1 + sgn * k)).toPrecision(8));
        tasks.push({ sym, t0, hours, spot, closes, level, key: `${sym}|${t0}|${hours}|${level.toPrecision(8)}` });
      }
    }
    BACK.total = tasks.length; BACK.done = tasks.filter(t => have.has(t.key)).length; BACK.startedAt = new Date().toISOString(); BACK.finishedAt = null;
    let next = 0;
    const worker = async () => {                       // three in flight: the engine answers in about 2 s, the pace keeps the rate
      while (next < tasks.length) {
        const t = tasks[next++];
        if (have.has(t.key)) continue;
        const o = qaOutcome(data.get(t.sym)!.path, t.t0, t.hours, t.level, t.spot);
        if (!o) { BACK.done++; continue; }
        const p = await qaTouch(t.sym, "open", t.spot, t.level, t.hours, t.closes);
        if (p == null) { BACK.errors++; continue; }
        await qaInsert([{ run: "back", model: "open", asset: t.sym, madeAt: t.t0, spot: t.spot, level: t.level, hours: t.hours, p, touched: o.touched, extreme: o.extreme }]);
        BACK.done++; have.add(t.key);
        if (BACK.done % 250 === 0) cache.delete("quality");
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    BACK.finishedAt = new Date().toISOString(); cache.delete("quality");
  } catch (e) { console.error("backtest", (e as Error)?.message); }
  finally { backRunning = false; }
}

let fwdRunning = false;
async function forwardRound() {
  if (fwdRunning || !pool || !CG_KEY || !ENGINE.url) return; fwdRunning = true;
  try {
    const round = Math.floor(Date.now() / (QA.fwdEveryH * 3600e3)) * QA.fwdEveryH * 3600e3;
    const done = new Set((await q(`select distinct asset || '|' || model k from checks where run = 'fwd' and made_at >= $1`, [new Date(round)])).map((r: any) => r.k));
    const jobs = [...QA.fwdEngine.map(s => [s, "engine"]), ...QA.fwdOpen.map(s => [s, "open"])] as [string, "engine" | "open"][];
    for (const [sym, model] of jobs) {
      if (done.has(`${sym}|${model}`)) continue;
      try {
        const { id } = await cgCoin(sym);
        const px = await cg(`/simple/price?ids=${id}&vs_currencies=usd`);
        const spot = Number(px?.[id]?.usd); if (!(spot > 0)) continue;
        const madeAt = Date.now();
        const closes = model === "open" ? (await qaDaily(id)).map(x => x.p) : undefined;
        if (closes) closes[closes.length - 1] = spot;
        const rows: any[] = [];
        for (const hours of [24, 168]) for (const k of QA.levels[hours]) for (const sgn of [1, -1]) {
          const level = Number((spot * (1 + sgn * k)).toPrecision(8));
          const p = await qaTouch(sym, model, spot, level, hours, closes);
          if (p != null) rows.push({ run: "fwd", model, asset: sym, madeAt, spot, level, hours, p });
        }
        await qaInsert(rows);
      } catch (e) { console.error("qa fwd", sym, model, (e as Error)?.message); }
    }
  } finally { fwdRunning = false; }
  await commitChecks().catch(e => console.error("commit", e?.message));   // on Solana minutes after the round, long before any term ends
}
let resolving = false;
/* Real positions, pre-registered (the method Capped uses on Jupiter): every 6 hours the open Jupiter Perps positions of
   this week's top traders are read, the engine prices the chance each one's liquidation price is touched within 24 hours,
   and the odds go on Solana with the other checks. A day later CoinGecko's hourly path says whether it was touched. These
   are real traders' real leverage, not a grid of levels we chose. Raw odds are logged, as for every check. */
let posRunning = false;
async function positionRound() {
  if (!pool || posRunning || !CG_KEY) return;
  posRunning = true;
  try {
    const made = new Date(), due = new Date(+made + 24 * 3600e3);
    // the watched wallets' latest snapshot (Halley Watch), BTC first: that is where the engine has the most to say
    const ps = await q(`select id, wallet, coin, mark, liq_price from pos_snapshots where made_at = (select max(made_at) from pos_snapshots) and mark > 0 and liq_price > 0
      order by (coin = 'BTC') desc, size_usd desc nulls last limit 150`);
    const wallets = new Set(ps.map((p: any) => p.wallet));
    let n = 0;
    for (const p of ps) {
      const spot = Number(p.mark), level = Number(p.liq_price), sym = String(p.coin).toUpperCase();
      if (Math.abs(Math.log(level / spot)) > 0.5) continue;
      const pr = await qaTouch(sym, "engine", spot, level, 24).catch(() => null);
      if (pr == null) continue;
      const dk = `${sym}|${level}|24`, pd = QA_DIR.get(dk) ?? null; QA_DIR.delete(dk);
      // the snapshot keeps the id of its check, so the public ledger can show which Solana commit holds the odds
      let [ck] = await q(`insert into checks (run, model, asset, made_at, spot, level, dist, hours, p, due_at, p_dir) values ('pos','engine',$1,$2,$3,$4,$5,24,$6,$7,$8) on conflict do nothing returning id`,
        [sym, made, spot, level, level / spot - 1, pr, due, pd]);
      ck ??= (await q(`select id from checks where run = 'pos' and model = 'engine' and asset = $1 and made_at = $2 and level = $3 and hours = 24`, [sym, made, level]))[0];
      await q(`update pos_snapshots set p24 = $2, check_id = $3 where id = $1`, [p.id, pr, ck?.id ?? null]);
      n++;
    }
    console.log("pos round", wallets.size, "wallets", n, "positions");
  } finally { posRunning = false; }
  await commitChecks().catch(e => console.error("commit", e?.message));
}
setTimeout(() => positionRound().catch(e => console.error("pos", e?.message)), 20 * 60e3);   // after the first Watch snapshot
setInterval(() => positionRound().catch(e => console.error("pos", e?.message)), 6 * 3600e3);
async function resolveChecks() {
  if (resolving || !pool || !CG_KEY) return; resolving = true;
  try {
    const due = await q(`select * from checks where run in ('fwd','pos') and touched is null and due_at < now() - interval '90 minutes' order by due_at limit 600`);
    const byAsset = new Map<string, any[]>();
    for (const r of due) (byAsset.get(r.asset) ?? byAsset.set(r.asset, []).get(r.asset)!).push(r);
    for (const [sym, rows] of byAsset) {
      try {
        const { id } = await cgCoin(sym);
        const from = Math.min(...rows.map(r => +new Date(r.made_at))) - 3600e3, to = Math.max(...rows.map(r => +new Date(r.due_at))) + 3600e3;
        const path = await qaPath(id, from, to);
        for (const r of rows) {
          const o = qaOutcome(path, +new Date(r.made_at), r.hours, r.level, r.spot);
          if (o) await q(`update checks set touched = $2, extreme = $3, resolved_at = now() where id = $1`, [r.id, o.touched, o.extreme]);
          else if (Date.now() - +new Date(r.due_at) > 3 * 864e5) await q(`delete from checks where id = $1`, [r.id]);   // data never came: drop, do not guess
        }
      } catch (e) { console.error("qa resolve", sym, (e as Error)?.message); }
    }
    if (due.length) cache.delete("quality");
  } finally { resolving = false; }
}

/* scoring */
const QBINS = [0, .02, .05, .10, .20, .35, .50, .70, 1.0001];
function wilson(k: number, n: number, z = 1.645) {
  if (!n) return [0, 1];
  const p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
function score(rows: any[]) {
  const n = rows.length;
  if (!n) return null;
  const y = (r: any) => r.touched ? 1 : 0;
  // reference: always say the share that happened for the same term and distance (no model at all)
  const base = new Map<string, { n: number; k: number }>();
  // by term and distance only: the reference must not know which way the market went
  const bk = (r: any) => `${r.hours}|${Math.round(Math.abs(r.dist) * 100)}`;
  for (const r of rows) { const b = base.get(bk(r)) ?? { n: 0, k: 0 }; b.n++; b.k += y(r); base.set(bk(r), b); }
  let brier = 0, ref = 0, sp = 0, hits = 0;
  for (const r of rows) { const b = base.get(bk(r))!, br = b.k / b.n; brier += (r.p - y(r)) ** 2; ref += (br - y(r)) ** 2; sp += r.p; hits += y(r); }
  const bins = QBINS.slice(0, -1).map((lo, i) => {
    const hi = QBINS[i + 1], rs = rows.filter(r => r.p >= lo && r.p < hi);
    const k = rs.reduce((s, r) => s + y(r), 0), m = rs.length ? rs.reduce((s, r) => s + r.p, 0) / rs.length : null;
    const [wl, wh] = wilson(k, rs.length);
    return { from: lo, to: Math.min(1, hi), n: rs.length, said: m, happened: rs.length ? k / rs.length : null, lo: wl, hi: wh,
      verdict: !rs.length || rs.length < 15 ? "few" : m! > wh ? "overstates" : m! < wl ? "understates" : "in_line" };
  });
  return { n, said: sp / n, happened: hits / n, brier: brier / n, refBrier: ref / n, skill: ref ? 1 - brier / ref : null, bins };
}

/* ---------------- recalibration: the odds as the record says they should be ----------------
   Platt scaling, p' = 1 / (1 + exp(-(a + b·logit p))), fit by logistic regression on checks that already ended.
   Each model is fit on earlier checks and scored on later ones it never saw (open model: fit on the replay of history,
   scored on the live test; engine: fit on the first 60% of its live checks by time, scored on the rest). It is used
   for prices only when it beats the raw odds on those later checks. The checks themselves always log the raw odds. */
const RECAL: Record<"engine" | "open", any> = { engine: null, open: null };
/* keep me covered: renew each kept policy in its last 15 minutes */
let keeping = false;
async function keepTick() {
  if (keeping || !pool) return; keeping = true;
  try {
    const rows = await q(`select r.*, m.end_at, m.strike, m.spot, m.dir from cover_renewals r join markets m on m.pda = r.pda
      where r.active and m.end_at < now() + interval '15 minutes' order by m.end_at limit 10`);
    for (const r of rows) {
      const stop = async (note: string, html: string) => {
        await q(`update cover_renewals set active = false, note = $2, updated_at = now() where id = $1`, [r.id, note]);
        await alertOwner(r.owner, "cover", html).catch(() => {});
      };
      try {
        const al = await chain.allowance(r.owner);
        if (al.delegated < r.amount - 1e-6) { await stop("allowance_gone", `<b>Keep me covered stopped</b> on ${hx(r.symbol)}: the approved budget is spent or was revoked.`); continue; }
        if (al.balance < r.amount - 1e-6) { await stop("no_funds", `<b>Keep me covered stopped</b> on ${hx(r.symbol)}: not enough mUSDC in the wallet for the next term.`); continue; }
        // the new line: the position's liquidation price now; without a wallet on file, the same distance as before
        let barrier: number | null = null, mark: number | undefined;
        if (r.wallet && r.coin) {
          const live = (await report(r.wallet).catch(() => null))?.positions?.find((x: any) => String(x.coin).toUpperCase() === String(r.coin).toUpperCase() && x.side === r.side && (!r.venue || x.venue === r.venue));
          if (!live) { await stop("position_closed", `<b>Keep me covered stopped</b>: the ${hx(r.coin)} ${hx(r.side)} position is closed. Nothing more is spent.`); continue; }
          barrier = Number(live.liquidation?.price ?? live.liquidationPrice); mark = Number(live.mark) || undefined;
        }
        const a = await assetInfo(r.asset);
        if (!(barrier! > 0)) barrier = a.price * Number(r.strike) / Number(r.spot);
        const m2: any = await openPolicy(r.owner, { asset: r.asset, hours: r.hours, barrier, mark, position: r.wallet ? { wallet: r.wallet, coin: r.coin, side: r.side, venue: r.venue } : undefined });
        const got = await chain.renewBuy(r.owner, m2.pda, r.amount);
        await q(`insert into trades (pda, wallet, action, amount, shares, tx) values ($1,$2,'buyYes',$3,$4,$5) on conflict do nothing`, [m2.pda, r.owner, r.amount, got.yes, got.pullSig]);
        await q(`update cover_renewals set pda = $2, times_left = times_left - 1, renewals = renewals + 1, last_tx = $3, active = times_left - 1 > 0, note = null, updated_at = now() where id = $1`, [r.id, m2.pda, got.sendSig]);
        await alertOwner(r.owner, "cover", `<b>Cover renewed</b> on ${hx(r.symbol)}: ${r.amount.toFixed(2)} mUSDC bought ${got.yes.toFixed(2)} YES that pays if ${hx(r.symbol)} touches ${px(Number(m2.strike ?? barrier))} in the next ${r.hours} h. ${r.times_left - 1 > 0 ? `${r.times_left - 1} renewal${r.times_left - 1 > 1 ? "s" : ""} left.` : "That was the last one in the budget."}`).catch(() => {});
        console.log("keep renewed", r.id, m2.pda, got.yes);
      } catch (e: any) {
        console.error("keep", r.id, String(e?.message ?? e).slice(0, 200));
        if (/insufficient|0x1\b|owner does not match|delegate/i.test(String(e?.message))) await stop("failed", `<b>Keep me covered stopped</b> on ${hx(r.symbol)}: the renewal could not be paid from the wallet.`);
      }
    }
  } finally { keeping = false; }
}
setInterval(() => keepTick().catch(e => console.error("keep", e?.message)), 5 * 60e3);

/* live example wallets (positions open right now), refreshed every 8 minutes so no visitor waits for the scan */
let EXAMPLES: any = null;
async function examplesScan() {
  const all = await venues.examples(), live: any[] = [];
  for (const w of all) { if (live.length >= 4) break; const r = await venues.positionsOf(w.address).catch(() => null); if (r?.positions.length) live.push({ ...w, n: r.positions.length }); }
  return { wallets: live, at: new Date().toISOString() };
}
const examplesTick = () => examplesScan().then(r => { if (r.wallets.length) EXAMPLES = r; }).catch(e => console.error("examples", e?.message));
setTimeout(examplesTick, 30e3);
setInterval(examplesTick, 8 * 60e3);

/* ---------------- Phoenix liquidation autopsy ----------------
   For each recent Phoenix liquidation, the odds Halley had already put on record for that price: the live forecast made
   in the day before, for a level between the price then and the liquidation price, whose term covers the liquidation.
   Every such forecast was hashed into a memo and sealed by the program before its term ended, so the odds are not
   hindsight. Liquidations within 30 minutes of each other are one event (cascades fill at many prices). */
/* Phoenix daily digest: the last 24 hours of Phoenix liquidations, with what Halley said before each. In the bot as
   /phoenix (and "/phoenix daily" for a morning message), at /api/phoenix/digest, and as a ready text for X. */
const PHX_COINS = ["SOL", "BTC", "ETH"];
async function phoenixDigest() {
  const since = Date.now() - 24 * 3600e3, events: any[] = [];
  for (const c of PHX_COINS) {
    const a: any = await cached("phxaut:" + c, 600e3, () => phoenixAutopsy(c)).catch(() => null);
    for (const e of a?.events ?? []) if (Date.parse(e.at) >= since) events.push(e);
  }
  events.sort((x, y) => y.notional - x.notional);
  const total = events.reduce((s, e) => s + e.notional, 0), longs = events.filter(e => e.side === "long"), called = events.filter(e => e.halley && e.halley.p >= 0.3);
  const usd = (v: number) => v >= 1e6 ? "$" + (v / 1e6).toFixed(2) + "M" : v >= 1e3 ? "$" + (v / 1e3).toFixed(1) + "K" : "$" + v.toFixed(0);
  const top = events[0];
  const x = events.length
    ? `Last 24h on @PhoenixTrade: ${events.length} liquidation event${events.length > 1 ? "s" : ""}, ${usd(total)} closed (${longs.length} long, ${events.length - longs.length} short).\n\n`
      + (top ? `Biggest: ${usd(top.notional)} ${top.coin} ${top.side} at ${fmtStrike(top.price)}.${top.halley ? ` ${top.halley.beforeH.toFixed(1)}h before, Halley put a move to ${fmtStrike(top.halley.level)} at ${(top.halley.p * 100).toFixed(0)}% (its nearest published level).` : ""}\n\n` : "")
      + `Every one, with its tx: halley.live/judge #Solana`
    : "";
  return { venue: "phoenix", hours: 24, coins: PHX_COINS, events: events.length, notional: total, longs: longs.length, shorts: events.length - longs.length,
    calledAbove30: called.length, biggest: top ?? null, list: events.slice(0, 10), xText: x, at: new Date().toISOString() };
}
function digestHtml(d: any) {
  if (!d.events) return "<b>Phoenix, last 24 hours</b>\nNo liquidations on SOL, BTC or ETH. Quiet day.";
  const usd = (v: number) => v >= 1e3 ? "$" + (v / 1e3).toFixed(1) + "K" : "$" + v.toFixed(0);
  return `<b>Phoenix, last 24 hours</b>\n${d.events} liquidation event${d.events > 1 ? "s" : ""}, ${usd(d.notional)} closed: ${d.longs} long, ${d.shorts} short.\n\n`
    + d.list.slice(0, 5).map((e: any) => `• ${hx(e.coin)} ${e.side} ${usd(e.notional)} at ${fmtStrike(e.price)}${e.halley ? `, Halley put a move to ${fmtStrike(e.halley.level)} at ${(e.halley.p * 100).toFixed(0)}% ${e.halley.beforeH.toFixed(1)}h before` : ""}`).join("\n")
    + `\n\nEvery event with its tx: ${SITE()}/judge#autopsy`;
}
let digestDay = "";
async function digestTick() {
  if (!pool || !TG) return;
  const now = new Date(), day = now.toISOString().slice(0, 10);
  if (now.getUTCHours() !== 8 || digestDay === day) return;
  digestDay = day;
  const d = await phoenixDigest().catch(() => null); if (!d) return;
  const rows = await q(`select user_id from tg_users where (settings->>'phoenixDaily')::boolean is true`).catch(() => []);
  for (const r of rows) { await tg("sendMessage", { chat_id: r.user_id, parse_mode: "HTML", disable_web_page_preview: true, text: digestHtml(d) }).catch(() => {}); await new Promise(z => setTimeout(z, 100)); }
  if (d.xText) console.log("phoenix digest for X:", JSON.stringify(d.xText));
}
setInterval(() => digestTick().catch(e => console.error("digest", e?.message)), 10 * 60e3);
async function phoenixAutopsy(sym: string) {
  const list = await venues.phoenixLiquidations(sym, 3);
  const events: any[] = [];
  for (const l of list) {
    const t = Date.parse(l.time), e = events.find(x => Math.abs(x.t - t) < 30 * 60e3);
    if (e) { e.fills++; e.notional += l.notional; e.qty += l.qty; if (l.notional > e.top.notional) e.top = l; e.low = Math.min(e.low, l.price); e.high = Math.max(e.high, l.price); }
    else events.push({ t, fills: 1, notional: l.notional, qty: l.qty, top: l, low: l.price, high: l.price });
  }
  const out = [];
  for (const e of events.slice(0, 8)) {
    const at = new Date(e.t);
    // which way the price went: compare with Halley's last forecast spot before the event
    const [ref] = await q(`select spot from checks where asset = $1 and run in ('fwd','pos') and made_at <= $2 order by made_at desc limit 1`, [sym, at]).catch(() => []);
    const spot = ref ? Number(ref.spot) : null;
    const down = spot == null ? true : e.top.price < spot;
    const P = down ? e.low : e.high;
    const [c] = await q(`select id, run, model, made_at, spot, level, hours, p, due_at, touched from checks
      where asset = $1 and run in ('fwd','pos') and made_at between $2::timestamptz - interval '24 hours' and $2 and due_at >= $2
        and ${down ? "level < spot and level >= $3" : "level > spot and level <= $3"}
      order by abs(level - $3) / $3 asc, made_at desc limit 1`, [sym, at, P]).catch(() => []);
    let seal = null;
    if (c) {
      const [cm] = await q(`select id, tx, seal_index, seal_tx from commits where kind = 'checks' and tx is not null and $1 between first_id and last_id order by id limit 1`, [c.id]).catch(() => []);
      if (cm) seal = { commit: cm.id, memoTx: cm.tx, sealIndex: cm.seal_index != null ? Number(cm.seal_index) : null, sealTx: cm.seal_tx ?? null };
    }
    out.push({ at: at.toISOString(), coin: sym, side: down ? "long" : "short", fills: e.fills, qty: e.qty, notional: e.notional, price: P, tx: e.top.sig,
      halley: c ? { checkId: Number(c.id), model: c.model, madeAt: c.made_at, spot: Number(c.spot), level: Number(c.level), hours: c.hours, p: Number(c.p),
        beforeH: (e.t - +new Date(c.made_at)) / 3600e3, scored: c.touched, seal } : null });
  }
  return { venue: "phoenix", coin: sym, events: out, note: "odds are Halley's live forecasts made before each liquidation, for a level the price crossed on the way; each sits in a sealed batch", at: new Date().toISOString() };
}

/* ---------------- pre-registered forecasts: every live check is hashed onto Solana before its term ends ----------------
   Once an hour the new live checks (both models) are written one per line in a fixed format, hashed with SHA-256, and
   the hash goes into a memo transaction from the treasury. /api/commits/<id> gives back the exact lines: hash them
   and compare with the memo on Solscan. The block time is before the first check could be scored, so the odds were on
   record before anyone knew the outcome. */
/** Merkle root over SHA-256 of each line; an odd node is paired with itself. One line can be proven with its path. */
function merkleRoot(lines: string[]): Buffer {
  let level = lines.map(l => createHash("sha256").update(l).digest());
  if (!level.length) return Buffer.alloc(32);
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(createHash("sha256").update(Buffer.concat([level[i], level[i + 1] ?? level[i]])).digest());
    level = next;
  }
  return level[0];
}
const commitLine = (r: any) => [r.id, r.model, r.asset, new Date(r.made_at).toISOString(), r.spot, r.level, r.hours, r.p, new Date(r.due_at).toISOString()].join("|");
let commitBusy = false;
async function commitChecks() {
  if (!pool || commitBusy) return;
  commitBusy = true;
  try {
    const [{ last }] = await q(`select coalesce(max(last_id), 0)::bigint last from commits where tx is not null`);
    // only fresh checks: made in the last two hours, so no part of their term had played out when the hash was sent
    const cut = new Date();
    const rows = await q(`select id, model, asset, made_at, spot, level, hours, p, due_at from checks where run in ('fwd','pos') and id > $1 and made_at > $2::timestamptz - interval '2 hours' order by id limit 5000`, [last, cut]);
    if (!rows.length) return;
    const lines = rows.map(commitLine).join("\n"), hash = createHash("sha256").update(lines).digest("hex");
    const firstId = rows[0].id, lastId = rows[rows.length - 1].id, firstDue = rows.reduce((m: any, r: any) => r.due_at < m ? r.due_at : m, rows[0].due_at);
    const text = `halley checks v1 ${firstId}-${lastId} n=${rows.length} sha256=${hash}`;
    const tx = await chain.memo(text);
    const [c] = await q(`insert into commits (at, kind, first_id, last_id, n, hash, tx, first_due) values ($7,'checks',$1,$2,$3,$4,$5,$6) returning id`, [firstId, lastId, rows.length, hash, tx, firstDue, cut]);
    cache.delete("commits");
    console.log("commit", text, tx);
    // the same batch sealed by Halley's own program: a numbered Seal account holding the Merkle root of the lines
    try {
      const cfg: any = await guard.config();
      if (cfg && !cfg.paused) {
        const root = merkleRoot(rows.map(commitLine));
        const ts = rows.map((r: any) => Math.floor(+new Date(r.made_at) / 1000));
        const sealTx = await guard.sealOdds(cfg.seals, root, rows.length, Math.min(...ts), Math.max(...ts));
        await q(`update commits set seal_index = $2, seal_root = $3, seal_tx = $4 where id = $1`, [c.id, cfg.seals, root.toString("hex"), sealTx]);
        console.log("sealed", cfg.seals, sealTx);
      }
    } catch (e) { console.error("seal", String((e as Error)?.message ?? e).slice(0, 200)); }
  } finally { commitBusy = false; }
}
setTimeout(() => commitChecks().catch(e => console.error("commit", e?.message)), 90e3);
setInterval(() => commitChecks().catch(e => console.error("commit", e?.message)), 3600e3);
async function commitsApi(path: string) {
  const m = /^\/api\/commits\/(\d+)$/.exec(path);
  if (m) {
    const [c] = await q(`select * from commits where id = $1`, [Number(m[1])]);
    if (!c) throw new HttpError(404, "not_found");
    const rows = (await q(`select id, model, asset, made_at, spot, level, hours, p, due_at from checks where run in ('fwd','pos') and id between $1 and $2 order by id`, [c.first_id, c.last_id]))
      .filter((r: any) => c.kind === "late" ? new Date(r.due_at) > new Date(c.at) : new Date(r.made_at).getTime() > new Date(c.at).getTime() - 2 * 3600e3);
    const lines = rows.map(commitLine).join("\n");
    return { id: c.id, at: c.at, tx: c.tx, kind: c.kind, note: c.kind === "late" ? "first test batch: it held checks made days earlier, so it does not count as pre-registered" : undefined, memo: `halley checks v1 ${c.first_id}-${c.last_id} n=${c.n} sha256=${c.hash}`, hash: c.hash,
      recomputed: createHash("sha256").update(lines).digest("hex"),
      seal: c.seal_tx ? { program: guard.programId()?.toBase58() ?? null, index: Number(c.seal_index), root: c.seal_root, tx: c.seal_tx,
        recomputedRoot: merkleRoot(rows.map(commitLine)).toString("hex"), rule: "leaf = SHA-256(line); parent = SHA-256(left || right); an odd node pairs with itself" } : null, format: "id|model|asset|made_at|spot|level|hours|p|due_at, one line per check, joined by \\n, SHA-256 hex",
      lines };
  }
  return cached("commits", 60e3, async () => {
    const rows = await q(`select id, at, n, first_id, last_id, hash, tx, first_due, seal_index, seal_tx from commits where tx is not null and kind = 'checks' order by id desc limit 50`);
    const [{ n, c }] = await q(`select coalesce(sum(n),0)::int n, count(*)::int c from commits where tx is not null and kind = 'checks'`);
    return { checks: n, commits: c, treasury: chain.treasury(), list: rows };
  });
}
async function recalFit() {
  if (!pool) return;
  const rows = (await q(`select run, model, made_at, due_at, dist, hours, p, touched from checks where touched is not null order by made_at`))
    .map((r: any) => ({ ...r, p: Number(r.p), dist: Number(r.dist), made_at: new Date(r.made_at).toISOString(), due_at: new Date(r.due_at).toISOString() }));
  const out: any = {};
  const backOpen = rows.filter(r => r.run === "back" && r.model === "open"), fwdOpen = rows.filter(r => r.run === "fwd" && r.model === "open");
  if (backOpen.length > 500 && fwdOpen.length > 100) out.open = { fitOn: "replay of history", testOn: "live test", ...recalScore(backOpen, fwdOpen),
    use: fitPlatt([...backOpen, ...fwdOpen].map(r => ({ p: r.p, y: r.touched ? 1 : 0 }))) };
  const fwdEng = rows.filter(r => r.run === "fwd" && r.model === "engine");
  if (fwdEng.length > 150) {
    const cut = fwdEng[Math.floor(fwdEng.length * 0.6)].made_at;
    out.engine = { fitOn: "first 60% of live checks", testOn: "last 40%, never seen", ...recalScore(fwdEng.filter(r => r.made_at < cut), fwdEng.filter(r => r.made_at >= cut)),
      use: fitPlatt(fwdEng.map(r => ({ p: r.p, y: r.touched ? 1 : 0 }))) };
  }
  // real positions (run 'pos'): the same Platt test on the engine's 24-hour odds for open perp positions. Declared
  // 14.12.2026: used for position odds only once the test half spans 20+ rounds and the 95% range of the gain stays below zero.
  const posEng = rows.filter(r => r.run === "pos" && r.model === "engine");
  if (posEng.length >= 300) {
    const cut = posEng[Math.floor(posEng.length * 0.6)].made_at, test = posEng.filter(r => r.made_at >= cut);
    const sc = recalScore(posEng.filter(r => r.made_at < cut), test), rounds = new Set(test.map(r => String(r.made_at).slice(0, 13))).size;
    RECAL_POS = { fitOn: "first 60% of position checks", testOn: "last 40%, never seen", ...sc, k: undefined, rounds,
      on: rounds >= 20 && sc.diffHi != null && sc.diffHi < 0 && sc.brierCal < sc.brierRaw, use: fitPlatt(posEng.map(r => ({ p: r.p, y: r.touched ? 1 : 0 }))), rule: POS_RULE };
  }
  // history anchor: the long-run touch rate by term and signed distance, fit only on replay checks that closed before the
  // first live check (so no live outcome leaks in), then mixed 50/50 with the model. The weight is fixed, not fit.
  const liveStart = rows.find(r => r.run === "fwd")?.made_at;
  const hist = liveStart ? backOpen.filter(r => r.due_at < liveStart) : [];
  HIST = hist.length > 2000 ? { w: fitLogit(hist.map(r => ({ x: histFeats(r.dist, r.hours), y: r.touched ? 1 : 0 }))), n: hist.length, until: liveStart } : null;
  if (HIST) for (const m of ["engine", "open"] as const) {
    const live = m === "engine" ? fwdEng : fwdOpen, s = out[m];
    if (!s || live.length < 150) continue;
    Object.assign(s, anchorScore(live));
  }
  const pools: any = { engine: fwdEng, open: [...backOpen, ...fwdOpen] };
  for (const m of ["engine", "open"] as const) {
    const s = out[m]; if (!s) { RECAL[m] = null; continue; }
    // whichever wins on checks it never saw: Platt scaling or the blend with the base rate; neither if raw wins
    const platt = s.brierCal < s.brierRaw && Math.abs(s.use.b) < 10, blend = s.brierBlend < s.brierRaw && s.w < 1;
    s.mode = platt && blend ? (s.brierBlend < s.brierCal ? "blend" : "platt") : blend ? "blend" : platt ? "platt" : null;
    // the anchor wins outright only when its gain over raw holds across resampled rounds (95% range below zero)
    // (scored on all live checks, against the raw odds on the same checks; the other methods were scored on their own held-out part)
    if (s.brierAnchor != null && s.anchorHi < 0) s.mode = "anchor";
    s.on = Boolean(s.mode);
    if (s.mode === "blend") s.base = baseTable(pools[m]);
    RECAL[m] = s;
  }
  RECAL_AT = new Date().toISOString();
  cache.delete("quality");
  console.log("recal", JSON.stringify(Object.fromEntries(Object.entries(out).map(([m, s]: any) => [m, { on: s.on, mode: s.mode, raw: s.brierRaw.toFixed(4), cal: s.brierCal.toFixed(4), blend: s.brierBlend.toFixed(4), w: s.w, ref: s.brierRef.toFixed(4),
    anchor: s.brierAnchorRaw != null ? `${s.brierAnchorRaw.toFixed(4)}->${s.brierAnchor.toFixed(4)} [${s.anchorLo?.toFixed(4)},${s.anchorHi?.toFixed(4)}] n=${s.anchorN}` : null }]))));
}
let RECAL_AT: string | null = null;
let RECAL_POS: any = null;
const POS_RULE = "Declared 14.12.2026: position odds are recalibrated only when, on position checks it never saw, the fit beats the raw odds across at least 20 rounds with the 95% interval of the gain below zero.";
const recalOn = (m: "engine" | "open") => RECAL[m]?.mode === "platt" ? RECAL[m].use as Platt : null;
/* ---- history anchor ---- */
let HIST: { w: number[]; n: number; until: string } | null = null;
/** Features of the long-run touch rate: distance scaled by sqrt(term), its square, and the side (down moves have fatter tails). */
function histFeats(dist: number, hours: number) { const sc = Math.abs(dist) / Math.sqrt(hours / 24), dn = dist < 0 ? 1 : 0; return [1, sc, sc * sc, dn, dn * sc]; }
function fitLogit(rows: { x: number[]; y: number }[], lam = 1) {
  const k = rows[0].x.length; let w = new Array(k).fill(0);
  for (let it = 0; it < 50; it++) {
    const g = new Array(k).fill(0), H = Array.from({ length: k }, () => new Array(k).fill(0));
    for (const r of rows) { const qv = sigm(r.x.reduce((t, v, i) => t + v * w[i], 0)), e = qv - r.y, v = qv * (1 - qv); for (let i = 0; i < k; i++) { g[i] += e * r.x[i]; for (let j = 0; j < k; j++) H[i][j] += v * r.x[i] * r.x[j]; } }
    for (let i = 0; i < k; i++) { g[i] += lam * w[i]; H[i][i] += lam; }
    const M = H.map((row, i) => [...row, g[i]]);
    for (let c = 0; c < k; c++) {
      let pv = c; for (let r = c + 1; r < k; r++) if (Math.abs(M[r][c]) > Math.abs(M[pv][c])) pv = r;
      [M[c], M[pv]] = [M[pv], M[c]];
      for (let r = 0; r < k; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let cc = c; cc <= k; cc++) M[r][cc] -= f * M[c][cc]; }
    }
    w = w.map((x, i) => x - M[i][k] / M[i][i]);
  }
  return w;
}
const histRate = (dist: number, hours: number) => HIST ? sigm(histFeats(dist, hours).reduce((t, v, i) => t + v * HIST!.w[i], 0)) : null;
const anchored = (p: number, dist: number, hours: number) => { const b = histRate(dist, hours); return b == null ? p : clampP(0.5 * p + 0.5 * b); };
/** Anchor vs raw on live checks the anchor never saw, with a 95% range resampling whole rounds. */
function anchorScore(live: any[]) {
  const y = (r: any) => r.touched ? 1 : 0;
  const d = live.map(r => ({ g: r.made_at.slice(0, 13), raw: (r.p - y(r)) ** 2, an: (anchored(r.p, r.dist, r.hours) - y(r)) ** 2 }));
  const groups = [...new Set(d.map(e => e.g))].map(g => d.filter(e => e.g === g));
  const diffs: number[] = []; let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 1000; i++) { const pick = groups.map(() => groups[Math.floor(rnd() * groups.length)]).flat(); diffs.push(pick.reduce((t, e) => t + e.an - e.raw, 0) / pick.length); }
  diffs.sort((a, b) => a - b);
  return { brierAnchorRaw: d.reduce((t, e) => t + e.raw, 0) / d.length, brierAnchor: d.reduce((t, e) => t + e.an, 0) / d.length, anchorN: d.length, anchorRounds: groups.length,
    anchorLo: diffs[25], anchorHi: diffs[975], anchorHistN: HIST?.n, anchorHistUntil: HIST?.until };
}
/** Base rate of touches by term and distance (1% steps), from scored checks. */
function baseTable(rows: any[]) {
  const t: Record<string, { n: number; k: number }> = {};
  for (const r of rows) { const key = `${r.hours}|${Math.round(Math.abs(r.dist) * 100)}`; const b = t[key] ?? (t[key] = { n: 0, k: 0 }); b.n++; b.k += r.touched ? 1 : 0; }
  return t;
}
/** Blend mode: the model's odds pulled toward the base rate of the nearest term and distance on record. */
function blendOf(m: "engine" | "open", p: number, dist: number, hours: number) {
  const s = RECAL[m]; if (s?.mode !== "blend" || !s.base) return null;
  const terms = [...new Set(Object.keys(s.base).map(k => Number(k.split("|")[0])))];
  if (!terms.length) return null;
  const h = terms.reduce((x, y) => Math.abs(Math.log(y / hours)) < Math.abs(Math.log(x / hours)) ? y : x);
  const d = Math.round(Math.abs(dist) * 100);
  for (let off = 0; off <= 3; off++) for (const dd of [d - off, d + off]) {
    const b = s.base[`${h}|${dd}`];
    if (b && b.n >= 10) return clampP(s.w * p + (1 - s.w) * (b.k + 0.5) / (b.n + 1));
  }
  return null;
}
setTimeout(() => recalFit().catch(e => console.error("recal", e?.message)), 20e3);
setInterval(() => recalFit().catch(e => console.error("recal", e?.message)), 6 * 3600e3);

const DIR_RULE = "Declared 11.12.2026: switch only if, on 200 or more scored checks, the arm with the engine's view on direction has the lower Brier score and the 95% interval of the paired difference stays below zero.";
/* does a high number mean something: real traders' liquidation levels split by what Halley said a day before, and AUC
   (the chance a position that did get liquidated had been given higher odds than one that did not; 0.5 = no information) */
function separation(rs: any[]) {
  if (rs.length < 20) return null;
  const groups = [[0, 0.05], [0.05, 0.3], [0.3, 1.01]].map(([lo, hi]) => {
    const g = rs.filter(r => r.p >= lo && r.p < hi), n = g.length, t = g.filter(r => r.touched).length;
    return { from: lo, to: Math.min(hi, 1), n, said: n ? g.reduce((a, r) => a + r.p, 0) / n : null, happened: n ? t / n : null };
  });
  const pos = rs.filter(r => r.touched).map(r => r.p), neg = rs.filter(r => !r.touched).map(r => r.p);
  let w = 0; for (const a of pos) for (const b of neg) w += a > b ? 1 : a === b ? 0.5 : 0;
  const base = pos.length / rs.length, hi = groups[2], lo = groups[0];
  return { n: rs.length, touched: pos.length, base, groups, auc: pos.length && neg.length ? w / (pos.length * neg.length) : null,
    lift: hi.happened != null && base > 0 ? hi.happened / base : null, ratioHiLo: hi.happened && lo.happened ? hi.happened / lo.happened : null };
}
async function quality() {
  const rows = (await q(`select run, model, asset, made_at, spot, level, dist, hours, p, touched, extreme, p_dir from checks where touched is not null`))
    .map((r: any) => ({ ...r, p: Number(r.p), dist: Number(r.dist), level: Number(r.level), spot: Number(r.spot), extreme: Number(r.extreme), p_dir: r.p_dir == null ? null : Number(r.p_dir) }));
  // second arm: the same checks with the engine's view on direction applied. Rule declared 11.12.2026, before any result:
  // the product switches to it only when, on 200+ scored checks, its Brier score is lower and the 95% interval of the
  // paired difference stays below zero.
  const dirRows = rows.filter(r => r.model === "engine" && r.p_dir != null);
  const dirArm = (() => {
    const n = dirRows.length; if (!n) return { n: 0, rule: DIR_RULE };
    const d = dirRows.map(r => { const y = r.touched ? 1 : 0; return (r.p_dir - y) ** 2 - (r.p - y) ** 2; });
    const m = d.reduce((a, b) => a + b, 0) / n, sd = Math.sqrt(d.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, n - 1)), se = sd / Math.sqrt(n);
    const brier = (f: (r: any) => number) => dirRows.reduce((a, r) => a + (f(r) - (r.touched ? 1 : 0)) ** 2, 0) / n;
    return { n, brierRaw: brier(r => r.p), brierDirection: brier(r => r.p_dir), diff: m, ci95: [m - 1.96 * se, m + 1.96 * se], switch: n >= 200 && m + 1.96 * se < 0, rule: DIR_RULE };
  })();
  const [pend] = await q(`select count(*)::int n, min(made_at) first, min(due_at) filter (where touched is null) next from checks where run = 'fwd'`);
  const group = (run: string, model: string) => {
    const rs = rows.filter(r => r.run === run && r.model === model);
    if (!rs.length) return null;
    const cut = (f: (r: any) => boolean) => score(rs.filter(f));
    const assets = [...new Set(rs.map(r => r.asset))].map(a => ({ asset: a, ...score(rs.filter(r => r.asset === a))!, bins: undefined }))
      .sort((a, b) => b.n - a.n);
    const miss = (r: any) => ({ asset: r.asset, at: r.made_at, hours: r.hours, spot: r.spot, level: r.level, p: r.p, touched: r.touched, extreme: r.extreme });
    return {
      all: score(rs),
      slices: [
        { key: "24h, level above", ...cut(r => r.hours === 24 && r.dist > 0) }, { key: "24h, level below", ...cut(r => r.hours === 24 && r.dist < 0) },
        { key: "7d, level above", ...cut(r => r.hours === 168 && r.dist > 0) }, { key: "7d, level below", ...cut(r => r.hours === 168 && r.dist < 0) },
      ].map(s => ({ ...s, bins: undefined })),
      assets,
      surprises: rs.filter(r => r.touched && r.p < 0.03).sort((a, b) => a.p - b.p).slice(0, 6).map(miss),
      noShows: rs.filter(r => !r.touched && r.p > 0.6).sort((a, b) => b.p - a.p).slice(0, 6).map(miss),
      span: { from: rs.reduce((m, r) => r.made_at < m ? r.made_at : m, rs[0].made_at), to: rs.reduce((m, r) => r.made_at > m ? r.made_at : m, rs[0].made_at) },
    };
  };
  return {
    back: { open: group("back", "open"), progress: { ...BACK, running: backRunning } },
    fwd: { engine: group("fwd", "engine"), open: group("fwd", "open"), pos: group("pos", "engine"),
      posLogged: await q(`select count(*)::int n, min(made_at) first, min(due_at) filter (where touched is null) next from checks where run = 'pos'`).then(r => r[0]).catch(() => null), logged: pend?.n ?? 0, since: pend?.first ?? null, nextDue: pend?.next ?? null },
    method: { levels: QA.levels, every: `${QA.fwdEveryH}h`, back: QA.back, fwdEngine: QA.fwdEngine, fwdOpen: QA.fwdOpen },
    commits: await q(`select count(*)::int c, coalesce(sum(n),0)::int n, max(id) last, (array_agg(tx order by id desc))[1] tx, count(seal_tx)::int sealed, (array_agg(seal_tx order by id desc) filter (where seal_tx is not null))[1] seal_tx from commits where tx is not null and kind = 'checks'`).then(r => r[0]).catch(() => null),
    direction: dirArm,
    separation: separation(rows.filter(r => r.run === "pos")),
    recal: { at: RECAL_AT, positions: RECAL_POS && { ...RECAL_POS, use: RECAL_POS.on ? RECAL_POS.use : undefined }, engine: RECAL.engine && { ...RECAL.engine, k: undefined, base: undefined }, open: RECAL.open && { ...RECAL.open, k: undefined, base: undefined } },
  };
}

/* ---------------- account: what a connected wallet sees on the site ----------------
   One row per wallet (signed in with SIWS). Watched wallets, signal settings, a feed of alerts, an optional Telegram link,
   and the wallet's cover: every policy or market it bought or sold, with cost, value now and the result. */
const ACCT_WATCH_MAX = 5;
const linkTokens = new Map<string, { owner: string; exp: number }>();
async function acctRow(owner: string) {
  const [a] = await q(`insert into accounts (address) values ($1) on conflict (address) do update set seen_at = now() returning *`, [owner]);
  return a;
}
const plain = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** One alert: into the feed always; to Telegram when the wallet linked it and kept Telegram on. `buttons` act from the alert (a row, or a list of rows). */
async function alertOwner(owner: string, kind: string, html: string, address?: string, buttons?: any[]) {
  await q(`insert into alerts (owner, kind, address, text) values ($1,$2,$3,$4)`, [owner, kind, address ?? null, plain(html).slice(0, 2000)]);
  const [a] = await q(`select a.tg_user, a.settings, coalesce(a.lang, u.lang) lang from accounts a left join tg_users u on u.user_id = a.tg_user where a.address = $1`, [owner]);
  if (TG && a?.tg_user && (a.settings?.telegram ?? true)) {
    const L = a.lang, bt = (b: any) => ({ ...b, text: tl(L, b.text) });
    const rows = [...(buttons?.length ? (Array.isArray(buttons[0]) ? buttons : [buttons]).map((r: any[]) => r.map(bt)) : []), [{ text: tl(L, address ? "Open wallet in Halley" : "Open Halley"), web_app: { url: APP_URL(address) } }]];
    await tg("sendMessage", { chat_id: a.tg_user, text: tl(L, html), parse_mode: "HTML", disable_web_page_preview: true, reply_markup: { inline_keyboard: rows } })
      .catch(e => console.error("tg acct", e?.message));
  }
}
/** Buttons under an alert, so the trader can act on the risk where they read it:
    - their own Pacifica or Hyperliquid position with a guard key on file: make it safe or close it, right from Telegram;
    - the same without a key: "Add $X margin" opens Halley with that amount ready, signed by their own wallet;
    - Phoenix and Jupiter (read-only here): straight to the venue to add margin. */
async function actButtons(owner: string, address: string, p?: any) {
  if (!p?.coin) return undefined;
  const add = p.plan && !p.plan.safe && Number(p.plan.addCollateralUsd) > 0 && p.marginType === "isolated" ? Math.ceil(Number(p.plan.addCollateralUsd)) : null;
  if (p.venue === "pacifica" && owner === address && pac.automation && (await agentOf(owner).catch(() => null)))
    return [{ text: `Make ${p.coin} safe`, callback_data: `g:${p.coin}:safe` }, { text: `Close ${p.coin}`, callback_data: `g:${p.coin}:close` }];
  if (p.venue === "hyperliquid" && hl.automation) {
    const ag = await hlAgentOf(owner).catch(() => null);
    if (ag && String(ag.account ?? "").toLowerCase() === address.toLowerCase())
      return [{ text: `Make ${p.coin} safe`, callback_data: `h:${p.coin}:safe` }, { text: `Close ${p.coin}`, callback_data: `h:${p.coin}:close` }];
  }
  if ((p.venue === "pacifica" || p.venue === "hyperliquid") && add)
    return [{ text: `Add $${add} margin`, url: `${SITE()}/app?w=${encodeURIComponent(address)}&act=margin&s=${encodeURIComponent(p.coin)}#positions` }];
  if (p.venue === "phoenix" && p.plan && !p.plan.safe) return [{ text: add ? `Add $${add} margin on Phoenix` : "Open Phoenix", url: "https://www.phoenix.trade/" }];
  if (p.venue === "jupiter" && p.plan && !p.plan.safe) return [{ text: add ? `Add $${add} collateral on Jupiter` : "Open Jupiter Perps", url: "https://jup.ag/perps" }];
  return undefined;
}
/** A button pressed under an alert: the Telegram user must be linked to the account that owns the position. */
async function onCallback(cq: any) {
  const [kind, sym, act] = String(cq.data ?? "").split(":");
  let text = "Done", L: string | null = null;
  try {
    const [acc] = await q(`select a.address, coalesce(a.lang, u.lang) lang from accounts a left join tg_users u on u.user_id = a.tg_user where a.tg_user = $1`, [cq.from?.id]);
    L = acc?.lang ?? langCode(cq.from?.language_code);
    if (!acc) throw new HttpError(403, "not_linked");
    const w = acc.address, symbol = cleanSym(sym);
    if (kind === "g" && act === "safe") text = "Halley " + await guardApply(w, symbol, "telegram");
    else if (kind === "h") {
      // Hyperliquid: the guard key acts for the EVM account it was approved for
      const ag = await hlAgentOf(w);
      if (!ag) throw new Error("no_agent");
      const { a, mk, positions } = await hlPositions(ag.account), pos = positions.find((x: any) => x.coin === symbol), m = mk[symbol];
      if (!pos || !m) throw new HttpError(404, "no_position");
      if (act === "close") {
        await hl.act(ag.sealed, hl.orderAction(m, { isBuy: pos.side === "short", sz: hl.roundSz(pos.qty, m.szDecimals), px: m.mark, reduceOnly: true, slip: 0.03 }), ag.account);
        await q(`insert into venue_actions (wallet, venue, action, symbol, amount, meta) values ($1,'hyperliquid','close',$2,$3,$4)`, [w, symbol, pos.qty, JSON.stringify({ via: "telegram" })]);
        text = `Closed ${symbol}`;
      } else {
        const done = await hlGuardApply(w, ag, pos, m, a.available);
        text = done ? "Halley " + done : "Nothing to do now: the position is under the limit";
      }
      cache.delete("pos:" + ag.account.toLowerCase());
    }
    else if (kind === "g" && act === "close") {
      const [c] = await q(`select * from carries where wallet = $1 and symbol = $2 and status = 'open'`, [w, symbol]);
      if (c) { await runAgent(w, await carryCloseSteps(c)); await carryFinish(c, "closed_by_user"); text = `Closed both legs of the ${symbol} carry`; }
      else {
        const p = (await pac.positions(w)).find((x: any) => x.coin === symbol), m = (await pac.markets())[symbol];
        if (!p) throw new HttpError(404, "no_position");
        await runAgent(w, [pac.orderStep({ symbol, amount: pac.roundDown(p.qty, m.lot), side: p.side === "long" ? "ask" : "bid", reduceOnly: true, tick: m.tick }, "")]);
        await q(`insert into venue_actions (wallet, venue, action, symbol, amount, meta) values ($1,'pacifica','close',$2,$3,$4)`, [w, symbol, p.qty, JSON.stringify({ via: "telegram" })]);
        text = `Closed ${symbol}`;
      }
      cache.delete("pos:" + w);
    } else if (kind === "c") {
      const [c] = await q(`select * from carries where id = $1 and wallet = $2 and status = 'open'`, [Number(sym), w]);
      if (!c) throw new HttpError(404, "no_carry");
      const d: any = await carryCheck(c);
      text = d.act === "hold" || d.act === "broken" ? "Nothing to do now: the carry is under the limit" : "Halley " + await carryApply(c, act === "close" ? { ...d, act: "close", why: d.why ?? "closed_by_user" } : d, "button");
    }
  } catch (e: any) { text = e?.message === "no_agent" ? "No guard key: act in the app" : "Could not act: " + String(e?.detail ?? e?.message).slice(0, 120); }
  text = tl(L ?? langCode(cq.from?.language_code), text);
  await tg("answerCallbackQuery", { callback_query_id: cq.id, text: text.slice(0, 190), show_alert: true }).catch(() => {});
  if (cq.message?.chat?.id) await tg("sendMessage", { chat_id: cq.message.chat.id, text: hx(text) , parse_mode: "HTML" }).catch(() => {});
}
async function accountView(owner: string) {
  const a = await acctRow(owner);
  const ws = await q(`select address, checked_at, state from acct_watches where owner = $1 order by created_at`, [owner]);
  const [{ n: unread }] = await q(`select count(*)::int n from alerts where owner = $1 and id > $2`, [owner, a.read_upto ?? 0]);
  const plan = planOf(a), s = cleanSettings(a.settings ?? {}, plan === "pro");
  return {
    address: owner, settings: { ...s, telegram: a.settings?.telegram ?? true, browser: a.settings?.browser ?? false },
    plan: { id: plan, until: a.plan_until, wallets: PLANS[plan].wallets, every: PLANS[plan].every },
    telegram: { linked: Boolean(a.tg_user), bot: BOT_USERNAME || null },
    watches: ws.map((w: any) => {
      const st = w.state ?? {}, k = HZ.indexOf(s.horizon);
      const ps = Object.values(st).map((x: any) => ({ name: x.name, t: Array.isArray(x.t) ? x.t[k] : null, past: x.past }));
      const worst = ps.filter(p => p.t != null).sort((x, y) => y.t! - x.t!)[0] ?? null;
      return { address: w.address, checkedAt: w.checked_at, positions: ps.length, worst };
    }),
    unread,
  };
}
async function accountCover(owner: string) {
  const tr = await q(`select t.*, m.question, m.kind, m.symbol, m.dir, m.strike, m.fair, m.end_at, m.settled_at, m.outcome, m.settle_price
    from trades t join markets m on m.pda = t.pda where t.wallet = $1 order by t.at`, [owner]);
  const byPda = new Map<string, any>();
  for (const t of tr) {
    const r = byPda.get(t.pda) ?? { pda: t.pda, question: t.question, kind: t.kind, symbol: t.symbol, dir: t.dir, strike: t.strike, fair: t.fair,
      endAt: t.end_at, settledAt: t.settled_at, outcome: t.outcome, settlePrice: t.settle_price, spent: 0, got: 0, yesIn: 0, noIn: 0, claimed: false, trades: 0, last: t.at };
    const amt = Number(t.amount) || 0, sh = Number(t.shares) || 0;
    if (t.action === "buyYes") { r.spent += amt; r.yesIn += sh; }
    else if (t.action === "buyNo") { r.spent += amt; r.noIn += sh; }
    else if (t.action === "sellYes") { r.got += sh; r.yesIn -= amt; }
    else if (t.action === "sellNo") { r.got += sh; r.noIn -= amt; }
    else if (t.action === "claim") r.claimed = true;
    r.trades++; r.last = t.at;
    byPda.set(t.pda, r);
  }
  const pdas = [...byPda.keys()];
  const [w, st] = await Promise.all([chain.wallet(owner, pdas).catch(() => null), chainState(pdas)]);
  const bal = new Map<string, any>((w?.positions ?? []).map((p: any) => [p.pda, p]));
  const rows = [...byPda.values()].map(r => {
    const b = bal.get(r.pda), s = st.get(r.pda);
    const yes = b ? b.yes : r.claimed || r.settledAt ? 0 : Math.max(0, r.yesIn), no = b ? b.no : r.claimed || r.settledAt ? 0 : Math.max(0, r.noIn);
    const side = r.yesIn > 0.0001 && r.noIn > 0.0001 ? "both" : r.noIn > 0.0001 ? "no" : "yes";
    let value: number, status: string, payout = 0;
    if (r.outcome) {
      payout = Math.max(0, r.outcome === "yes" ? r.yesIn : r.noIn);
      value = payout; status = payout > 0.0001 ? (r.claimed ? "claimed" : "claim") : "lost";
    } else {
      const crowd = s && !s.resolved ? s.price : r.fair;
      value = yes * crowd + no * (1 - crowd); status = Date.parse(r.endAt) <= Date.now() ? "settling" : "live";
    }
    return { pda: r.pda, question: r.question, kind: r.kind, symbol: r.symbol, side, yes, no, units: side === "no" ? r.noIn : r.yesIn,
      spent: r.spent, received: r.got, value, pnl: value + r.got - r.spent, payout, status, outcome: r.outcome, endAt: r.endAt,
      crowd: s && !s.resolved ? s.price : null, fair: r.fair, last: r.last };
  }).sort((a, b) => (a.status === "claim" ? -1 : 0) - (b.status === "claim" ? -1 : 0) || +new Date(b.last) - +new Date(a.last));
  const open = rows.filter(r => r.status === "live" || r.status === "settling"), done = rows.filter(r => !open.includes(r));
  return {
    rows,
    totals: { spent: rows.reduce((s, r) => s + r.spent, 0), value: open.reduce((s, r) => s + r.value, 0), claimable: rows.filter(r => r.status === "claim").reduce((s, r) => s + r.payout, 0),
      realized: done.reduce((s, r) => s + r.pnl, 0), live: open.length, settled: done.length },
    balance: w ? { sol: w.sol, usdc: w.usdc } : null,
  };
}
/** USDC that went through the curve, both ways: buys spend USDC, sells return it net of the fee. */
const LEG = `case when action like 'buy%' then coalesce(amount,0) when action like 'sell%' then coalesce(shares,0) / (1 - ${SWAP_FEE}) else 0 end`;
/** The person behind a wallet: plan, what they insured and underwrote and how it went, their own perps, their payments. */
async function profile(owner: string) {
  const a = await acctRow(owner);
  const [cov, mine, pays, [t]] = await Promise.all([
    cached("cov:" + owner, 10e3, () => accountCover(owner)),
    report(owner).catch(() => null),
    q(`select kind, amount, tx, until, at from payments where wallet = $1 and (kind = 'pro' or kind like 'mcp-%') order by at desc limit 12`, [owner]),
    q(`select count(*)::int trades, coalesce(sum(${LEG}),0)::float vol, count(distinct pda)::int markets, min(at) first from trades where wallet = $1 and action <> 'claim'`, [owner]),
  ]);
  const rows: any[] = cov.rows;
  const group = (f: (r: any) => boolean) => {
    const g = rows.filter(f), done = g.filter(r => r.status !== "live" && r.status !== "settling");
    return { n: g.length, live: g.length - done.length, paid: g.reduce((s, r) => s + r.spent, 0), back: g.reduce((s, r) => s + r.received + (r.status === "claimed" ? r.payout : 0), 0),
      result: g.reduce((s, r) => s + r.pnl, 0), won: done.filter(r => r.pnl > 0.005).length, settled: done.length };
  };
  const plan = planOf(a);
  const [{ n: watching }] = await q(`select count(*)::int n from acct_watches where owner = $1`, [owner]);
  return {
    address: owner, since: a.created_at, telegram: Boolean(a.tg_user),
    plan: { id: plan, name: PLANS[plan].name, until: a.plan_until, wallets: PLANS[plan].wallets, watching, every: PLANS[plan].every, price: PLANS.pro.price, days: PLANS.pro.days },
    balance: cov.balance,
    activity: { trades: t.trades, volume: t.vol, markets: t.markets, first: t.first, feesPaid: t.vol * SWAP_FEE },
    insured: group(r => r.kind === "touch" && r.side !== "no"),
    underwrote: group(r => r.kind === "touch" && r.side === "no"),
    markets: group(r => r.kind !== "touch"),
    total: { result: rows.reduce((s, r) => s + r.pnl, 0), claimable: cov.totals.claimable },
    perps: mine ? { venue: mine.venues[0], at: mine.at, positions: mine.positions.map((p: any) => ({ coin: p.coin, side: p.side, leverage: p.leverage, venue: p.venue,
      sizeUsd: p.sizeUsd ?? null, mark: p.mark ?? null, liquidation: p.liquidation ? { price: p.liquidation.price, distance: p.liquidation.distance, touch: p.liquidation.touch, note: p.liquidation.note ?? null } : null })) } : null,
    payments: pays,
  };
}
/** How Halley earns, from its own records, for anyone to see. Devnet: the money is test mUSDC. */
/* Our own wallets, left out of every "outside" number (the way Tripwire reports its stats): the end-to-end test wallets
   listed in internal-wallets.json, the treasury, INTERNAL_WALLETS from the environment, and wallets that signed in from a script. */
const INTERNAL_FILE: string[] = (() => { try { return JSON.parse(readFileSync(join(import.meta.dirname, "internal-wallets.json"), "utf8")).wallets ?? []; } catch { return []; } })();
async function internalWallets(): Promise<string[]> {
  const s = new Set<string>([...INTERNAL_FILE, ...String(process.env.INTERNAL_WALLETS ?? "").split(/[\s,]+/).filter(Boolean)]);
  const t = chain.treasury(); if (t) s.add(t);
  for (const r of await q(`select address from accounts where client = 'script'`).catch(() => [])) s.add(r.address);
  return [...s];
}
async function revenue() {
  const [[t], [m], [p], [act]] = await Promise.all([
    q(`select count(*)::int trades, count(distinct wallet)::int traders, coalesce(sum(${LEG}),0)::float vol,
      coalesce(sum(case when at > now() - interval '7 days' then ${LEG} else 0 end),0)::float vol7 from trades where action <> 'claim'`),
    q(`select count(*)::int n, count(*) filter (where kind = 'touch')::int policies, coalesce(sum(liquidity_usdc),0)::float seeded from markets`),
    q(`select count(*)::int n, count(distinct wallet)::int payers, coalesce(sum(amount),0)::float got from payments where kind = 'pro' or kind like 'mcp-%'`),
    q(`select count(*)::int n from accounts where plan_until > now()`),
  ]);
  const ours = await internalWallets();
  const [[o], [oc], [op]] = await Promise.all([
    q(`select count(*)::int trades, count(distinct wallet)::int wallets, coalesce(sum(${LEG}),0)::float vol from trades where action <> 'claim' and not (wallet = any($1))`, [ours]),
    q(`select count(*)::int n, coalesce(sum(amount),0)::float paid from trades where action = 'claim' and not (wallet = any($1))`, [ours]),
    q(`select count(*)::int n from payments where kind = 'pro' and not (wallet = any($1))`, [ours]),
  ]);
  // every outside wallet is listed, so anyone can check it on Solscan
  const oList = await q(`select t.wallet, count(*)::int trades, min(t.at) first, max(a.client) client from trades t left join accounts a on a.address = t.wallet
    where t.action <> 'claim' and not (t.wallet = any($1)) group by t.wallet order by min(t.at)`, [ours]);
  const creator = SWAP_FEE * CREATOR_SHARE;
  return {
    network: "devnet", currency: "mUSDC", treasury: chain.treasury(),
    model: { swapFee: SWAP_FEE, creatorShare: CREATOR_SHARE, creatorTake: creator, pro: { price: PLANS.pro.price, days: PLANS.pro.days, wallets: PLANS.pro.wallets, everyMin: 1 }, free: { wallets: PLANS.free.wallets, everyMin: 5 } },
    volume: { all: t.vol, d7: t.vol7, trades: t.trades, traders: t.traders },
    markets: { opened: m.n, policies: m.policies, seeded: m.seeded },
    earned: { creator: t.vol * creator, creator7d: t.vol7 * creator, pro: p.got, total: t.vol * creator + p.got },
    pro: { active: act.n, payments: p.n, payers: p.payers },
    outside: { wallets: o.wallets, trades: o.trades, volume: o.vol, claims: oc.n, claimed: oc.paid, proPayments: op.n, ourWallets: ours.length, list: oList },
    at: new Date().toISOString(),
  };
}
async function accountApi(req: IncomingMessage, path: string, url: URL) {
  const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in");
  if (path === "/api/account") return accountView(me);
  if (path === "/api/account/cover") return cached("cov:" + me, 10e3, () => accountCover(me));
  if (path === "/api/account/profile") return cached("prof:" + me, 10e3, () => profile(me));
  if (path === "/api/account/mcp") return mcpView(me);
  if (path === "/api/account/alerts") {
    const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
    const rows = await q(`select id, kind, address, text, at from alerts where owner = $1 and id > $2 order by id desc limit 40`, [me, since]);
    return { alerts: rows };
  }
  if (req.method !== "POST" || !sameOrigin(req)) throw new HttpError(405, "method_not_allowed");
  const b = await body(req);
  await acctRow(me);
  if (path === "/api/account/settings") {
    const [cur] = await q(`select plan_until from accounts where address = $1`, [me]);
    const s = { ...cleanSettings(b.settings, planOf(cur) === "pro"), telegram: b.settings?.telegram !== false, browser: b.settings?.browser === true };
    await q(`update accounts set settings = $2 where address = $1`, [me, JSON.stringify(s)]);
    return accountView(me);
  }
  if (path === "/api/account/read") { await q(`update accounts set read_upto = greatest(coalesce(read_upto,0), $2) where address = $1`, [me, Number(b.upto) || 0]); return { ok: true }; }
  if (path === "/api/account/watch") {
    const a = normA(String(b.address ?? "").trim());
    if (!venues.EVM.test(a) && !venues.SOL.test(a)) throw new HttpError(400, "bad_address");
    const [{ n }] = await q(`select count(*)::int n from acct_watches where owner = $1`, [me]);
    const [cur] = await q(`select plan_until from accounts where address = $1`, [me]);
    if (n >= PLANS[planOf(cur)].wallets) throw new HttpError(429, "watch_limit");
    const r: any = await report(a).catch(() => { throw new HttpError(502, "venue_unavailable"); });
    await q(`insert into acct_watches (owner, address, checked_at, state) values ($1,$2,now(),$3) on conflict (owner, address) do nothing`, [me, a, JSON.stringify(stateOf(r))]);
    return accountView(me);
  }
  if (path === "/api/account/unwatch") { await q(`delete from acct_watches where owner = $1 and address = $2`, [me, normA(String(b.address ?? ""))]); return accountView(me); }
  if (path === "/api/account/tg-link") {
    if (!TG || !BOT_USERNAME) throw new HttpError(503, "telegram_off");
    for (const [k, v] of linkTokens) if (v.exp < Date.now()) linkTokens.delete(k);
    const t = randomBytes(9).toString("base64url");
    linkTokens.set(t, { owner: me, exp: Date.now() + 15 * 60e3 });
    return { url: `https://t.me/${BOT_USERNAME}?start=link_${t}` };
  }
  if (path === "/api/account/tg-unlink") { await q(`update accounts set tg_user = null where address = $1`, [me]); return accountView(me); }
  if (path === "/api/account/pro") return preparePro(me);
  if (path === "/api/account/mcp/pay") return mcpPrepare(me, String(b.plan ?? ""));
  if (path === "/api/account/mcp/key") return mcpKeyNew(me, String(b.name ?? ""));
  if (path === "/api/account/mcp/revoke") { await q(`update api_keys set revoked_at = now() where wallet = $1 and id = $2`, [me, Number(b.id)]); keyCache.clear(); return mcpView(me); }
  if (path === "/api/account/test") { await alertOwner(me, "test", `<b>Test alert</b>\nThis is how Halley alerts look. They follow your settings in the account.`); return { ok: true }; }
  throw new HttpError(404, "not_found");
}
/** Telegram /start link_<token>: ties the chat to the wallet that asked for the link. */
async function linkTelegram(token: string, chat: number) {
  const t = linkTokens.get(token);
  if (!t || t.exp < Date.now()) return false;
  linkTokens.delete(token);
  await q(`update accounts set tg_user = null where tg_user = $1`, [chat]);
  await q(`update accounts set tg_user = $2 where address = $1`, [t.owner, chat]);
  // the app in Telegram shows the same wallets the account watches on the site (up to five)
  const ws = await q(`select address from acct_watches where owner = $1 order by created_at`, [t.owner]);
  for (const w of ws) {
    const [{ n }] = await q(`select count(*)::int n from watches where chat_id = $1`, [chat]);
    if (n >= 5) break;
    await q(`insert into watches (chat_id, address, checked_at) values ($1,$2,now()) on conflict (chat_id, address) do nothing`, [chat, w.address]);
  }
  return t.owner;
}
/** The same diff the bot uses, as a list of alerts. */
function diffAlerts(prev: any, r: any, s: any) {
  const now = stateOf(r), msgs: { kind: string; html: string; p?: any }[] = [], k = HZ.indexOf(s.horizon);
  const tOf = (x: any) => Array.isArray(x?.t) ? x.t[k] : x?.t24 ?? null;
  for (const p of r.positions) {
    const key = posKey(p), was = prev[key], t = tOf(now[key]);
    if (!was) { if (s.openClose) msgs.push({ kind: "open", html: `<b>New position</b>\n${posLine(p, s.horizon)}${planLine(p)}` }); continue; }
    if (now[key].past && !was.past) { msgs.push({ kind: "past", p, html: `<b>At or past liquidation</b>\n${posLine(p, s.horizon)}` }); continue; }
    const lv = levelOf(t, s.thresholds), lw = levelOf(tOf(was), s.thresholds);
    if (lv > lw) msgs.push({ kind: "up", p, html: `<b>Risk up</b>: chance of liquidation in ${hzName(s.horizon)}: ${pc(tOf(was))} → <b>${pc(t)}</b>\n${posLine(p, s.horizon)}${planLine(p)}` });
    else if (s.riskDown && lv === 0 && lw > 0) msgs.push({ kind: "down", html: `<b>Risk down</b> under ${s.thresholds[0]}%\n${posLine(p, s.horizon)}` });
  }
  if (s.openClose) for (const key of Object.keys(prev)) if (!now[key]) msgs.push({ kind: "closed", html: `<b>Closed or liquidated</b>: ${hx(prev[key].name)}` });
  return { now, msgs };
}
let acctWatching = false;
async function acctWatchTick() {
  if (acctWatching || !pool) return; acctWatching = true;
  try {
    const rows = await q(`select w.*, a.settings, a.plan_until from acct_watches w join accounts a on a.address = w.owner
      where w.checked_at is null or w.checked_at < now() - make_interval(mins => coalesce((a.settings->>'everyMin')::int, 10)) - interval '30 seconds'
      order by w.checked_at nulls first limit 40`);
    for (const w of rows) {
      const s = cleanSettings(w.settings ?? {}, planOf(w) === "pro");
      let r: any;
      try { r = await report(w.address); } catch { continue; }
      const { now, msgs } = diffAlerts(w.state ?? {}, r, s);
      if (s.alerts && !quietNow(s)) for (const m of msgs) {
        const act = await actButtons(w.owner, w.address, m.p), ins = m.kind === "up" ? insureBtn(w.address, m.p) : [];
        await alertOwner(w.owner, m.kind, `${hx(shortA(w.address))}\n${m.html}`, w.address, [act ?? [], ins].filter(r => r.length));
      }
      await q(`update acct_watches set checked_at = now(), state = $2 where id = $1`, [w.id, JSON.stringify(now)]);
    }
  } finally { acctWatching = false; }
}
/** After a market settles: tell every wallet that traded it what it means for them. */
async function alertSettled(m: any, yes: boolean, price: number) {
  const ws = await q(`select wallet, sum(case when action='buyYes' then coalesce(shares,0) when action='sellYes' then -coalesce(amount,0) else 0 end) y,
    sum(case when action='buyNo' then coalesce(shares,0) when action='sellNo' then -coalesce(amount,0) else 0 end) n from trades where pda = $1 group by wallet`, [m.pda]);
  for (const w of ws) {
    const win = Math.max(0, Number(yes ? w.y : w.n));
    const html = `<b>Settled ${yes ? "YES" : "NO"}</b>: ${hx(m.question)}\n${m.kind === "funding" ? `Funding over the term came to ${(price * 100).toFixed(3)}% (Hyperliquid record). ` : `${m.kind === "touch" ? (yes ? "The level was touched" : "The level held") : "Closed"} at ${fmtStrike(price)} (CoinGecko). `}`
      + (win > 0.0001 ? `You can claim <b>${win.toFixed(2)} mUSDC</b> in your account.` : `Nothing to claim on this one.`);
    await acctRow(w.wallet).catch(() => {});
    await alertOwner(w.wallet, "settled", html).catch(e => console.error("alert settled", e?.message));
  }
}

/* close on touch: a policy whose level is touched pays YES at the close for sure. From that minute Halley stops
   selling cover on it and withdraws its liquidity, so nobody buys a known winner at the old price. Same rule as the
   settlement: the live CoinGecko price, or the CoinGecko low/high of the period so far. */
/* last minutes before the close: the price is nearly known, so no new buys (1 minute on the 10-minute demo, 5 otherwise) */
const closingSoon = (m: any) => +new Date(m.endAt) - Date.now() < ((+new Date(m.endAt) - +new Date(m.createdAt)) > 3600e3 ? 300e3 : 60e3);
let touchBusy = false;
async function touchWatch() {
  if (!pool || touchBusy) return;
  touchBusy = true;
  try {
    const rows = await q(`select * from markets where kind = 'touch' and program is null and settled_at is null and touched_at is null and end_at > now()`);
    for (const m of rows) {
      try {
        const hit = (x: number) => m.dir === "below" ? x <= m.strike : x >= m.strike;
        const a = await assetInfo(m.mint);
        let px: number | null = hit(a.price) ? a.price : null;
        if (px == null) {
          const ext = await cached("ext:" + m.pda, 300e3, () => pathExtreme(m.mint, new Date(m.created_at), new Date(), m.dir)).catch(() => null);
          if (ext != null && hit(ext)) px = ext;
        }
        if (px == null) continue;
        await q(`update markets set touched_at = now(), touch_price = $2 where pda = $1 and touched_at is null`, [m.pda, px]);
        let note: string;
        try { const r = await chain.closeMarket(m.pda); note = r.tx ? `${r.note} ${r.tx}` : r.note; }
        catch (e) { note = "close: " + String((e as Error)?.message ?? e).split("\n")[0].slice(0, 140); }
        await q(`update markets set close_note = $2 where pda = $1`, [m.pda, note]);
        cache.forEach((_, k) => { if (k.startsWith("cs:")) cache.delete(k); });
        console.log("touch", m.pda, m.question, px, note);
      } catch (e) { console.error("touch watch", m.pda, (e as Error)?.message); }
    }
  } finally { touchBusy = false; }
}
/* ---------------- on-chain guard markets: listed, touched and settled by Halley's own Solana program from Pyth ----------------
   The program's PDA is the pm-AMM market authority, so neither Halley's key nor anyone else can pick the outcome:
   the keeper (or anyone) records a touch with a fully verified Pyth price, and resolve() follows what is on chain. */
const GUARD_PLAN = [
  { sym: "SOL", dist: 0.008, hours: 4 },   // near line, 4 hours: the policy that most often ends in a payout at the touch
  { sym: "SOL", dist: 0.07, hours: 24 }, { sym: "SOL", dist: 0.12, hours: 168 },
  { sym: "BTC", dist: 0.05, hours: 24 }, { sym: "BTC", dist: 0.10, hours: 168 },
  // Solana ecosystem tokens: one week, a wider line (they move more)
  { sym: "JUP", dist: 0.18, hours: 168 }, { sym: "PYTH", dist: 0.18, hours: 168 },
  { sym: "RAY", dist: 0.18, hours: 168 }, { sym: "DOGE", dist: 0.15, hours: 168 },
  // long tail: Halley posts the Pyth update itself before listing and when the line is crossed
  { sym: "BONK", dist: 0.20, hours: 168 }, { sym: "WIF", dist: 0.20, hours: 168 }, { sym: "JTO", dist: 0.20, hours: 168 },
  { sym: "POPCAT", dist: 0.25, hours: 168 }, { sym: "TRUMP", dist: 0.20, hours: 168 }, { sym: "PENGU", dist: 0.25, hours: 168 },
];
let PYTH_PROBE: Record<string, string> | null = null;
setTimeout(() => guard.probeHermes().then((r: any) => { PYTH_PROBE = r; if (r) console.log("pyth probe", JSON.stringify(r)); }).catch(() => {}), 15e3);
let guardListing = false;
const GUARD_RESERVE = Number(process.env.GUARD_RESERVE ?? 150);
const GUARD_SEED = Number(process.env.GUARD_SEED ?? 50), MAKER_KEEP = 300;   // program markets get a small seed, only while the maker keeps a buffer for users   // mUSDC the program's reserve keeps for paying at the touch
async function guardList() {
  if (!pool || guardListing) return;
  guardListing = true;
  try {
    const cfg = await guard.config().catch(() => null);
    if (!cfg || cfg.paused) return;
    // markets listed while the maker had no mUSDC get their liquidity as soon as the stock is back
    const unseeded = await q(`select id, pda from markets where program = 'halley-guard' and settled_at is null and coalesce(liquidity_usdc, 0) = 0 and end_at > now() + interval '2 hours'`);
    for (const m of unseeded) {
      const b = await chain.builderStatus().catch(() => null);
      if (!b || b.usdc < GUARD_SEED + MAKER_KEEP) break;
      try { const dep = await chain.depositLiquidity(m.pda, GUARD_SEED); await q(`update markets set liquidity_usdc = $2 where id = $1`, [m.id, GUARD_SEED]); console.log("guard seeded", m.pda, dep); }
      catch (e) { console.error("guard seed", (e as Error)?.message); break; }
    }
    // the program's reserve pays YES at the touch; keep it at GUARD_RESERVE once the maker can spare it
    const rsv = await guard.reserve(), mk = await chain.builderStatus().catch(() => null);
    // in small steps: whatever the maker can spare above its buffer, up to GUARD_RESERVE
    const add = mk ? Math.min(GUARD_RESERVE - rsv, 20, Math.floor(mk.usdc - MAKER_KEEP)) : 0;
    if (rsv < GUARD_RESERVE / 2 && add >= 5) {
      try { console.log("guard reserve", add, await guard.fundReserve(add)); } catch (e) { console.error("guard reserve", (e as Error)?.message); }
    }
    const open = await q(`select symbol, days from markets where program = 'halley-guard' and settled_at is null and end_at > now() + interval '2 hours'`);
    for (const g of GUARD_PLAN) {
      if (open.some((r: any) => r.symbol === g.sym && Math.abs(Number(r.days) * 24 - g.hours) < 1)) continue;
      if (guard.pulled(g.sym) && (!guard.pullReady() || PYTH_PROBE?.[g.sym] && PYTH_PROBE[g.sym] !== "ok")) continue;   // long tail: needs the Pyth key and a plan that covers the feed
      const px = await guard.freshPrice(g.sym).catch((e: any) => { console.error("guard price", g.sym, String(e?.message ?? e).slice(0, 160)); return null; });
      if (!px || Date.now() / 1000 - px.publishTime > guard.maxAge(g.sym) - 30) continue;
      const a = await assetInfo("c:" + g.sym);
      const line = Number((px.price * (1 - g.dist)).toPrecision(5));
      const fair = await touchSafe({ ...a, price: px.price }, line, g.hours);
      if (fair == null) continue;
      const end = new Date(Date.now() + g.hours * 3600e3);
      const question = touchQuestion(g.sym, line, end);
      const r = await guard.createTouchMarket({ sym: g.sym, line, dir: "below", endTs: Math.floor(+end / 1000), odds: Math.max(0.01, Math.min(0.99, fair)), name: question });
      let dep = "";
      const mk0 = await chain.builderStatus().catch(() => null);
      if (mk0 && mk0.usdc >= GUARD_SEED + MAKER_KEEP) try { dep = await chain.depositLiquidity(r.pda, GUARD_SEED); } catch (e) { console.error("guard seed", (e as Error)?.message); }
      await q(`insert into markets (market_id, pda, mint, symbol, question, dir, strike, spot, days, fair, seed_bps, source, coverage80, liquidity_usdc, creator, tx, end_at, kind, program, position)
        values ($1,$2,$3,$4,$5,'below',$6,$7,$8,$9,$10,'pyth',null,$11,$12,$13,$14,'touch','halley-guard',$15)`,
        [r.marketId, r.pda, a.key, g.sym, question, line, px.price, g.hours / 24, fair, Math.round(fair * 1e4), dep ? GUARD_SEED : 0, guard.authority(), r.tx, end,
         JSON.stringify({ program: guard.programId()?.toBase58(), touchAccount: r.touch, pyth: px.account, seed: dep || null })]);
      console.log("guard listed", g.sym, line, g.hours, r.pda);
    }
  } catch (e) { console.error("guard list", String((e as Error)?.message ?? e).slice(0, 300)); }
  finally { guardListing = false; }
}
let guardWatching = false;
async function guardWatch() {
  if (!pool || guardWatching) return;
  guardWatching = true;
  try {
    const rows = await q(`select * from markets where program = 'halley-guard' and touched_at is null and settled_at is null and end_at > now()`);
    const prices: Record<string, any> = {};
    for (const m of rows) {
      const crossed = (p: number) => m.dir === "below" ? p <= Number(m.strike) : p >= Number(m.strike);
      // long tail: watch Pyth off chain (free), post the signed update on chain only once the line is crossed
      const px = prices[m.symbol] ??= guard.pulled(m.symbol) ? await guard.hermes(m.symbol).catch(() => null) : await guard.readPrice(m.symbol).catch(() => null);
      if (!px || !crossed(px.price)) continue;
      try {
        if (guard.pulled(m.symbol)) {
          const onchain = await guard.readPrice(m.symbol).catch(() => null);
          if (!onchain || !crossed(onchain.price) || onchain.publishTime < Date.parse(m.created_at ?? 0) / 1000) await guard.pushUpdate(m.symbol);
        }
        const tx = await guard.recordTouch(m.pda, m.symbol);
        await q(`update markets set touched_at = now(), touch_price = $2, program_touch_tx = $3 where pda = $1 and touched_at is null`, [m.pda, px.price, tx]);
        console.log("guard touch", m.pda, px.price, tx);
        try { const c = await chain.closeMarket(m.pda); await q(`update markets set close_note = $2 where pda = $1`, [m.pda, c.tx ? `${c.note} ${c.tx}` : c.note]); } catch {}
      } catch (e) { console.error("guard touch", m.pda, String((e as Error)?.message ?? e).slice(0, 200)); }
    }
  } finally { guardWatching = false; }
}
async function settleProgramMarket(m: any) {
  const t = await guard.touch(m.pda);
  if (!t) throw new Error("no touch account");
  if (t.outcome === "open") {
    const cfg = await guard.config();
    const now = Date.now() / 1000;
    if (!(t.touched ? now >= t.endTs : now >= t.endTs + (cfg?.graceSecs ?? 600))) return;   // the program would refuse; try again next minute
    await guard.resolve(m.pda);
  }
  const after = await guard.touch(m.pda);
  if (after.outcome === "open") return;
  const yes = after.outcome === "yes";
  await q(`update markets set settled_at = now(), settle_price = $2, outcome = $3, settle_tx = $4, settle_error = null, settle_proof = $5 where pda = $1`,
    [m.pda, yes ? after.touchAt : null, yes ? "yes" : "no", m.program_touch_tx ?? null,
     JSON.stringify({ by: "halley-guard program", touch: after, from: "Pyth PriceUpdateV2 (fully verified)" })]);
  alertSettled(m, yes, yes ? after.touchAt : Number(m.spot)).catch(() => {});
}
setInterval(() => guardWatch().catch(e => console.error("guard watch", e?.message)), 10e3);
setInterval(() => guardList().catch(e => console.error("guard list", e?.message)), 15 * 60e3);
setTimeout(() => guardList().catch(() => {}), 150e3);

/* Halley guard program: deploy or upgrade from the public CI build when it changes, then set it up once */
async function programTick() {
  try {
    const r: any = await guard.deploy();
    if (r.note !== "up_to_date") console.log("guard deploy", JSON.stringify(r));
    if (r.note === "no_build") setTimeout(() => programTick(), 120e3);
    const st: any = await guard.status();
    if (st.deployed && !(await guard.config())) {
      console.log("guard setup", JSON.stringify(await guard.setup()));
      setTimeout(() => guardList().catch(e => console.error("guard list", e?.message)), 10e3);
    } else if (st.deployed) {
      const added = await guard.ensureFeeds();
      if (added.length) { console.log("guard feeds", JSON.stringify(added)); setTimeout(() => guardList().catch(e => console.error("guard list", e?.message)), 10e3); }
    }
  } catch (e: any) { console.error("guard", String(e?.message ?? e).slice(0, 300), JSON.stringify(e?.logs ?? e?.transactionLogs ?? []).slice(-1500)); }
}
process.on("unhandledRejection", (e: any) => console.error("unhandled", String(e?.message ?? e).slice(0, 300)));
setTimeout(() => programTick(), 60e3);
setInterval(() => programTick(), 30 * 60e3);
setInterval(() => touchWatch().catch(e => console.error("touch", e?.message)), 60e3);
setInterval(() => settleDue().catch(e => console.error("settle", e?.message)), 60e3);
setInterval(() => acctWatchTick().catch(e => console.error("acct watch", e?.message)), 60e3);
setTimeout(() => runBacktest().catch(() => {}), 45e3);
setInterval(() => runBacktest().catch(() => {}), 6 * 3600e3);                 // picks up the days that became testable
setTimeout(() => forwardRound().catch(() => {}), 90e3);
setInterval(() => forwardRound().catch(e => console.error("qa fwd", e?.message)), 5 * 60e3);
setInterval(() => resolveChecks().catch(e => console.error("qa resolve", e?.message)), 10 * 60e3);
setTimeout(() => chain.topUpBuilder().catch(() => {}), 5e3);
setInterval(() => chain.topUpBuilder().catch(e => console.error("topup", e?.message)), 600e3);
/* reclaim: liquidity of resolved markets goes back into the maker's stock, a few markets a minute */
let reclaiming = false;
async function reclaimDue() {
  if (reclaiming || !pool) return; reclaiming = true;
  try {
    const due = await q(`select pda from markets where settle_tx is not null and reclaimed_at is null and reclaim_tries < 3 and settled_at < now() - interval '1 minute' order by settled_at limit 4`);
    for (const { pda } of due) {
      try {
        const r = await chain.reclaimMarket(pda);
        if (r.done) await q(`update markets set reclaimed_at = now(), reclaimed = $2 where pda = $1`, [pda, r.got]);
        if (r.got > 0) console.log("reclaimed", pda.slice(0, 6), r.got.toFixed(2), r.note);
      } catch (e: any) {
        await q(`update markets set reclaim_tries = reclaim_tries + 1 where pda = $1`, [pda]).catch(() => {});   // three tries, then it stops blocking the queue
        console.error("reclaim", pda.slice(0, 6), String(e?.message).split("\n")[0].slice(0, 120));
      }
    }
  } finally { reclaiming = false; }
}
setInterval(() => reclaimDue().catch(e => console.error("reclaim", e?.message)), 60e3);   // keep the maker wallet funded

/* refill from the ladder: when the maker's mUSDC can't seed new policies (the public devnet faucet is down), Halley takes
   half of its own liquidity out of live ladder rungs, far ones first, once per rung, until it holds enough again.
   The rungs stay open with shallower pools; the rest comes back when they settle. */
let refilling = false;
async function makerRefill() {
  if (refilling || !pool) return; refilling = true;
  try {
    const want = 600;
    let usdc = Number((await chain.builderStatus()).usdc) || 0;
    if (usdc >= Math.max(MARKET_LIQUIDITY * 2, 100)) return;
    // ladder rungs first (far ones first), then Halley's other open markets (latest close first): the public faucet is gone
    const rows = await q(`select pda, spot, strike, ladder, end_at from markets where settled_at is null and touched_at is null
      and (thinned_at is null or thinned_at < now() - interval '1 hour') and end_at > now() + interval '1 hour'`);
    rows.sort((a: any, b: any) => (a.ladder == null ? 1 : 0) - (b.ladder == null ? 1 : 0)
      || (a.ladder != null ? Math.abs(b.strike / b.spot - 1) - Math.abs(a.strike / a.spot - 1) : +new Date(b.end_at) - +new Date(a.end_at)));
    console.log("refill", usdc.toFixed(2), "want", want, "markets", rows.length);
    // pairs left over from earlier withdrawals (before they were redeemed): turn them back into mUSDC first
    const open = await q(`select pda from markets where settled_at is null and end_at > now()`);
    for (const m of open) {
      const r = await chain.redeemPairs(m.pda).catch((e: any) => ({ pairs: 0, err: String(e?.message).slice(0, 80) }));
      if (r.pairs || r.err) { console.log("redeemed", m.pda.slice(0, 6), r.pairs, r.err ?? ""); usdc += r.pairs || 0; }
    }
    if (usdc >= want) return;
    for (const m of rows) {
      if (usdc >= want) break;
      try {
        const r = await chain.thinMarket(m.pda, 0.5);
        await q(`update markets set thinned_at = now() where pda = $1`, [m.pda]);
        usdc += r.got; console.log("thinned", m.pda.slice(0, 6), r.got.toFixed(2), r.note);
      } catch (e) { console.error("thin", m.pda.slice(0, 6), String((e as Error)?.message).split("\n")[0].slice(0, 120)); }
    }
  } finally { refilling = false; }
}
setTimeout(() => makerRefill().catch(e => console.error("refill", e?.message)), 30e3);
setInterval(() => makerRefill().catch(e => console.error("refill", e?.message)), 10 * 60e3);
setInterval(() => carryTick().catch(e => console.error("carry", e?.message)), 60e3);    // carries: liquidation chance, funding, fees
setInterval(() => guardTick().catch(e => console.error("guard", e?.message)), 120e3);
setInterval(() => hlGuardTick().catch(e => console.error("hl guard", e?.message)), 120e3);   // positions with a guard key
const ladder = initLadder({ q, chain, assetInfo, touchOf, touchQuestion, chainState, publicMarket, reserve: MARKET_LIQUIDITY });
setTimeout(() => ladder.tick().catch(e => console.error("ladder", e?.message)), 60e3);           // on startup: today's ladder if missing
setInterval(() => ladder.tick().catch(e => console.error("ladder", e?.message)), 3600e3);        // hourly: a new ladder each day, missing rungs filled
setTimeout(() => LP(), 5e3);
