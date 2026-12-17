// Read-only: open perp positions of a wallet on Jupiter Perps and Phoenix (Solana mainnet), Pacifica (testnet) and Hyperliquid.
// Liquidation prices follow each venue's own rules; nothing is signed or sent.
const pacifica = require("./pacifica.cjs");
const MINT_COIN = {
  So11111111111111111111111111111111111111112: "SOL",
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh": "BTC",
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs": "ETH",
};
// Jupiter Perps open API: the venue's own mark, liquidation price and fees.
async function jupiter(owner) {
  const r = await fetch(`https://perps-api.jup.ag/v1/positions?walletAddress=${owner}`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error("jupiter_" + r.status);
  const j = await r.json();
  // the hourly borrow rate each market charges now, per side (Jupiter's pool info)
  const mints = [...new Set((j.dataList ?? []).map(p => p.marketMint))];
  const rates = {};
  await Promise.all(mints.map(async m => {
    try { const x = await (await fetch(`https://perps-api.jup.ag/v1/pool-info?mint=${m}`, { signal: AbortSignal.timeout(6000) })).json();
      rates[m] = { long: Number(x.longBorrowRatePercent) / 100, short: Number(x.shortBorrowRatePercent) / 100 }; } catch {}
  }));
  return (j.dataList ?? []).map(p => {
    const entry = Number(p.entryPrice), size = Number(p.size), coll = Number(p.collateral);
    return {
      venue: "jupiter", id: p.positionPubkey, coin: MINT_COIN[p.marketMint] ?? p.marketMint,
      side: p.side === "short" ? "short" : "long", entry, sizeUsd: size, collateralUsd: coll, qty: entry > 0 ? size / entry : 0,
      leverage: Number(p.leverage) || (coll > 0 ? size / coll : null), liquidationPrice: Number(p.liquidationPrice) || null,
      unrealizedPnl: Number(p.pnlAfterFeesUsd), fees: { closeUsd: Number(p.closeFeesUsd), borrowUsd: Number(p.borrowFeesUsd) },
      openedAt: p.createdTime ? new Date(p.createdTime * 1000).toISOString() : null, mark: Number(p.markPrice) || null,
      borrowHourly: Number.isFinite(rates[p.marketMint]?.[p.side === "short" ? "short" : "long"]) ? rates[p.marketMint][p.side === "short" ? "short" : "long"] : null,
    };
  }).filter(p => p.sizeUsd > 0);
}

async function hlInfo(body) {
  const r = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error("hyperliquid_" + r.status);
  return r.json();
}
async function hyperliquid(addr) {
  const [st, mids, ctx] = await Promise.all([hlInfo({ type: "clearinghouseState", user: addr }), hlInfo({ type: "allMids" }), hlInfo({ type: "metaAndAssetCtxs" }).catch(() => null)]);
  const funding = {};
  if (ctx) (ctx[0]?.universe ?? []).forEach((u, i) => { const f = Number(ctx[1]?.[i]?.funding); if (Number.isFinite(f)) funding[u.name] = f; });
  return (st.assetPositions ?? []).map(({ position: p }) => {
    const qty = Number(p.szi), entry = Number(p.entryPx), mark = Number(mids[p.coin]) || null;
    return {
      venue: "hyperliquid", id: p.coin, coin: p.coin, side: qty > 0 ? "long" : "short", entry,
      sizeUsd: Number(p.positionValue), collateralUsd: Number(p.marginUsed), qty: Math.abs(qty),
      leverage: Number(p.leverage?.value) || null, marginType: p.leverage?.type ?? null,
      liquidationPrice: p.liquidationPx != null ? Number(p.liquidationPx) : null,
      unrealizedPnl: Number(p.unrealizedPnl), mark, fundingHourly: funding[p.coin] ?? null,
    };
  }).filter(p => p.qty > 0);
}


/* ---------- Phoenix perps (Solana mainnet): the venue's public API, read-only, no key ----------
   Positions and margin come from Phoenix's own trader snapshot. Phoenix reports a liquidation price on a position's
   series when it has one; otherwise it is solved from the subaccount's own margin numbers: equity moves by q * (m' - m)
   and the position's maintenance margin is k * |q| * m', with k = maintenance share / max leverage of the market. */
const PHX = "https://perp-api.phoenix.trade/v1";
const phxCache = new Map();
async function phx(path, ttl = 0) {
  const hit = ttl && phxCache.get(path);
  if (hit && hit.exp > Date.now()) return hit.v;
  for (let i = 0; ; i++) {
    const r = await fetch(PHX + path, { headers: { "user-agent": "halley.live (read-only)" }, signal: AbortSignal.timeout(8000) });
    if (r.status === 429 && i < 2) { await new Promise(ok => setTimeout(ok, 700 * (i + 1))); continue; }
    if (!r.ok) throw new Error("phoenix_" + r.status);
    const v = await r.json();
    if (ttl) phxCache.set(path, { v, exp: Date.now() + ttl });
    return v;
  }
}
const phxMarket = (sym) => phx(`/view/exchange/market/${encodeURIComponent(sym)}`, 3600e3);
const phxMark = async (sym) => Number((await phx(`/market/${encodeURIComponent(sym)}/mark-price`, 10e3)).markPrice?.price) || null;
function phxLiq(q, mark, equity, mmTotal, k) {
  const posMM = k * Math.abs(q) * mark, other = Math.max(0, mmTotal - posMM);
  const den = q - k * Math.abs(q);
  if (!den) return null;
  const px = (q * mark - equity + other) / den;
  return px > 0 && Number.isFinite(px) ? px : null;
}
async function phoenix(owner) {
  const st = await phx(`/trader/state/${owner}`);
  const subs = st?.snapshot?.subaccounts ?? [];
  const open = await phx(`/users/${owner}/positions?traderPdaIndex=0&status=open&limit=50`).catch(() => ({ data: [] }));
  const out = [];
  for (const sub of subs) {
    const m = sub.margin ?? {};
    const equity = Number(m.effectiveCollateral?.ui) || 0, mm = Number(m.maintenanceMargin?.ui) || 0;
    for (const p of sub.positions ?? []) {
      const spec = await phxMarket(p.symbol).catch(() => null);
      if (!spec) continue;
      const q = Number(p.basePositionLots) / 10 ** spec.baseLotsDecimals;
      if (!q) continue;
      const mark = await phxMark(p.symbol).catch(() => null), entry = Number(p.entryPriceUsd);
      const maxLev = Number(spec.leverageTiers?.[0]?.maxLeverage) || 1, k = (Number(spec.riskFactors?.maintenanceBps) || 5000) / 1e4 / maxLev;
      const rec = (open.data ?? []).find(x => x.marketSymbol === p.symbol && x.subaccountIndex === sub.subaccountIndex);
      let liq = null, venueLiq = false;
      if (rec) {
        const s = await phx(`/users/${owner}/positions/${encodeURIComponent(rec.positionId)}/series?traderPdaIndex=0`).catch(() => null);
        const last = s?.points?.[s.points.length - 1];
        if (last?.liquidationPrice != null) { liq = Number(last.liquidationPrice); venueLiq = true; }
      }
      if (liq == null && mark) liq = phxLiq(q, mark, equity, mm, k);
      const sizeUsd = Math.abs(q) * (mark ?? entry);
      out.push({
        venue: "phoenix", id: rec?.positionId ?? `${owner}:${sub.subaccountIndex}:${p.symbol}`, coin: p.symbol,
        side: q > 0 ? "long" : "short", entry, sizeUsd, collateralUsd: equity, qty: Math.abs(q),
        leverage: equity > 0 ? sizeUsd / equity : null, marginType: sub.subaccountIndex === 0 ? "cross" : "isolated",
        liquidationPrice: liq, liquidationSource: liq == null ? null : venueLiq ? "phoenix" : "phoenix margin",
        unrealizedPnl: mark ? q * (mark - entry) : null, mark, openedAt: rec?.openedAt ?? null,
        fees: rec ? { paidUsd: Number(rec.fees) || 0 } : undefined,
        fundingHourly: null, subaccount: sub.subaccountIndex,
      });
    }
  }
  return out;
}
/** Recent Phoenix liquidations on a market: fills Phoenix marks as liquidation, backstop or ADL, grouped by transaction. */
// Phoenix answers 429 when asked too often: keep the last good list per coin and serve it while Phoenix is busy
const phxLiqLast = new Map();
async function phoenixLiquidations(sym = "SOL", pages = 2) {
  try { const v = await phoenixLiquidationsLive(sym, pages); phxLiqLast.set(sym, v); return v; }
  catch (e) { const v = phxLiqLast.get(sym); if (v) return v; throw e; }
}
async function phoenixLiquidationsLive(sym, pages) {
  const by = new Map();
  let cursor = null;
  for (let i = 0; i < pages; i++) {
    const r = await phx(`/trades/${encodeURIComponent(sym)}/fills?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    for (const f of r.data ?? []) {
      if (!/liquidat|adl|backstop|deleverag/i.test(f.instructionType ?? "")) continue;
      const qty = Math.abs(Number(f.baseQty)), px = Number(f.price), e = by.get(f.transactionSignature);
      if (e) { e.qty += qty; e.notional += qty * px; e.price = e.notional / e.qty; }
      else by.set(f.transactionSignature, { sig: f.transactionSignature, coin: f.marketSymbol, time: f.timestamp, qty, notional: qty * px, price: px, kind: f.instructionType });
    }
    if (!r.hasMore || !r.nextCursor) break;
    cursor = r.nextCursor;
  }
  return [...by.values()].sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
}

/** Live example wallets: this week's top Jupiter Perps traders by PnL on SOL, ETH and BTC. */
async function examples() {
  const out = [];
  for (const [mint, coin] of Object.entries(MINT_COIN)) {
    const r = await fetch(`https://perps-api.jup.ag/v1/top-traders?marketMint=${mint}&year=${new Date().getUTCFullYear()}&week=current`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) continue;
    const j = await r.json();
    for (const t of (j.topTradersByPnl ?? []).slice(0, 10)) if (!out.some(o => o.address === t.owner)) out.push({ address: t.owner, venue: "jupiter", coin });
  }
  // live Phoenix traders: signers of the biggest recent SOL fills (read from Solana mainnet)
  try {
    const fills = (await phx("/trades/SOL/fills?limit=200")).data ?? [];
    const big = fills.filter(f => Math.abs(Number(f.baseQty)) >= 5).slice(0, 12);
    for (const f of big) {
      if (out.filter(o => o.venue === "phoenix").length >= 5) break;
      const r = await fetch("https://api.mainnet-beta.solana.com", { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(6000),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [f.transactionSignature, { encoding: "json", maxSupportedTransactionVersion: 0 }] }) }).then(x => x.json()).catch(() => null);
      const w = r?.result?.transaction?.message?.accountKeys?.[0];
      if (!w || out.some(o => o.address === w)) continue;
      const pos = await phoenix(w).catch(() => []);
      if (pos.length) out.push({ address: w, venue: "phoenix", coin: pos[0].coin });
    }
  } catch {}
  return [...out.filter(o => o.venue === "phoenix"), ...out.filter(o => o.venue !== "phoenix")];
}

const EVM = /^0x[0-9a-fA-F]{40}$/, SOL = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
async function positionsOf(address) {
  if (EVM.test(address)) return { kind: "evm", positions: await hyperliquid(address.toLowerCase()), venues: ["hyperliquid"] };
  if (SOL.test(address)) {
    // a Solana wallet can hold positions on both venues; one venue being down does not hide the other
    const all = await Promise.allSettled([jupiter(address), phoenix(address), pacifica.positions(address)]);
    if (all.every(r => r.status === "rejected")) throw all[0].reason;
    const positions = all.flatMap(r => r.status === "fulfilled" ? r.value : []);
    const venues = ["jupiter", "phoenix", "pacifica"].filter((v, i) => all[i].status === "fulfilled");
    return { kind: "solana", positions, venues };
  }
  const e = new Error("bad_address"); e.status = 400; throw e;
}
module.exports = { positionsOf, examples, phoenix, phoenixLiquidations, phxLiq, EVM, SOL };
