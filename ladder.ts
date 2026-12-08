import { seedWithLoad } from "./lp.ts";
// Cover ladder: shared touch markets Halley opens once a day for SOL, BTC and ETH at fixed distances from the price,
// so many traders buy cover from the same pools instead of each opening their own. Each rung is an ordinary policy
// row in `markets` (kind 'touch', position null, ladder = the UTC date it closes), so settlement, close on touch,
// reclaim, Blinks and the track record treat it like any other policy. Server helpers come in as deps (DI).

export const LADDER_COINS = ["SOL", "BTC", "ETH"];
export const LADDER_STEPS = [0.05, 0.10, 0.15];                          // nearest rungs first: a short maker stock fills them first
export const LADDER_LIQUIDITY = Number(process.env.LADDER_LIQUIDITY ?? 50);   // mUSDC Halley seeds into each rung
const CLOSE_HOUR = 16, MIN_HOURS = 12, TRIES = 3;

/** Next 16:00 UTC that is at least 12 hours away. */
export function ladderEnd(now = new Date()) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), CLOSE_HOUR));
  while (+end - +now < MIN_HOURS * 3600e3) end.setUTCDate(end.getUTCDate() + 1);
  return end;
}

type Deps = {
  q: (text: string, values?: unknown[]) => Promise<any[]>;
  chain: any;                                                            // chain.cjs: builderStatus, createMarket, topUpBuilder
  assetInfo: (key: string) => Promise<any>;
  touchOf: (a: any, barrier: number, hours: number) => Promise<{ p: number; source: string }>;
  touchQuestion: (symbol: string, barrier: number, end: Date) => string;
  chainState: (pdas: string[]) => Promise<Map<string, any>>;
  publicMarket: (r: any, s?: any) => any;
  reserve?: number;                                                      // mUSDC left in the maker for on-demand policies
  log?: (...a: any[]) => void;
};

export function initLadder(d: Deps) {
  const log = d.log ?? console.log, reserve = d.reserve ?? 50;
  const tries = new Map<string, number>();                               // rung -> failed attempts for this ladder
  let busy = false;

  async function tick() {
    if (busy) return; busy = true;
    try {
      const end = ladderEnd(), key = end.toISOString().slice(0, 10);
      for (const k of tries.keys()) if (!k.startsWith(key)) tries.delete(k);
      const have = await d.q(`select mint, dir, strike, spot from markets where ladder = $1`, [key]);
      const has = (mint: string, dir: string, step: number) => have.some(r => r.mint === mint && r.dir === dir
        && Math.abs(Number(r.strike) / Number(r.spot) - (dir === "below" ? 1 - step : 1 + step)) < 0.002);
      for (const step of LADDER_STEPS) for (const sym of LADDER_COINS) for (const dir of ["below", "above"]) {
        const mint = "c:" + sym, id = `${key}:${sym}:${dir}:${step}`;
        if (has(mint, dir, step) || (tries.get(id) ?? 0) >= TRIES) continue;
        try {
          const b0 = await d.chain.builderStatus();
          if (!b0.configured) return;
          if (b0.sol < 0.15 || b0.usdc < LADDER_LIQUIDITY + reserve) { d.chain.topUpBuilder().catch(() => {}); log("ladder: maker low", b0.sol, b0.usdc); return; }   // next tick goes on
          const a = await d.assetInfo(mint), spot = a.price;
          const strike = Number((spot * (dir === "below" ? 1 - step : 1 + step)).toPrecision(5));
          const durationSecs = Math.floor((+end - Date.now()) / 1000), hours = durationSecs / 3600;
          let t: { p: number; source: string };
          try { t = await d.touchOf(a, strike, hours); }
          catch (e: any) { tries.set(id, e?.status === 400 ? TRIES : (tries.get(id) ?? 0) + 1); log("ladder: no price", id, e?.message); continue; }   // the engine cannot price it: skip the rung (an outage gets retried)
          if (!Number.isFinite(t?.p)) { tries.set(id, TRIES); continue; }
          const seedBps = seedWithLoad(t.p);
          const question = d.touchQuestion(a.symbol, strike, end);
          const r = await d.chain.createMarket({ name: question, durationSecs, initialPriceBps: seedBps, depositUsdc: LADDER_LIQUIDITY });
          await d.q(`insert into markets (market_id, pda, mint, symbol, question, dir, strike, spot, days, fair, seed_bps, source, coverage80, liquidity_usdc, creator, tx, end_at, kind, position, ladder)
            values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'touch',null,$18)`,
            [r.marketId, r.pda, mint, a.symbol, question, dir, strike, spot, hours / 24, t.p, seedBps, t.source, null, LADDER_LIQUIDITY, b0.address, r.signature, end, key]);
          have.push({ mint, dir, strike, spot });
          log("ladder", key, question, (t.p * 100).toFixed(1) + "%", r.pda);
        } catch (e) { tries.set(id, (tries.get(id) ?? 0) + 1); log("ladder: rung failed", id, String((e as Error)?.message ?? e).split("\n")[0].slice(0, 140)); }
      }
      d.chain.topUpBuilder().catch(() => {});
    } finally { busy = false; }
  }

  /** The newest live ladder, rungs grouped by coin, nearest first on each side. */
  async function api() {
    const rows = await d.q(`select m.*, (select count(*) from trades t where t.pda = m.pda) as trades from markets m
      where m.ladder = (select max(ladder) from markets where ladder is not null and settled_at is null and end_at > now())
      and m.settled_at is null order by m.symbol, m.dir, abs(m.strike / m.spot - 1)`);
    if (!rows.length) return { ladder: null, endAt: null, liquidity: LADDER_LIQUIDITY, coins: [] };
    const st = await d.chainState(rows.map(r => r.pda));
    const coins: any[] = [];
    for (const sym of LADDER_COINS) {
      const mine = rows.filter(r => r.symbol === sym);
      if (!mine.length) continue;
      const price = await d.assetInfo("c:" + sym).then(a => a.price).catch(() => null);
      coins.push({ symbol: sym, mint: "c:" + sym, price, rungs: mine.map(r => {
        const m = d.publicMarket(r, st.get(r.pda));
        return { pda: m.pda, question: m.question, dir: m.dir, strike: m.strike, spot: m.spot,
          distance: m.strike / m.spot - 1, distanceNow: price ? m.strike / price - 1 : null,
          fair: m.fair, crowd: m.crowd, poolLiquidity: m.poolLiquidity, trades: m.trades, touchedAt: m.touchedAt, endAt: m.endAt };
      }) });
    }
    return { ladder: rows[0].ladder, endAt: rows[0].end_at, liquidity: LADDER_LIQUIDITY, coins };
  }

  return { tick, api };
}
