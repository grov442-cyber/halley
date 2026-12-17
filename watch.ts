/* Halley Watch: public perp wallets as a live test bed (11.12.2026).
   A registry of known traders (Hyperliquid's busiest accounts first: that is where BTC size is; then Jupiter's and
   Phoenix's top traders), a snapshot of every open position each hour, and the events between snapshots: opened,
   increased, reduced, margin added or pulled, closed, liquidated. A liquidation is taken from the venue when it says so
   (Hyperliquid marks liquidation fills); otherwise from the price path against the last liquidation price. The pricing
   rounds use this registry, and every event keeps the last odds Halley gave before it, so the record shows what the
   trader did and what Halley had said. Positions, not people: nothing here names anyone. */

type Q = (sql: string, params?: any[]) => Promise<any[]>;
const HL = "https://api.hyperliquid.xyz/info";
async function hl(body: any, ms = 10000) {
  const r = await fetch(HL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error("hyperliquid_" + r.status);
  return r.json();
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export const WATCH_COINS = ["BTC", "SOL", "ETH"];

export async function migrateWatch(q: Q) {
  await q(`create table if not exists watch_wallets (
    address text primary key, venue text not null, source text not null, account_usd double precision,
    added_at timestamptz not null default now(), seen_at timestamptz, active boolean not null default true)`);
  await q(`create table if not exists pos_snapshots (
    id bigserial primary key, wallet text not null, venue text not null, coin text not null, side text not null,
    size_usd double precision, leverage double precision, collateral_usd double precision, entry double precision,
    mark double precision, liq_price double precision, p24 double precision, made_at timestamptz not null default now())`);
  await q(`create index if not exists pos_snapshots_key on pos_snapshots (wallet, venue, coin, side, made_at desc)`);
  await q(`create index if not exists pos_snapshots_at on pos_snapshots (made_at)`);
  await q(`create table if not exists pos_events (
    id bigserial primary key, wallet text not null, venue text not null, coin text not null, side text not null,
    kind text not null, at timestamptz not null default now(), size_before double precision, size_after double precision,
    liq_before double precision, liq_after double precision, mark double precision, p24_before double precision,
    p24_at timestamptz, how text)`);
  await q(`create index if not exists pos_events_at on pos_events (at desc)`);
  // public warnings (posted in X): the position as it was priced, then what happened within 24 hours
  await q(`create table if not exists watch_warnings (
    id serial primary key, wallet text not null, venue text not null, coin text not null, side text not null,
    size_usd double precision, leverage double precision, liq_price double precision, mark double precision, p24 double precision,
    snap_at timestamptz not null, posted_at timestamptz, touched boolean, touched_at timestamptz, low double precision,
    fate text, fate_at timestamptz, settled_at timestamptz, unique (wallet, venue, coin, side, snap_at))`);
  // the first two warnings, 14.12.2026 (both from the 17:54 UTC round)
  for (const [size, posted] of [[198815, "2026-12-14T18:13:00Z"], [405095, "2026-12-14T20:30:00Z"]] as const)
    await q(`insert into watch_warnings (wallet, venue, coin, side, size_usd, leverage, liq_price, mark, p24, snap_at, posted_at)
      select wallet, venue, coin, side, size_usd, leverage, liq_price, mark, p24, made_at, $2 from pos_snapshots
      where venue = 'jupiter' and coin = 'BTC' and side = 'long' and round(size_usd) = $1
        and made_at between '2026-12-14T17:50Z' and '2026-12-14T18:00Z' order by p24 is null, made_at desc limit 1
      on conflict do nothing`, [size, posted]);
  // each priced position points at its check, the line that went into a Solana commit (positionRound sets it; older rows
  // are matched once on coin, mark and liquidation price, which the check copies exactly)
  await q(`alter table pos_snapshots add column if not exists check_id bigint`);
  await q(`create index if not exists pos_events_key on pos_events (wallet, venue, coin, side, at)`);
  await q(`create index if not exists pos_snapshots_ledger on pos_snapshots (made_at desc) where p24 >= 0.3`);
  await q(`update pos_snapshots s set check_id = c.id from checks c where s.check_id is null and s.p24 is not null and c.run = 'pos' and c.model = 'engine'
    and c.asset = s.coin and c.level = s.liq_price and c.spot = s.mark and c.made_at between s.made_at and s.made_at + interval '2 hours'`);
  // a warning seeded from a round's first, not yet priced row gives way to the priced row of the same round
  await q(`delete from watch_warnings w where w.p24 is null and exists (select 1 from watch_warnings x where x.wallet = w.wallet and x.venue = w.venue
    and x.coin = w.coin and x.side = w.side and x.p24 is not null and x.snap_at > w.snap_at and x.snap_at < w.snap_at + interval '15 minutes')`);
}

/** Settle each warning once its 24 hours are over: was the liquidation price touched (15-minute candles), and what did the
    position do (the first event Watch logged for it in the window, or still open). */
export async function settleWarnings(q: Q) {
  const rows = await q(`select * from watch_warnings where settled_at is null and snap_at < now() - interval '24 hours 20 minutes'`);
  for (const w of rows) {
    const from = new Date(w.snap_at).getTime(), to = from + 24 * 3600e3;
    const ks = await hl({ type: "candleSnapshot", req: { coin: w.coin, interval: "15m", startTime: from - 15 * 60e3, endTime: to } }).catch(() => null);
    if (!Array.isArray(ks) || !ks.length) continue;
    const hit = ks.find((k: any) => w.side === "long" ? Number(k.l) <= w.liq_price : Number(k.h) >= w.liq_price);
    const low = w.side === "long" ? Math.min(...ks.map((k: any) => Number(k.l))) : Math.max(...ks.map((k: any) => Number(k.h)));
    const [ev] = await q(`select kind, at from pos_events where wallet = $1 and venue = $2 and coin = $3 and side = $4 and at > $5 and at <= $5 + interval '24 hours 30 minutes'
      and kind in ('liquidated','closed','reduced','margin_added') order by at limit 1`, [w.wallet, w.venue, w.coin, w.side, w.snap_at]);
    let fate = ev?.kind ?? null, fateAt = ev?.at ?? null;
    if (!fate) {
      const [still] = await q(`select made_at from pos_snapshots where wallet = $1 and venue = $2 and coin = $3 and side = $4 and made_at >= $5 + interval '23 hours' order by made_at limit 1`, [w.wallet, w.venue, w.coin, w.side, w.snap_at]);
      fate = still ? "still_open" : "unknown";
    }
    await q(`update watch_warnings set touched = $2, touched_at = $3, low = $4, fate = $5, fate_at = $6, settled_at = now() where id = $1`,
      [w.id, Boolean(hit), hit ? new Date(Number(hit.t)) : null, low, fate, fateAt]);
  }
}

/** Registry: Hyperliquid's leaderboard (busiest week by volume, account over $100K), plus the venue readers' examples. */
export async function fillRegistry(q: Q, examples: () => Promise<any[]>) {
  let added = 0;
  try {
    const r = await fetch("https://stats-data.hyperliquid.xyz/Mainnet/leaderboard", { signal: AbortSignal.timeout(90000) });
    const txt = await r.text();
    const rows: { a: string; v: number; w: number }[] = [];
    const re = /"ethAddress":\s*"(0x[0-9a-f]{40})",\s*"accountValue":\s*"([\d.]+)",\s*"windowPerformances":\s*\[\s*\[\s*"day"[^\]]*\],\s*\[\s*"week",\s*\{[^}]*"vlm":\s*"([\d.]+)"/g;
    for (let m; (m = re.exec(txt)); ) rows.push({ a: m[1], v: Number(m[2]), w: Number(m[3]) });
    const pick = rows.filter(x => x.v >= 1e5).sort((x, y) => y.w - x.w).slice(0, 200);
    for (const x of pick) {
      const [ins] = await q(`insert into watch_wallets (address, venue, source, account_usd) values ($1,'hyperliquid','hl-leaderboard',$2)
        on conflict (address) do update set account_usd = excluded.account_usd, active = true returning (xmax = 0) fresh`, [x.a, x.v]);
      if (ins?.fresh) added++;
    }
  } catch (e) { console.error("watch registry hl", (e as Error)?.message); }
  try {
    for (const w of await examples()) {
      const [ins] = await q(`insert into watch_wallets (address, venue, source) values ($1,$2,'top-traders') on conflict (address) do nothing returning 1 fresh`, [w.address, w.venue]);
      if (ins) added++;
    }
  } catch (e) { console.error("watch registry sol", (e as Error)?.message); }
  const [{ n }] = await q(`select count(*)::int n from watch_wallets where active`);
  console.log("watch registry", n, "wallets,", added, "new");
  return n;
}

async function hlCandles(coin: string, from: number, to: number) {
  const c = await hl({ type: "candleSnapshot", req: { coin, interval: "15m", startTime: from, endTime: to } }).catch(() => []);
  return (c ?? []).map((k: any) => ({ lo: Number(k.l), hi: Number(k.h) }));
}
/** Was the last liquidation price reached between two moments? (15-minute highs and lows on Hyperliquid) */
async function pathReached(coin: string, side: string, liq: number, from: number, to: number) {
  const ks = await hlCandles(coin, from, to);
  if (!ks.length) return null;
  return side === "long" ? ks.some((k: any) => k.lo <= liq) : ks.some((k: any) => k.hi >= liq);
}
async function hlLiquidated(addr: string, coin: string, from: number) {
  const fills = await hl({ type: "userFillsByTime", user: addr, startTime: from }).catch(() => null);
  if (!Array.isArray(fills)) return null;
  // only fills where this account was the one liquidated (a liquidator's fills carry the same flag)
  const me = addr.toLowerCase();
  return fills.some((f: any) => f.coin === coin && f.liquidation && String(f.liquidation.liquidatedUser ?? "").toLowerCase() === me);
}

/** One snapshot of every watched wallet, and the events since the previous one. */
export async function snapshotRound(q: Q, positionsOf: (a: string) => Promise<any>) {
  const wallets = await q(`select address, venue from watch_wallets where active order by (venue = 'hyperliquid') desc, account_usd desc nulls last`);
  const now = new Date();
  let pos = 0, ev = 0, err = 0;
  const mids: Record<string, string> = await hl({ type: "allMids" }).catch(() => ({}));
  // Hyperliquid read directly (one price list per round, one light call per wallet); Solana wallets through the venue readers
  const read = async (a: string) => a.startsWith("0x")
    ? ((await hl({ type: "clearinghouseState", user: a })).assetPositions ?? []).map(({ position: p }: any) => {
        const qty = Number(p.szi);
        return { venue: "hyperliquid", coin: p.coin, side: qty > 0 ? "long" : "short", sizeUsd: Number(p.positionValue), leverage: Number(p.leverage?.value) || null,
          collateralUsd: Number(p.marginUsed), entry: Number(p.entryPx), mark: Number(mids[p.coin]) || null, liquidationPrice: p.liquidationPx != null ? Number(p.liquidationPx) : null };
      }).filter((p: any) => p.sizeUsd > 0)
    : (await positionsOf(a)).positions;
  for (const w of wallets) {
    let cur: any[];
    try { cur = (await read(w.address)).filter((p: any) => WATCH_COINS.includes(String(p.coin).toUpperCase())); }
    catch { err++; await sleep(300); continue; }
    await q(`update watch_wallets set seen_at = now() where address = $1`, [w.address]);
    const prev = await q(`select distinct on (venue, coin, side) * from pos_snapshots where wallet = $1 and made_at > now() - interval '3 hours'
      order by venue, coin, side, made_at desc`, [w.address]);
    const key = (p: any) => `${p.venue}|${String(p.coin).toUpperCase()}|${p.side}`;
    const [{ known }] = await q(`select exists (select 1 from pos_snapshots where wallet = $1) known`, [w.address]);   // first sighting is not an event
    const seen = new Set<string>();
    for (const p of cur) {
      const coin = String(p.coin).toUpperCase(), k = key(p); seen.add(k);
      const size = Number(p.sizeUsd) || null, liq = Number(p.liquidationPrice) || null, mark = Number(p.mark) || null;
      await q(`insert into pos_snapshots (wallet, venue, coin, side, size_usd, leverage, collateral_usd, entry, mark, liq_price, made_at)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [w.address, p.venue, coin, p.side, size, Number(p.leverage) || null, Number(p.collateralUsd) || null, Number(p.entry) || null, mark, liq, now]);
      pos++;
      const b = prev.find((x: any) => `${x.venue}|${x.coin}|${x.side}` === k);
      let kind: string | null = null;
      if (!b) kind = known ? "opened" : null;
      else if (size && b.size_usd && size > b.size_usd * 1.1) kind = "increased";
      else if (size && b.size_usd && size < b.size_usd * 0.9) kind = "reduced";
      else if (liq && b.liq_price && mark) {
        const d0 = Math.abs(Math.log(b.liq_price / mark)), d1 = Math.abs(Math.log(liq / mark));
        if (d1 > d0 * 1.1 + 0.002) kind = "margin_added"; else if (d1 < d0 * 0.9 - 0.002) kind = "margin_pulled";
      }
      if (kind) { await logEvent(q, w.address, p.venue, coin, p.side, kind, b, size, liq, mark); ev++; }
    }
    for (const b of prev) {
      if (seen.has(`${b.venue}|${b.coin}|${b.side}`)) continue;
      // gone since the last snapshot: liquidated or closed
      const from = +new Date(b.made_at);
      let liquidated: boolean | null = null, how = "venue";
      if (b.venue === "hyperliquid") liquidated = await hlLiquidated(w.address, b.coin, from);
      if (liquidated == null && b.liq_price) { liquidated = await pathReached(b.coin, b.side, Number(b.liq_price), from, +now); how = "price path"; }
      await logEvent(q, w.address, b.venue, b.coin, b.side, liquidated ? "liquidated" : "closed", b, null, null, null, liquidated == null ? "unknown" : how);
      ev++;
    }
    await sleep(250);
  }
  console.log("watch snapshot", wallets.length, "wallets,", pos, "positions,", ev, "events,", err, "unread");
}
async function logEvent(q: Q, wallet: string, venue: string, coin: string, side: string, kind: string, b: any, size: number | null, liq: number | null, mark: number | null, how: string | null = null) {
  const [pr] = await q(`select p24, made_at from pos_snapshots where wallet = $1 and venue = $2 and coin = $3 and side = $4 and p24 is not null order by made_at desc limit 1`, [wallet, venue, coin, side]);
  await q(`insert into pos_events (wallet, venue, coin, side, kind, size_before, size_after, liq_before, liq_after, mark, p24_before, p24_at, how)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [wallet, venue, coin, side, kind, b?.size_usd ?? null, size, b?.liq_price ?? null, liq, mark, pr?.p24 ?? null, pr?.made_at ?? null, how]);
}

/** Re-check recorded Hyperliquid liquidations with the rule above; ones that fail it become closes. */
export async function recheckLiquidations(q: Q) {
  const rows = await q(`select id, wallet, coin, at, size_before from pos_events where kind = 'liquidated' and venue = 'hyperliquid' and how = 'venue' and at > now() - interval '9 days'`);
  let fixed = 0;
  for (const r of rows) {
    const from = +new Date(r.at) - 4 * 3600e3;
    const ok = await hlLiquidated(r.wallet, r.coin, from);
    if (ok === false) { await q(`update pos_events set kind = 'closed', how = 'rechecked' where id = $1`, [r.id]); fixed++; }
    await sleep(300);
  }
  console.log("watch recheck", rows.length, "liquidations,", fixed, "were closes");
}

/** Public summary: the registry, and what happened to positions against the odds Halley gave before. */
export async function watchSummary(q: Q) {
  const [reg] = await q(`select count(*)::int wallets, count(*) filter (where venue = 'hyperliquid')::int hl, count(seen_at)::int read from watch_wallets where active`);
  const [snap] = await q(`select count(*)::int n, count(distinct wallet)::int wallets, max(made_at) last,
    count(*) filter (where coin = 'BTC')::int btc, coalesce(sum(size_usd) filter (where made_at = (select max(made_at) from pos_snapshots where made_at < now() - interval '15 minutes')), 0)::float8 open_usd
    from pos_snapshots where made_at > now() - interval '7 days'`);
  const kinds = await q(`select kind, count(*)::int n from pos_events where at > now() - interval '7 days' group by kind order by n desc`);
  const bands = await q(`select case when p24_before < 0.05 then 'under 5%' when p24_before < 0.3 then '5-30%' else '30% and up' end band,
      count(*)::int gone, count(*) filter (where kind = 'liquidated')::int liquidated,
      count(*) filter (where kind = 'closed')::int closed
    from pos_events where kind in ('liquidated','closed') and p24_before is not null and p24_at > at - interval '30 hours' group by 1 order by 1`);
  const acted = await q(`select count(*) filter (where kind in ('reduced','margin_added','closed'))::int safer, count(*)::int n
    from pos_events where p24_before >= 0.3 and p24_at > at - interval '30 hours'`);
  const recent = await q(`select venue, coin, side, kind, at, size_before, liq_before, mark, p24_before, how from pos_events
    where kind in ('liquidated','margin_added','reduced') order by at desc limit 12`);
  // open positions Halley prices at 30%+ to be liquidated within a day, from the last priced round (no addresses)
  const atRisk = await q(`select distinct on (wallet, venue, coin, side) venue, coin, side, size_usd, leverage, liq_price, mark, p24, made_at
    from pos_snapshots where p24 >= 0.3 and made_at > now() - interval '7 hours' order by wallet, venue, coin, side, made_at desc`);
  atRisk.sort((x: any, y: any) => y.p24 - x.p24 || y.size_usd - x.size_usd);
  const warnings = await q(`select id, venue, coin, side, size_usd, leverage, liq_price, mark, p24, snap_at, posted_at, touched, touched_at, low, fate, fate_at, settled_at
    from watch_warnings order by snap_at desc limit 50`);
  return { warnings, atRisk: atRisk.slice(0, 15), registry: reg, snapshots: snap, events7d: kinds, byOdds: bands, highOddsAfter: acted[0] ?? null, recent, note: "positions, not people: wallets are kept internal" };
}

/** The ledger: every position Halley priced at 30% or more to be liquidated within 24 hours, with the Solana commit that
    holds those odds, whether the liquidation price was then touched (CoinGecko's hourly path, the same rule as every
    check) and the first thing the trader did. Times: snap_at = when the position was read from the venue; check_at = when
    Halley priced it (up to an hour later, from that reading); commit_at = when the odds were on Solana (minutes later).
    A row counts only if nothing happened to the position between pricing and the commit: otherwise the outcome had
    started before the odds were on record, so it is shown, marked early, and left out of the totals. Each pricing round
    is its own forecast, so a position that stays at risk shows up once per round. No wallets. */
const EV = `e.wallet = s.wallet and e.venue = s.venue and e.coin = s.coin and e.side = s.side`;
const LEDGER_FROM = `from pos_snapshots s join checks c on c.id = s.check_id
    left join lateral (select id, at, tx, seal_tx, seal_index from commits where kind = 'checks' and tx is not null and c.id between first_id and last_id order by id limit 1) cm on true
    left join lateral (select kind, at from pos_events e where ${EV} and e.at > c.made_at and e.at <= c.made_at + interval '24 hours 30 minutes'
      and e.kind in ('liquidated','closed','reduced','margin_added') order by e.at limit 1) ev on true`;
const EARLY = `(cm.tx is null or (ev.at is not null and ev.at <= cm.at))`;
export async function watchLedger(q: Q) {
  const rows = await q(`select s.id, s.venue, s.coin, s.side, s.size_usd, s.leverage, s.liq_price, s.mark, s.p24, s.made_at snap_at,
      c.id check_id, c.made_at check_at, c.due_at, c.touched, c.resolved_at,
      cm.id commit_id, cm.at commit_at, cm.tx, cm.seal_tx, cm.seal_index, ev.kind fate, ev.at fate_at, ${EARLY} early
    ${LEDGER_FROM}
    where s.p24 >= 0.3 and c.made_at > now() - interval '14 days' order by c.made_at desc, s.p24 desc limit 300`);
  const [all] = await q(`select count(*)::int n, count(*) filter (where ${EARLY})::int early, count(*) filter (where not ${EARLY})::int counted,
      count(c.touched) filter (where not ${EARLY})::int settled, count(*) filter (where c.touched and not ${EARLY})::int touched,
      avg(s.p24) filter (where c.touched is not null and not ${EARLY})::float8 said,
      count(*) filter (where c.touched is not null and not ${EARLY} and exists (select 1 from pos_events e where ${EV} and e.kind = 'liquidated'
        and e.at > cm.at and e.at <= c.made_at + interval '24 hours 30 minutes'))::int liquidated,
      percentile_cont(0.5) within group (order by extract(epoch from cm.at - c.made_at))::float8 commit_lag_s,
      max(extract(epoch from cm.at - c.made_at))::float8 commit_lag_max_s
    ${LEDGER_FROM}
    where s.p24 >= 0.3`);
  return { rows, total: all,
    verify: "GET /api/commits/<commit_id> returns the exact lines that were hashed; the check_id line holds these odds. Hash the lines with SHA-256 and compare with the memo of the transaction on Solana devnet.",
    times: "snap_at: position read from the venue. check_at: Halley priced it. commit_at: the odds were in a Solana memo. fate_at: the first change Watch logged after pricing.",
    note: "touched = the liquidation price was reached within 24 hours of check_at on CoinGecko's hourly path (an hourly path cannot say if a touch fell in the minutes before commit_at). early = the position changed before its commit, or no commit: shown, not counted." };
}
