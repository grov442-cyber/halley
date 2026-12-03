// Halley: one service, front and back together. Closed deployment: never pushed to GitHub.
// Market data comes only from CoinGecko through this server (key in env). Every probability, risk and verdict comes from the closed Halley engine API; this app holds no model.
// Env: COINGECKO_API_KEY, COINGECKO_PLAN=pro|demo, ENGINE_URL, ENGINE_KEY (optional), PORT.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify as edVerify } from "node:crypto";
import { extname, join, normalize } from "node:path";
import { createRequire } from "node:module";
import { q, migrate, pool } from "./db.ts";
const chain = createRequire(import.meta.url)("./chain.cjs");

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
async function cgCoin(sym: string): Promise<{ id: string; name: string }> {
  return cached("cgid:" + sym, 864e5, async () => {
    const j = await cg(`/search?query=${encodeURIComponent(sym)}`);
    const c = (j.coins ?? []).filter((x: any) => String(x.symbol).toUpperCase() === sym)
      .sort((a: any, b: any) => (a.market_cap_rank ?? 1e9) - (b.market_cap_rank ?? 1e9))[0];
    if (!c) throw new HttpError(404, "unknown_asset");
    return { id: c.id, name: c.name };
  });
}
async function assetInfo(key: string): Promise<Asset> {
  if (key.startsWith("c:")) {
    const sym = key.slice(2).toUpperCase();
    if (!/^[A-Z0-9]{1,12}$/.test(sym) || !(await universe()).has(sym)) throw new HttpError(404, "unknown_asset");
    const { id, name } = await cgCoin(sym);
    const p = await cached("px:" + id, 60e3, () => cg(`/simple/price?ids=${id}&vs_currencies=usd`));
    const price = Number(p?.[id]?.usd);
    if (!(price > 0)) throw new HttpError(502, "data_error");
    return { key: "c:" + sym, symbol: sym, name, price, engine: sym, cgId: id };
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
const engineName = (a: Asset) => a.engine ?? "X" + (a.mint ?? a.key).slice(0, 10);

/* ---------------- risk on the engine (open model on CoinGecko history for the long tail) ---------------- */
const MM = 0.005, MAX_RISK = 0.05;
async function riskOf(a: Asset, side: "long" | "short", entry: number, leverage: number, hours: number, closes?: number[]) {
  const body: any = { asset: engineName(a), spot: a.price, entry, leverage, side, hours, maintenanceMargin: MM, maxRisk: MAX_RISK };
  if (!a.engine) body.dailyCloses = (closes ?? await assetCloses(a)).slice(-400);
  const r = await engine("/v1/risk", body);
  if (!r || !Number.isFinite(r.touchProbability)) throw unavailable();
  return { liquidationPrice: r.liquidationPrice, touch: r.touchProbability,
    maxLeverage: r.maxLeverageForRisk ?? null, source: r.source ?? "engine", calibration: r.calibration ?? null };
}
/** Chance the price touches `barrier` before `hours` pass. The barrier is posed to the engine as a liquidation level. */
async function touchOf(a: Asset, barrier: number, hours: number, closes?: number[]) {
  const S = a.price, below = barrier < S;
  const lev = below ? 1 / (1 + MM - barrier / S) : 1 / (barrier / S - 1 + MM);
  if (!(lev >= 1 && lev <= 100)) throw new HttpError(400, "bad_level");
  const r = await riskOf(a, below ? "long" : "short", S, lev, hours, closes);
  return { p: r.touch, source: r.source };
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
  const hz = days >= 4 ? "7D" : "1D";
  const [risk, st, tg, ex, ta] = await Promise.all([
    riskOf(a, side, entry, leverage, hours, closes),
    stop ? touchOf(a, stop, hours, closes) : null,
    target ? touchOf(a, target, hours, closes) : null,
    a.engine ? engine(`/v1/exchange?asset=${a.engine}&horizon=${hz}`) : null,
    a.engine ? engine(`/v1/ta?asset=${a.engine}`) : null,
  ]);
  const dS = stop ? Math.abs(Math.log(stop / a.price)) : 0, dT = target ? Math.abs(Math.log(target / a.price)) : 0;
  const liqDist = Math.abs(Math.log(risk.liquidationPrice / a.price));
  return {
    asset: { key: a.key, symbol: a.symbol, name: a.name, price: a.price, engine: Boolean(a.engine), liquidityUsd: a.liquidityUsd ?? null },
    side, leverage, entry, days, closesAt: new Date(Date.now() + hours * 3600e3).toISOString(),
    liquidation: { price: risk.liquidationPrice, distance: liqDist, touch: risk.touch, maxLeverage: risk.maxLeverage, maxRisk: MAX_RISK,
      source: risk.source, calibration: risk.calibration },
    stop: stop ? { price: stop, touch: st!.p } : null,
    target: target ? { price: target, touch: tg!.p } : null,
    targetFirst: stop && target ? dS / (dS + dT) : null,     // no drift: which level the path meets first
    stopBeforeLiq: stop ? (side === "long" ? stop > risk.liquidationPrice : stop < risk.liquidationPrice) : null,
    crowd: ex ? { place: ex.strength?.place, coins: ex.strength?.coins, percentile: ex.strength?.percentile, ...ex.derivatives } : null,
    ta: ta && !ta.noSetup ? (ta.setups ?? []).slice(0, 3).map((s: any) => ({ side: s.side, tf: s.tf, figure: s.figure?.name, state: s.figure?.state,
      verdict: s.verdict?.text, entry: s.entry, target: s.target, stop: s.stop, rr: s.rr, alignment: s.alignment,
      history: s.measured ? { n: s.measured.n, targetHit: s.measured.targetHit ?? null, stopHit: s.measured.stopHit ?? null, expectancyR: s.measured.expectancyR ?? null } : null })) : [],
    insurance: { barrier: risk.liquidationPrice, dir: side === "long" ? "below" : "above", fair: risk.touch,
      seedBps: Math.max(100, Math.min(9900, Math.round(risk.touch * 10000))) },
  };
}

/* ---------------- path extremes for touch markets (settlement) ---------------- */
async function pathExtreme(key: string, from: Date, to: Date, dir: string): Promise<number> {
  const lo = dir === "below";
  if (key.startsWith("c:")) {
    const { id } = await cgCoin(key.slice(2).toUpperCase());
    const j = await cg(`/coins/${id}/market_chart/range?vs_currency=usd&from=${Math.floor(+from / 1000)}&to=${Math.ceil(+to / 1000)}`);
    const px = (j.prices ?? []).map((p: number[]) => Number(p[1])).filter((v: number) => v > 0);
    if (!px.length) throw new Error("no_path");
    return lo ? Math.min(...px) : Math.max(...px);
  }
  const t = await tokenInfo(key);
  const hours = Math.ceil((+to - +from) / 3600e3) + 2;
  const j = await cg(`/onchain/networks/solana/pools/${t.pool}/ohlcv/hour?aggregate=1&limit=${Math.min(1000, hours)}&currency=usd&token=${key}`);
  const rows: number[][] = (j.data?.attributes?.ohlcv_list ?? []).filter((r: number[]) => r[0] * 1000 >= +from - 3600e3 && r[0] * 1000 <= +to);
  if (!rows.length) throw new Error("no_path");
  return lo ? Math.min(...rows.map(r => Number(r[3]))) : Math.max(...rows.map(r => Number(r[2])));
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
    creator: r.creator, tx: r.tx, createdAt: r.created_at, endAt: r.end_at, settledAt: r.settled_at, settlePrice: r.settle_price, outcome: r.outcome,
    crowd: s && !s.resolved ? s.price : null, poolLiquidity: s?.liquidity ?? null, resolvedOnChain: s?.resolved ?? null,
    trades: r.trades != null ? Number(r.trades) : undefined, kind: r.kind ?? "close", position: r.position ?? null };
}

async function listMarkets(status: string, mine: string | null) {
  const where = status === "settled" ? "m.settled_at is not null" : status === "all" ? "true" : "m.settled_at is null";
  const rows = await q(`select m.*, (select count(*) from trades t where t.pda = m.pda) as trades from markets m
    where ${where} ${mine ? "and (m.creator = $1 or exists (select 1 from trades t where t.pda = m.pda and t.wallet = $1))" : ""}
    order by ${status === "settled" ? "m.settled_at desc" : "m.end_at asc"} limit 100`, mine ? [mine] : []);
  const st = status === "settled" ? new Map() : await chainState(rows.map((r: any) => r.pda));
  return rows.map((r: any) => publicMarket(r, st.get(r.pda)));
}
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
  const [{ n: allToday }] = await q(`select count(*)::int n from markets where created_at > now() - interval '1 day'`);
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
  const c: any = await checkTrade(b);
  const [{ n: mineToday }] = await q(`select count(*)::int n from markets where creator = $1 and created_at > now() - interval '1 day'`, [creator]);
  if (mineToday >= PER_WALLET_DAY) throw new HttpError(429, "market_limit");
  const [{ n: allToday }] = await q(`select count(*)::int n from markets where created_at > now() - interval '1 day'`);
  if (allToday >= GLOBAL_DAY) throw new HttpError(429, "market_limit_global");
  if (!c.asset.engine && (c.asset.liquidityUsd ?? 0) < 100_000) throw new HttpError(422, "pool_too_thin");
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

/* trades: we build the transaction, the wallet signs, we relay only what we built */
const pending = new Map<string, { message: string; user: string; pda: string; action: string; amount: number; shares: number | null; exp: number }>();
async function prepareTrade(user: string, b: any) {
  const pda = String(b.pda ?? ""), action = String(b.action ?? ""), amount = Number(b.amount ?? 0);
  const m = await getMarket(pda);
  if (action !== "claim" && (m.settledAt || m.resolvedOnChain)) throw new HttpError(409, "market_closed");
  const [{ n: today }] = await q(`select count(*)::int n from trades where wallet = $1 and at > now() - interval '1 day'`, [user]);
  const t = await chain.buildTrade(user, pda, action, amount, { sponsor: today < 40 });
  const ref = randomBytes(12).toString("hex");
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  pending.set(ref, { message: t.message, user, pda, action, amount, shares: Number(t.summary?.out) || null, exp: Date.now() + 120e3 });
  return { ref, tx: t.tx, message: t.message, summary: t.summary };
}
async function submitTrade(user: string, b: any) {
  const p = pending.get(String(b.ref ?? ""));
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
  await q(`insert into trades (pda, wallet, action, amount, shares, tx) values ($1,$2,$3,$4,$5,$6) on conflict do nothing`, [p.pda, user, p.action, p.amount || null, p.shares, sig]);
  cache.forEach((_, k) => { if (k.startsWith("cs:")) cache.delete(k); });
  return { signature: sig };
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
        let price: number, yes: boolean;
        if (m.kind === "touch") {
          price = await pathExtreme(m.mint, new Date(m.created_at), new Date(m.end_at), m.dir);
          yes = m.dir === "below" ? price <= m.strike : price >= m.strike;
        } else {
          cache.delete("tok:" + m.mint);
          price = (await assetInfo(m.mint)).price;
          yes = m.dir === "above" ? price > m.strike : price < m.strike;
        }
        const sig = await chain.resolveMarket(m.pda, yes ? "yes" : "no");
        await q(`update markets set settled_at = now(), settle_price = $2, outcome = $3, settle_tx = $4, settle_error = null where pda = $1`, [m.pda, price, yes ? "yes" : "no", sig]);
      } catch (e) {
        await q(`update markets set settle_error = $2 where pda = $1`, [m.pda, String((e as Error)?.message ?? e).slice(0, 200)]).catch(() => {});
      }
    }
  } finally { settling = false; }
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
  const closed = Boolean(m.settledAt || m.resolvedOnChain);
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
  "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".json": "application/json", ".webmanifest": "application/manifest+json" };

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
  if (limited(ip)) return send(res, 429, { error: "too_many_requests" });
  const q = url.searchParams;
  switch (url.pathname) {
    case "/api/health": return send(res, 200, { ok: true, data: Boolean(CG_KEY), model: ENGINE.url && ENGINE.key ? "engine" : "open", engine: await engineStatus(), time: new Date().toISOString() });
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
    case "/api/board": return send(res, 200, await board(), { "cache-control": "public, max-age=60" });
    case "/api/markets": {
      if (req.method === "POST") { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await openMarket(me, await body(req))); }
      const mine = q.get("mine") ? sessionOf(req) : null;
      return send(res, 200, await listMarkets(q.get("status") ?? "live", mine));
    }
    case "/api/check": return send(res, 200, await checkTrade(Object.fromEntries(q)));
    case "/api/insure": { if (req.method !== "POST") throw new HttpError(405, "method_not_allowed"); const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await openInsurance(me, await body(req))); }
    case "/api/assets": return send(res, 200, { engine: [...(await universe())].sort() }, { "cache-control": "public, max-age=3600" });
    case "/api/market": return send(res, 200, await getMarket(q.get("pda") ?? ""));
    case "/api/trade": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await prepareTrade(me, await body(req))); }
    case "/api/submit": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await submitTrade(me, await body(req))); }
    case "/api/wallet": { const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in"); return send(res, 200, await myWallet(me)); }
    case "/api/faucet": {
      const me = sessionOf(req); if (!me) throw new HttpError(401, "sign_in");
      const r = await chain.faucet(me, "player");
      return send(res, r.ok ? 200 : r.status === 429 ? 429 : 502, r.ok ? { ok: true, usdc: r.amount, sol: r.sol ?? 0 } : { error: r.status === 429 ? "faucet_wait" : "faucet_error", detail: r.error });
    }
    case "/api/maker": return send(res, 200, await cached("maker", 30e3, () => chain.builderStatus()));
    case "/api/court": {
      const w = url.searchParams.get("wallet");
      if (w && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(w)) throw new HttpError(400, "bad_wallet");
      return send(res, 200, await cached("court:" + (w || "all"), 30e3, () => court(w || null)));
    }
    case "/api/record": return send(res, 200, await cached("record", 60e3, record), { "cache-control": "public, max-age=60" });
    case "/api/og": {
      const m = await getMarket(q.get("pda") ?? "");
      res.writeHead(200, { ...SEC_HEADERS, "content-type": "image/svg+xml", "cache-control": "public, max-age=60", "access-control-allow-origin": "*" });
      return res.end(ogSvg(m));
    }
    default: {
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

async function serveStatic(res: ServerResponse, path: string) {
  let p = normalize(decodeURIComponent(path)).replace(/^(\.\.[/\\])+/, "");
  if (p === "/" || p === "") p = "/index.html";
  let file = join(PUBLIC, p);
  if (!file.startsWith(PUBLIC)) return send(res, 400, { error: "bad_path" });
  try { if ((await stat(file)).isDirectory()) file = join(file, "index.html"); }
  catch { file = join(PUBLIC, "index.html"); } // single page: unknown paths get the app
  try {
    let body: Buffer | string = await readFile(file);
    const ext = extname(file);
    if (ext === ".html") body = body.toString().replaceAll("__V__", BUILD);
    res.writeHead(200, { ...SEC_HEADERS, "content-type": TYPES[ext] ?? "application/octet-stream",
      "cache-control": ext === ".html" ? "no-cache" : "public, max-age=3600" });
    res.end(body);
  } catch { send(res, 404, { error: "not_found" }); }
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/actions.json") {
      res.writeHead(200, { ...ACTION_HEADERS, "content-type": "application/json" });
      return res.end(JSON.stringify({ rules: [{ pathPattern: "/m/*", apiPath: "/api/actions/m/*" }, { pathPattern: "/api/actions/**", apiPath: "/api/actions/**" }] }));
    }
    const isAction = url.pathname.startsWith("/api/actions/");
    const isPost = req.method === "POST" && url.pathname.startsWith("/api/");
    if (isPost && !isAction && !sameOrigin(req)) return send(res, 403, { error: "forbidden" });
    if (req.method !== "GET" && req.method !== "HEAD" && !isPost && !(isAction && req.method === "OPTIONS")) return send(res, 405, { error: "method_not_allowed" });
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    return await serveStatic(res, url.pathname);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : e instanceof RangeError ? 400 : 500;
    const msg = e instanceof HttpError ? e.message : e instanceof RangeError ? "bad_request" : "server_error";
    if (status >= 500 && !(e instanceof HttpError)) console.error("error", (e as Error)?.message);
    send(res, status, { error: msg });
  }
}).listen(PORT, () => console.log(`halley listening on ${PORT}; data ${CG_KEY ? "on" : "off"}; model ${ENGINE.url ? "engine" : "open"}`));

migrate().then(() => console.log("db ready")).catch(e => console.error("db migrate failed", e?.message));
setInterval(() => settleDue().catch(e => console.error("settle", e?.message)), 60e3);
setTimeout(() => chain.topUpBuilder().catch(() => {}), 5e3);
