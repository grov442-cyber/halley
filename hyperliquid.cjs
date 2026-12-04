// Hyperliquid perps, testnet only. Two kinds of signatures, the venue's own schemes:
// - the user's EVM wallet signs one EIP-712 message (HyperliquidTransaction:ApproveAgent) that authorises a fresh
//   agent key to trade for the account; an agent can never withdraw or transfer. Halley checks that the signature
//   recovers to the user's address before relaying it;
// - orders, leverage, margin and cancels are L1 actions, signed by that agent key (EIP-712 "Agent" over the keccak of
//   the msgpack'd action, chain id 1337). Browser wallets refuse to sign under a chain id they are not on, which is why
//   Hyperliquid's own app signs these with an agent key too. The key is sealed with AES-256-GCM under AGENT_ENC_KEY,
//   lives only on the server, and is wiped when the user revokes it.
"use strict";
const crypto = require("node:crypto");
const { secp256k1 } = require("@noble/curves/secp256k1");
const { keccak_256 } = require("@noble/hashes/sha3");

const API = process.env.HYPERLIQUID_API || "https://api.hyperliquid-testnet.xyz";
// testnet only; a local stand-in is allowed outside production (dev/hl-mock.cjs replays the venue's checks)
if (!/hyperliquid-testnet\.xyz$/.test(new URL(API).host) && !(process.env.NODE_ENV !== "production" && new URL(API).hostname === "127.0.0.1")) throw new Error("Hyperliquid: testnet only");
const SOURCE = "b";                         // phantom-agent source: "a" mainnet, "b" testnet
const CHAIN = "Testnet";
const SEAL = /^[0-9a-f]{64}$/i.test(process.env.AGENT_ENC_KEY || "") ? Buffer.from(process.env.AGENT_ENC_KEY, "hex") : null;
const EVM = /^0x[0-9a-fA-F]{40}$/;

/* ---------- reads ---------- */
const CACHE = new Map();
async function info(body, ttl = 2e3) {
  const k = JSON.stringify(body), hit = CACHE.get(k);
  if (hit && Date.now() - hit.at < ttl) return hit.p;
  const p = (async () => {
    for (let n = 0; ; n++) {
      const r = await fetch(API + "/info", { method: "POST", headers: { "content-type": "application/json" }, body: k, signal: AbortSignal.timeout(8000) });
      if (r.status === 429 && n < 3) { await new Promise(ok => setTimeout(ok, 700 * (n + 1))); continue; }
      if (!r.ok) throw Object.assign(new Error("hyperliquid_" + r.status), { status: r.status === 429 ? 503 : 502 });
      return r.json();
    }
  })();
  CACHE.set(k, { at: Date.now(), p });
  p.catch(() => CACHE.delete(k));
  if (CACHE.size > 1000) for (const [kk, v] of CACHE) if (Date.now() - v.at > 60e3) CACHE.delete(kk);
  return p;
}
const forget = (addr) => { for (const k of CACHE.keys()) if (k.includes(addr)) CACHE.delete(k); };

/** Perp markets: index (the asset id in orders), size decimals, max leverage, mark, funding per hour. */
async function markets() {
  const [meta, ctxs] = await info({ type: "metaAndAssetCtxs" }, 15e3);
  const m = {};
  meta.universe.forEach((u, i) => {
    if (u.isDelisted) return;
    const c = ctxs[i] ?? {};
    m[u.name] = { symbol: u.name, asset: i, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage, onlyIsolated: Boolean(u.onlyIsolated),
      mark: Number(c.markPx), funding: Number(c.funding), oi: Number(c.openInterest) };
  });
  return m;
}
async function account(user) {
  const s = await info({ type: "clearinghouseState", user: user.toLowerCase() });
  const ms = s.marginSummary ?? {};
  return { equity: Number(ms.accountValue) || 0, used: Number(ms.totalMarginUsed) || 0, available: Number(s.withdrawable) || 0,
    positions: (s.assetPositions ?? []).map(({ position: p }) => {
      const qty = Number(p.szi), entry = Number(p.entryPx);
      return { coin: p.coin, side: qty > 0 ? "long" : "short", qty: Math.abs(qty), entry, sizeUsd: Math.abs(Number(p.positionValue)),
        leverage: Number(p.leverage?.value), marginType: p.leverage?.type === "isolated" ? "isolated" : "cross", margin: Number(p.marginUsed),
        liquidationPrice: Number(p.liquidationPx) || null, pnl: Number(p.unrealizedPnl), funding: -Number(p.cumFunding?.sinceOpen ?? 0) };
    }) };
}
const openOrders = (user) => info({ type: "frontendOpenOrders", user: user.toLowerCase() });
const fills = (user) => info({ type: "userFills", user: user.toLowerCase() }, 15e3);
const agentsOf = (user) => info({ type: "extraAgents", user: user.toLowerCase() }, 1e3).catch(() => []);

/* ---------- numbers on the wire: prices have 5 significant figures and at most 6 - szDecimals decimals ---------- */
function wire(x) {
  let s = Number(x).toFixed(8);
  if (Math.abs(Number(s) - x) >= 1e-12) throw new Error("wire_rounding");
  s = s.replace(/\.?0+$/, "");
  return s === "-0" ? "0" : s;
}
const roundPx = (px, szDecimals) => Number(Number(Number(px).toPrecision(5)).toFixed(Math.max(0, 6 - szDecimals)));
const roundSz = (sz, szDecimals) => Math.floor(Number(sz) * 10 ** szDecimals + 1e-9) / 10 ** szDecimals;

/* ---------- msgpack, the subset Hyperliquid actions use (maps keep insertion order) ---------- */
function pack(v, out = []) {
  if (v === null || v === undefined) out.push(0xc0);
  else if (v === true) out.push(0xc3);
  else if (v === false) out.push(0xc2);
  else if (typeof v === "number") {
    if (!Number.isInteger(v)) throw new Error("msgpack: floats are sent as strings");
    if (v >= 0) {
      if (v < 128) out.push(v);
      else if (v < 256) out.push(0xcc, v);
      else if (v < 65536) out.push(0xcd, v >> 8, v & 255);
      else if (v < 2 ** 32) out.push(0xce, ...u(v, 4));
      else out.push(0xcf, ...u(v, 8));
    } else {
      if (v >= -32) out.push(v & 255);
      else if (v >= -128) out.push(0xd0, v & 255);
      else if (v >= -32768) out.push(0xd1, ...u(v & 0xffff, 2));
      else if (v >= -(2 ** 31)) out.push(0xd2, ...u(v >>> 0, 4));
      else out.push(0xd3, ...u(BigInt.asUintN(64, BigInt(v)), 8));
    }
  } else if (typeof v === "string") {
    const b = Buffer.from(v, "utf8"), n = b.length;
    if (n < 32) out.push(0xa0 | n); else if (n < 256) out.push(0xd9, n); else if (n < 65536) out.push(0xda, n >> 8, n & 255); else out.push(0xdb, ...u(n, 4));
    out.push(...b);
  } else if (Array.isArray(v)) {
    const n = v.length;
    if (n < 16) out.push(0x90 | n); else if (n < 65536) out.push(0xdc, n >> 8, n & 255); else out.push(0xdd, ...u(n, 4));
    for (const x of v) pack(x, out);
  } else if (typeof v === "object") {
    const ks = Object.keys(v).filter(k => v[k] !== undefined), n = ks.length;
    if (n < 16) out.push(0x80 | n); else out.push(0xde, n >> 8, n & 255);
    for (const k of ks) { pack(k, out); pack(v[k], out); }
  } else throw new Error("msgpack: " + typeof v);
  return out;
}
function u(v, n) { let b = BigInt(v); const o = []; for (let i = 0; i < n; i++) { o.unshift(Number(b & 255n)); b >>= 8n; } return o; }

/* ---------- EIP-712, the two struct types used here ---------- */
const kk = (b) => Buffer.from(keccak_256(b));
const word = (type, v) => {
  if (type === "string") return kk(Buffer.from(v, "utf8"));
  if (type === "bytes32") return Buffer.from(v.replace(/^0x/, ""), "hex");
  if (type === "address") return Buffer.concat([Buffer.alloc(12), Buffer.from(v.replace(/^0x/, ""), "hex")]);
  if (/^uint/.test(type)) return Buffer.from(BigInt(v).toString(16).padStart(64, "0"), "hex");
  throw new Error("eip712: " + type);
};
function typedHash(t) {
  const enc = (name, fields, value) => {
    const th = kk(Buffer.from(`${name}(${fields.map(f => `${f.type} ${f.name}`).join(",")})`));
    return kk(Buffer.concat([th, ...fields.map(f => word(f.type, value[f.name]))]));
  };
  const dom = enc("EIP712Domain", t.types.EIP712Domain, t.domain);
  return kk(Buffer.concat([Buffer.from([0x19, 0x01]), dom, enc(t.primaryType, t.types[t.primaryType], t.message)]));
}
const DOMAIN_T = [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }];
const ZERO = "0x0000000000000000000000000000000000000000";
const addrOf = (pub) => "0x" + kk(Buffer.from(pub).subarray(1)).subarray(-20).toString("hex");
function recover(hash, sig) {
  const s = typeof sig === "string" ? Buffer.from(sig.replace(/^0x/, ""), "hex") : null;
  const r = s ? s.subarray(0, 32) : Buffer.from(sig.r.replace(/^0x/, "").padStart(64, "0"), "hex");
  const ss = s ? s.subarray(32, 64) : Buffer.from(sig.s.replace(/^0x/, "").padStart(64, "0"), "hex");
  let v = s ? s[64] : Number(sig.v); if (v >= 27) v -= 27;
  const pub = secp256k1.Signature.fromCompact(Buffer.concat([r, ss])).addRecoveryBit(v).recoverPublicKey(hash).toRawBytes(false);
  return { address: addrOf(pub), rsv: { r: "0x" + r.toString("hex"), s: "0x" + ss.toString("hex"), v: v + 27 } };
}

/* ---------- user-signed: approve an agent (one wallet signature) ---------- */
const APPROVE_T = [{ name: "hyperliquidChain", type: "string" }, { name: "agentAddress", type: "address" }, { name: "agentName", type: "string" }, { name: "nonce", type: "uint64" }];
/** The EIP-712 message the user's wallet signs. chainId is the wallet's current chain: Hyperliquid accepts any, and
 *  wallets refuse to sign for a chain they are not on. */
function approveTyped(agentAddress, chainId, name = "halley") {
  const nonce = Date.now(), sigChain = "0x" + Number(chainId).toString(16);
  const action = { type: "approveAgent", signatureChainId: sigChain, hyperliquidChain: CHAIN, agentAddress: agentAddress.toLowerCase(), agentName: name, nonce };
  const typed = { domain: { name: "HyperliquidSignTransaction", version: "1", chainId: Number(chainId), verifyingContract: ZERO },
    types: { EIP712Domain: DOMAIN_T, "HyperliquidTransaction:ApproveAgent": APPROVE_T }, primaryType: "HyperliquidTransaction:ApproveAgent",
    message: { hyperliquidChain: CHAIN, agentAddress: action.agentAddress, agentName: name, nonce } };
  return { action, typed, nonce };
}
/** Who signed a typed message (the user's wallet must have). */
const signerOf = (typed, sig) => recover(typedHash(typed), sig);

/* ---------- L1 actions, signed by the agent ---------- */
function l1Typed(action, nonce) {
  const h = kk(Buffer.concat([Buffer.from(pack(action)), Buffer.from(u(nonce, 8)), Buffer.from([0])]));
  return { domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: ZERO },
    types: { EIP712Domain: DOMAIN_T, Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent", message: { source: SOURCE, connectionId: "0x" + h.toString("hex") } };
}
async function exchange(body) {
  const r = await fetch(API + "/exchange", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const j = await r.json().catch(() => null);
  const err = !r.ok ? String(r.status) : j?.status === "err" ? String(j.response) : null;
  // an order batch can be accepted as a whole while one order in it is refused
  const st = j?.response?.data?.statuses ?? [];
  const bad = st.find(s => s && typeof s === "object" && s.error);
  if (err || bad) throw Object.assign(new Error("venue_rejected"), { status: 409, detail: String(err ?? bad.error).slice(0, 200) });
  return j?.response?.data ?? j?.response ?? j;
}
/** Relay an approveAgent the user signed. */
const relayApprove = (action, sig) => exchange({ action, nonce: action.nonce, signature: sig });

function unseal(sealed) {
  if (!SEAL) throw Object.assign(new Error("automation_off"), { status: 503 });
  const raw = Buffer.from(sealed, "base64"), d = crypto.createDecipheriv("aes-256-gcm", SEAL, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
}
function newAgent() {
  if (!SEAL) throw Object.assign(new Error("automation_off"), { status: 503 });
  const key = secp256k1.utils.randomPrivateKey();
  const agent = addrOf(secp256k1.getPublicKey(key, false));
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", SEAL, iv), enc = Buffer.concat([c.update(key), c.final()]);
  key.fill(0);
  return { agent, sealed: Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64") };
}
/** Sign an L1 action with a sealed agent key and send it. Only the action types below are ever signed. */
const L1 = new Set(["order", "cancel", "updateLeverage", "updateIsolatedMargin"]);
let lastNonce = 0;
async function act(sealed, action, account) {
  if (!L1.has(action.type)) throw Object.assign(new Error("not_allowed"), { status: 403 });
  const nonce = lastNonce = Math.max(Date.now(), lastNonce + 1);
  const key = unseal(sealed);
  try {
    const sig = secp256k1.sign(typedHash(l1Typed(action, nonce)), key);
    if (account) forget(account.toLowerCase());
    return await exchange({ action, nonce, signature: { r: "0x" + sig.r.toString(16).padStart(64, "0"), s: "0x" + sig.s.toString(16).padStart(64, "0"), v: 27 + sig.recovery }, vaultAddress: null });
  } finally { key.fill(0); }
}

/* ---------- action builders ---------- */
const orderWire = (asset, isBuy, px, sz, reduceOnly, t) => ({ a: asset, b: isBuy, p: wire(px), s: wire(sz), r: reduceOnly, t });
const IOC = { limit: { tif: "Ioc" } }, GTC = { limit: { tif: "Gtc" } };
const trig = (px, kind) => ({ trigger: { isMarket: true, triggerPx: wire(px), tpsl: kind } });
/** A market order is an IOC limit through the book by `slip`; take-profit and stop ride along as trigger orders. */
function orderAction(m, { isBuy, sz, px, limit = false, reduceOnly = false, tp = null, sl = null, slip = 0.01 }) {
  const p = limit ? roundPx(px, m.szDecimals) : roundPx(px * (isBuy ? 1 + slip : 1 - slip), m.szDecimals);
  const orders = [orderWire(m.asset, isBuy, p, sz, reduceOnly, limit ? GTC : IOC)];
  // a trigger fills at market once touched; its limit price is the worst we accept
  if (tp) orders.push(orderWire(m.asset, !isBuy, roundPx(tp * (isBuy ? 0.9 : 1.1), m.szDecimals), sz, true, trig(roundPx(tp, m.szDecimals), "tp")));
  if (sl) orders.push(orderWire(m.asset, !isBuy, roundPx(sl * (isBuy ? 0.9 : 1.1), m.szDecimals), sz, true, trig(roundPx(sl, m.szDecimals), "sl")));
  return { type: "order", orders, grouping: orders.length > 1 ? "normalTpsl" : "na" };
}
const leverageAction = (m, leverage, isolated = true) => ({ type: "updateLeverage", asset: m.asset, isCross: !isolated, leverage });
const marginAction = (m, usd) => ({ type: "updateIsolatedMargin", asset: m.asset, isBuy: true, ntli: Math.round(usd * 1e6) });
const cancelAction = (m, oid) => ({ type: "cancel", cancels: [{ a: m.asset, o: oid }] });

module.exports = { API, EVM, automation: Boolean(SEAL), markets, account, openOrders, fills, agentsOf, roundPx, roundSz, wire, pack,
  approveTyped, signerOf, relayApprove, newAgent, act, orderAction, leverageAction, marginAction, cancelAction, typedHash, l1Typed, recover };
