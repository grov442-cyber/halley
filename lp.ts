// Outside underwriters: anyone can add liquidity to a cover pool next to Halley, and every new policy is seeded a little
// above the model (the premium load), so the pool is not priced exactly at fair. LPs get none of the 2% swap fee: they earn
// the premium cover sells for over what it pays out, and carry that payout. Server side of public/lp.js.
import lpc from "./lp.cjs";        // CommonJS, same instances as server.ts's createRequire (one module cache)
import chain from "./chain.cjs";

/** Premium load on the seed price of a new policy: 1.5 points, less on small odds (a quarter of fair), in bps for createMarket. */
export const PREMIUM_LOAD = 0.015;
export function seedWithLoad(fair: number): number {
  const f = Number.isFinite(fair) ? Math.max(0, Math.min(1, fair)) : 0;
  return Math.max(100, Math.min(9900, Math.round((f + Math.min(PREMIUM_LOAD, f * 0.25)) * 10000)));
}

const LP_MIN = 1, LP_MAX = 500, LP_CUTOFF_MS = 30 * 60e3;
const PDA = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

interface LpDeps {
  q: (text: string, values?: unknown[]) => Promise<any[]>;
  getMarket: (pda: string) => Promise<any>;
  HttpError: new (status: number, msg: string) => Error;
  cache?: Map<string, unknown>;              // server.ts cache: the "cs:" chain states are dropped after a confirmed change
}

export function initLp(deps: LpDeps) {
  const { q, getMarket, HttpError, cache } = deps;
  const pending = new Map<string, { message: string; user: string; pda: string; action: string; amount: number; shares: number | null; exp: number; kind: string }>();
  const mine = new Map<string, { at: number; v: any }>();
  q(`create table if not exists lp_actions (id bigserial primary key, wallet text not null, pda text not null, action text not null,
    amount double precision, shares double precision, tx text unique, at timestamptz not null default now())`)
    .then(() => q(`create index if not exists lp_actions_wallet on lp_actions (wallet)`)).catch(e => console.error("lp table", e?.message));

  /** why a deposit is refused on this market, or null */
  const blocked = (m: any) => m.settledAt || m.outcome ? "market_closed" : m.resolvedOnChain ? "market_closed" : m.touchedAt ? "touched"
    : +new Date(m.endAt) - Date.now() < LP_CUTOFF_MS ? "lp_closing" : null;

  async function lpList(wallet: string) {
    if (!PDA.test(wallet)) throw new HttpError(400, "bad_address");
    const hit = mine.get(wallet); if (hit && Date.now() - hit.at < 15e3) return hit.v;
    const rows = await q(`select pda, question, symbol, mint, kind, end_at, settled_at, outcome, touched_at from markets
      where settled_at is null or settled_at > now() - interval '14 days' or pda in (select pda from lp_actions where wallet = $1)
      order by created_at desc limit 300`, [wallet]);
    const byPda = new Map(rows.map((r: any) => [r.pda, r]));
    const ps = rows.length ? await lpc.positions(wallet, rows.map((r: any) => r.pda)) : [];
    const out = ps.map((p: any) => {
      const r: any = byPda.get(p.pda), live = !r.settled_at && !p.resolved;
      const status = r.settled_at || p.resolved ? "settled" : r.touched_at ? "touched" : p.secondsLeft === 0 ? "closed" : "live";
      return { ...p, question: r.question, symbol: r.symbol, mint: r.mint, kind: r.kind ?? "close", endAt: r.end_at, outcome: r.outcome ?? p.winner,
        status, canDeposit: live && !r.touched_at && +new Date(r.end_at) - Date.now() >= LP_CUTOFF_MS };
    }).sort((a: any, b: any) => (a.status === "settled" ? 1 : 0) - (b.status === "settled" ? 1 : 0) || +new Date(a.endAt) - +new Date(b.endAt));
    const v = { wallet, positions: out, value: out.reduce((s: number, p: any) => s + p.value, 0), limits: { min: LP_MIN, max: LP_MAX, cutoffMinutes: LP_CUTOFF_MS / 60e3 } };
    mine.set(wallet, { at: Date.now(), v }); if (mine.size > 500) mine.delete(mine.keys().next().value!);
    return v;
  }

  async function lpPrepare(user: string, b: any) {
    const pda = String(b.pda ?? ""), action = String(b.action ?? ""), amount = Number(b.amount ?? 0), all = b.all === true;
    if (action !== "deposit" && action !== "withdraw") throw new HttpError(400, "bad_action");
    const m = await getMarket(pda);                      // only Halley's own markets
    if (action === "deposit") {
      const why = blocked(m); if (why) throw new HttpError(409, why);
      if (!(amount >= LP_MIN && amount <= LP_MAX)) throw new HttpError(400, "bad_lp_amount");
    } else if (!all && !(amount > 0 && amount <= 1e6)) throw new HttpError(400, "bad_lp_amount");
    const [{ n: today }] = await q(`select count(*)::int n from lp_actions where wallet = $1 and at > now() - interval '1 day'`, [user]).catch(() => [{ n: 99 }]);
    const t = await lpc.buildLp(user, pda, action, amount, { sponsor: today < 20, all });
    const ref = Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("hex");
    for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
    pending.set(ref, { message: t.message, user, pda, action: action === "deposit" ? "lpDeposit" : "lpWithdraw", amount: Number(t.summary?.amount) || amount,
      shares: Number(t.summary?.shares) || null, exp: Date.now() + 120e3, kind: "lp" });
    return { ref, tx: t.tx, message: t.message, summary: t.summary };
  }

  async function lpSubmit(user: string, b: any) {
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
    await q(`insert into lp_actions (wallet, pda, action, amount, shares, tx) values ($1,$2,$3,$4,$5,$6) on conflict do nothing`,
      [user, p.pda, p.action, p.amount || null, p.shares, sig]).catch(e => console.error("lp record", e?.message));
    mine.delete(user);
    cache?.forEach((_, k) => { if (k.startsWith("cs:")) cache.delete(k); });
    return { signature: sig, action: p.action, pda: p.pda };
  }

  return { lpList, lpPrepare, lpSubmit, seedWithLoad };
}
