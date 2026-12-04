// Read-only: open perp positions of a wallet on Jupiter Perps (Solana mainnet) and Hyperliquid.
// Liquidation prices follow each venue's own rules; nothing is signed or sent.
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
  return (j.dataList ?? []).map(p => {
    const entry = Number(p.entryPrice), size = Number(p.size), coll = Number(p.collateral);
    return {
      venue: "jupiter", id: p.positionPubkey, coin: MINT_COIN[p.marketMint] ?? p.marketMint,
      side: p.side === "short" ? "short" : "long", entry, sizeUsd: size, collateralUsd: coll, qty: entry > 0 ? size / entry : 0,
      leverage: Number(p.leverage) || (coll > 0 ? size / coll : null), liquidationPrice: Number(p.liquidationPrice) || null,
      unrealizedPnl: Number(p.pnlAfterFeesUsd), fees: { closeUsd: Number(p.closeFeesUsd), borrowUsd: Number(p.borrowFeesUsd) },
      openedAt: p.createdTime ? new Date(p.createdTime * 1000).toISOString() : null, mark: Number(p.markPrice) || null,
    };
  }).filter(p => p.sizeUsd > 0);
}

async function hlInfo(body) {
  const r = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error("hyperliquid_" + r.status);
  return r.json();
}
async function hyperliquid(addr) {
  const [st, mids] = await Promise.all([hlInfo({ type: "clearinghouseState", user: addr }), hlInfo({ type: "allMids" })]);
  return (st.assetPositions ?? []).map(({ position: p }) => {
    const qty = Number(p.szi), entry = Number(p.entryPx), mark = Number(mids[p.coin]) || null;
    return {
      venue: "hyperliquid", id: p.coin, coin: p.coin, side: qty > 0 ? "long" : "short", entry,
      sizeUsd: Number(p.positionValue), collateralUsd: Number(p.marginUsed), qty: Math.abs(qty),
      leverage: Number(p.leverage?.value) || null, marginType: p.leverage?.type ?? null,
      liquidationPrice: p.liquidationPx != null ? Number(p.liquidationPx) : null,
      unrealizedPnl: Number(p.unrealizedPnl), mark,
    };
  }).filter(p => p.qty > 0);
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
  return out;
}

const EVM = /^0x[0-9a-fA-F]{40}$/, SOL = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
async function positionsOf(address) {
  if (EVM.test(address)) return { kind: "evm", positions: await hyperliquid(address.toLowerCase()) };
  if (SOL.test(address)) return { kind: "solana", positions: await jupiter(address) };
  const e = new Error("bad_address"); e.status = 400; throw e;
}
module.exports = { positionsOf, examples, EVM, SOL };
