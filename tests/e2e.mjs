// End-to-end test of Halley on the live site, as a new user would go through it.
// A fresh devnet wallet is made here, signs in, gets test funds, insures a position on a 10-minute market,
// takes both sides, waits for Halley to settle it on CoinGecko, claims, and checks the account and alerts.
// Run: node tests/e2e.mjs [https://halley.live]   (optional env TT = bot token for the Telegram auth check; never printed)
import { Keypair } from '@solana/web3.js';
import { createPrivateKey, sign, createHmac } from 'node:crypto';

const BASE = process.argv[2] || 'https://halley.live';
const results = [];
let cookie = '';
const t0 = Date.now();
const log = (ok, step, info = '') => { results.push({ ok, step, info }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${step}${info ? '  · ' + info : ''}`); };
async function api(path, opts = {}) {
  const r = await fetch(BASE + path, { ...opts, headers: { 'content-type': 'application/json', origin: BASE, ...(cookie ? { cookie } : {}), ...(opts.headers || {}) } });
  const sc = r.headers.get('set-cookie'); if (sc && sc.startsWith('hl_s=')) cookie = sc.split(';')[0];
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j, headers: r.headers };
}
const post = (p, b = {}) => api(p, { method: 'POST', body: JSON.stringify(b) });
async function step(name, fn) {
  try { const info = await fn(); log(true, name, info ?? ''); return true; }
  catch (e) { log(false, name, e.message); return false; }
}
const must = (c, m) => { if (!c) throw new Error(m); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const kp = Keypair.generate(), address = kp.publicKey.toBase58();
const priv = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(kp.secretKey.slice(0, 32))]), format: 'der', type: 'pkcs8' });
const ed = bytes => sign(null, Buffer.from(bytes), priv);
async function signAndSubmit(action, pda, amount) {
  const p = await post('/api/trade', { pda, action, amount });
  must(p.status === 200, `trade ${action}: ${p.status} ${p.j.error ?? ''}`);
  const sig = ed(Buffer.from(p.j.message, 'base64')).toString('base64');
  const s = await post('/api/submit', { ref: p.j.ref, tx: p.j.tx, signature: sig });
  must(s.status === 200 && s.j.signature, `submit ${action}: ${s.status} ${s.j.error ?? ''}`);
  return { sig: s.j.signature, summary: p.j.summary };
}

console.log(`Halley end-to-end on ${BASE}\nwallet ${address}\n`);

/* 1. the public site */
await step('site, mini app and security headers', async () => {
  const h = await fetch(BASE + '/'); const tg = await fetch(BASE + '/tg/');
  must(h.ok && tg.ok, 'pages not served');
  const csp = tg.headers.get('content-security-policy') || '';
  must(/frame-ancestors[^;]*telegram\.org/.test(csp), 'mini app cannot be framed by Telegram');
  must(/frame-ancestors 'none'/.test(h.headers.get('content-security-policy') || ''), 'site can be framed');
  return 'site, /tg/ and CSP ok';
});
await step('data and engine are connected', async () => {
  const { j } = await api('/api/health');
  must(j.data && j.engine === 'ok', `data ${j.data}, engine ${j.engine}`);
  return `model ${j.model}`;
});
let example;
await step('live wallets with open positions (Jupiter top traders)', async () => {
  const { j } = await api('/api/positions/examples');
  must(j.wallets?.length, 'no example wallets'); example = j.wallets[0].address;
  return `${j.wallets.length} wallets`;
});
let pos;
await step('read a wallet: positions priced by the engine', async () => {
  const { status, j } = await api('/api/positions?address=' + example);
  must(status === 200 && j.positions.length, 'no positions');
  pos = j.positions.find(p => p.covered && p.liquidation && !p.liquidation.note);
  must(pos, 'no priced position');
  const [a, b, c] = pos.liquidation.touch;
  must([a, b, c].every(x => x == null || (x >= 0 && x <= 1)), 'probability outside 0..1');
  must((a ?? 0) <= (b ?? 0) + 1e-9 && (b ?? 0) <= (c ?? 1) + 1e-9, `odds not rising with time: ${a} ${b} ${c}`);
  must(pos.policies.length === 4 && pos.policies.every(p => p.costUsdc == null || p.costUsdc >= 0), 'policies missing');
  return `${pos.coin} ${pos.side} ${(+pos.leverage).toFixed(1)}x, liq ${pos.liquidation.price}, 4h/24h/7d ${[a, b, c].map(x => x == null ? 'far' : (x * 100).toFixed(2) + '%').join(' / ')}`;
});
await step('Hyperliquid address is read', async () => {
  const { status, j } = await api('/api/positions?address=0x0000000000000000000000000000000000000001');
  must(status === 200 && j.kind === 'evm', `${status} ${j.error ?? ''}`);
  return `${j.positions.length} positions (empty test address)`;
});
await step('check a trade before opening it', async () => {
  const { status, j } = await api('/api/check?asset=c:SOL&side=long&leverage=10&days=7');
  must(status === 200, `${status} ${j.error ?? ''}`);
  must(j.liquidation.touch > 0 && j.liquidation.touch < 1 && j.liquidation.maxLeverage, 'no risk or safe leverage');
  return `SOL long 10x 7d: ${(j.liquidation.touch * 100).toFixed(1)}%, safe up to ${j.liquidation.maxLeverage}x`;
});
await step('long tail token priced from CoinGecko history', async () => {
  const mint = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';   // POPCAT, a Solana token priced from its own pool history
  const { status, j } = await api(`/api/check?asset=${mint}&side=long&leverage=3&days=3`);
  must(status === 200, `${status} ${j.error ?? ''}`);
  return `POPCAT (mint) long 3x 3d: ${(j.liquidation.touch * 100).toFixed(1)}% (${j.liquidation.source ?? 'engine'})`;
});
await step('sell cover: crowd against the engine', async () => {
  const { status, j } = await api('/api/underwrite');
  must(status === 200, `${status}`);
  const rows = j.rows ?? j.markets ?? j;
  return `${Array.isArray(rows) ? rows.length : 0} live markets scored`;
});
await step('track record: tests are running', async () => {
  const { j } = await api('/api/quality');
  must(j.back?.progress && j.fwd, 'no quality data');
  return `history ${j.back.progress.done}/${j.back.progress.total}, live logged ${j.fwd.logged}`;
});

/* 2. a new user with a wallet */
await step('sign in with the wallet (SIWS)', async () => {
  const n = await api('/api/auth/nonce?address=' + address);
  const sig = ed(Buffer.from(n.j.message)).toString('base64');
  const v = await post('/api/auth/verify', { ticket: n.j.ticket, signature: sig });
  must(v.status === 200 && cookie, `${v.status} ${v.j.error ?? ''}`);
  const me = await api('/api/me'); must(me.j.address === address, 'session not kept');
  return 'session cookie set';
});
await step('a forged signature is refused', async () => {
  const n = await api('/api/auth/nonce?address=' + address);
  const v = await post('/api/auth/verify', { ticket: n.j.ticket, signature: Buffer.alloc(64, 7).toString('base64') });
  must(v.status === 401, `got ${v.status}`);
  return '401';
});
await step('test funds from the faucet', async () => {
  const f = await post('/api/faucet');
  must(f.status === 200, `${f.status} ${f.j.error ?? ''}`);
  for (let i = 0; i < 10; i++) { await sleep(3000); const w = await api('/api/wallet'); if (w.j.usdc > 0) return `${w.j.usdc} mUSDC`; }
  throw new Error('no mUSDC arrived');
});
await step('account opens for the wallet', async () => {
  const a = await api('/api/account');
  must(a.status === 200 && a.j.address === address, `${a.status}`);
  return `alerts ${a.j.settings.alerts}, telegram ${a.j.telegram.linked ? 'linked' : 'not linked'}`;
});
await step('watch a wallet from the account', async () => {
  const a = await post('/api/account/watch', { address: example });
  must(a.status === 200 && a.j.watches.length === 1, `${a.status} ${a.j.error ?? ''}`);
  return `${a.j.watches[0].positions} open position(s) watched`;
});
await step('signal settings are saved and cleaned', async () => {
  const a = await post('/api/account/settings', { settings: { horizon: 4, thresholds: [2, 999, 10], everyMin: 7 } });
  must(a.j.settings.horizon === 4 && a.j.settings.thresholds.join() === '2,10' && a.j.settings.everyMin === 10, JSON.stringify(a.j.settings));
  return 'bad values dropped';
});

await step('free plan: one-minute checks are refused', async () => {
  const a = await post('/api/account/settings', { settings: { everyMin: 1 } });
  must(a.status === 200 && a.j.plan?.id === 'free' && a.j.settings.everyMin !== 1, JSON.stringify(a.j.plan) + ' ' + a.j.settings.everyMin);
  return `kept ${a.j.settings.everyMin} min, ${a.j.plan.wallets} wallets`;
});
await step('Pro plan paid in mUSDC with a wallet signature', async () => {
  const p = await post('/api/account/pro');
  must(p.status === 200 && p.j.summary?.to, `${p.status} ${p.j.error ?? ''}`);
  const s = await post('/api/submit', { ref: p.j.ref, tx: p.j.tx, signature: ed(Buffer.from(p.j.message, 'base64')).toString('base64') });
  must(s.status === 200 && s.j.plan === 'pro', `${s.status} ${s.j.error ?? ''}`);
  const a = await post('/api/account/settings', { settings: { everyMin: 1 } });
  must(a.j.plan.id === 'pro' && a.j.settings.everyMin === 1, JSON.stringify(a.j.plan));
  return `${p.j.summary.amount} mUSDC to the treasury, Pro until ${String(s.j.until).slice(0, 10)}, checks every minute`;
});

/* 3. insure, both sides, settle, claim */
let pda;
/* act: Pacifica testnet. Every venue message is signed by this wallet; Halley only relays what it built */
async function pacRun(body, tamper = false, url = '/api/pacifica/prepare') {
  const p = await post(url, body);
  if (p.status !== 200) return p;
  const signatures = p.j.steps.map(s => ed(Buffer.from(tamper ? s.message.replace('"symbol":"', '"symbol":"X') : s.message)).toString('base64'));
  const r = await post('/api/pacifica/submit', { ref: p.j.ref, signatures });
  return { ...r, prep: p.j };
}
const pacPos = async () => (await api('/api/positions?address=' + address)).j.positions?.filter(x => x.venue === 'pacifica') ?? [];
let pacOk = false;
await step('act: Pacifica testnet account funded (Halley pays the fee, the wallet signs)', async () => {
  const f = await post('/api/pacifica/fund');
  must(f.status === 200, `fund ${f.status} ${f.j.error ?? ''}`);
  const s = await post('/api/submit', { ref: f.j.ref, tx: f.j.tx, signature: ed(Buffer.from(f.j.message, 'base64')).toString('base64') });
  must(s.status === 200, `submit ${s.status} ${s.j.error ?? ''}`);
  let st; for (let k = 0; k < 40; k++) { st = (await api('/api/pacifica')).j; if (st.available >= 100) break; await sleep(2000); }
  must(st.registered && st.available >= 100, `not credited: ${JSON.stringify(st).slice(0, 160)}`);
  pacOk = true;
  return `${st.available.toFixed(0)} test USDC on Pacifica, deposit ${s.j.signature.slice(0, 8)}…`;
});
let safeLev = 0;
if (pacOk) {
  await step('act: leverage above the safe limit is refused by the server', async () => {
    const r = await post('/api/pacifica/prepare', { action: 'open', symbol: 'SOL', side: 'long', leverage: 20, days: 7, margin: 100 });
    must(r.status === 422 && r.j.error === 'above_safe_leverage' && r.j.safe >= 1, `${r.status} ${JSON.stringify(r.j)}`);
    safeLev = r.j.safe;
    return `20x refused, up to ${safeLev}x keeps 7d liquidation odds under 5%`;
  });
  await step('act: open SOL long on Pacifica at the safe leverage', async () => {
    const r = await pacRun({ action: 'open', symbol: 'SOL', side: 'long', leverage: safeLev, days: 7, margin: 100 });
    must(r.status === 200 && r.j.ok, `${r.status} ${JSON.stringify(r.j).slice(0, 200)}`);
    return `${r.prep.steps.length} messages signed (${r.prep.steps.map(s => s.label).join('; ')}), order ${r.j.orderId ?? '—'}`;
  });
  let pp;
  await step('act: the new position is read back and priced by the engine', async () => {
    for (let k = 0; k < 20 && !pp; k++) { pp = (await pacPos()).find(x => x.coin === 'SOL'); if (!pp) await sleep(2000); }
    must(pp, 'position not found');
    must(pp.liquidation?.price > 0 && pp.liquidation.touch?.length === 3, 'no risk card');
    return `${pp.side} ${(+pp.leverage).toFixed(1)}x ${pp.marginType}, liq ${pp.liquidation.price.toFixed(2)}, 7d ${(pp.liquidation.touch[2] * 100).toFixed(2)}%, plan ${pp.plan?.safe ? 'within limit' : 'over limit'}`;
  });
  await step('act: a cut is refused when the position is already safe', async () => {
    const r = await post('/api/pacifica/prepare', { action: 'reduce', symbol: 'SOL' });
    must(r.status === 409 && r.j.error === 'already_safe', `${r.status} ${r.j.error}`);
    return '409 already_safe';
  });
  await step('act: a signature over a changed message is refused', async () => {
    const r = await pacRun({ action: 'close', symbol: 'SOL' }, true);
    must(r.status === 400 && r.j.error === 'bad_signature', `${r.status} ${r.j.error}`);
    return '400 bad_signature, nothing relayed';
  });
  await step('act: close the position, signed by the wallet', async () => {
    const r = await pacRun({ action: 'close', symbol: 'SOL' });
    must(r.status === 200 && r.j.ok, `${r.status} ${JSON.stringify(r.j).slice(0, 200)}`);
    let left = true; for (let k = 0; k < 15 && left; k++) { await sleep(2000); left = (await pacPos()).some(x => x.coin === 'SOL'); }
    must(!left, 'still open');
    return 'closed, no Pacifica position left';
  });
  await step('act: limit entry with take-profit and stop, its fill chance priced, then cancelled', async () => {
    const px = (await api('/api/carry/quote?symbol=SOL&usd=100&days=1')).j.mark;
    const r = await pacRun({ action: 'limit', symbol: 'SOL', side: 'long', leverage: 2, days: 3, margin: 20, price: +(px * 0.9).toFixed(2), tp: +(px * 1.1).toFixed(2), stop: +(px * 0.85).toFixed(2), riskUsd: 2 });
    must(r.status === 200 && r.j.ok, `${r.status} ${JSON.stringify(r.j).slice(0, 200)}`);
    const sm = r.prep.summary;
    must(sm.sizedByRisk && sm.fillChance > 0 && sm.fillChance < 1 && sm.stopChance != null && sm.tpChance != null, JSON.stringify(sm).slice(0, 200));
    const o = (await api('/api/pacifica')).j.orders.find(x => x.type === 'limit' && x.symbol === 'SOL');
    must(o, 'order not listed');
    const c = await pacRun({ action: 'cancel', symbol: 'SOL', orderId: o.id });
    must(c.status === 200, `cancel ${c.status}`);
    return `${sm.amount} SOL sized so a stop-out loses about $2; fills ${(sm.fillChance * 100).toFixed(1)}%, stop ${(sm.stopChance * 100).toFixed(1)}%, target ${(sm.tpChance * 100).toFixed(1)}% in 3 days; cancelled`;
  });
  await step('earn: carry quote prices funding, fees, break-even and the liquidation chance', async () => {
    const q = (await api('/api/carry/quote?symbol=SOL&usd=300&days=7')).j;
    must(q.verdict && q.fees?.open > 0 && q.touch != null && q.leverage >= 1, JSON.stringify(q).slice(0, 200));
    return `${q.side} ${q.qty} SOL at ${q.leverage}x, ${q.hedge} hedge, fees back in ${Math.round(q.breakevenHours ?? 0)}h, 7d liquidation ${(q.touch * 100).toFixed(2)}%, expected ${q.expectedUsd.toFixed(2)} USD, verdict ${q.verdict}`;
  });
  let carryId = null;
  await step('earn: open a carry with the guard key (hedge held elsewhere)', async () => {
    const r = await pacRun({ symbol: 'SOL', usd: 300, days: 7, hedge: 'held', heldConfirm: true, auto: true }, false, '/api/carry/prepare');
    if (r.status === 422 && String(r.j.error).startsWith('carry_')) return `not opened: ${r.j.error} (Halley refuses carries that do not pay)`;
    must(r.status === 200 && r.j.carry, `${r.status} ${JSON.stringify(r.j).slice(0, 200)}`);
    carryId = r.j.carry;
    return `carry ${carryId}: ${r.prep.steps.map(s => s.label).join('; ')}`;
  });
  if (carryId) {
    await step('earn: the guard prices the carry within two minutes', async () => {
      let c; for (let k = 0; k < 30; k++) { c = (await api('/api/carry')).j.carries.find(x => x.id === carryId); if (c?.state?.at) break; await sleep(5000); }
      must(c?.state?.at, 'no guard state');
      return `liquidation ${c.state.liq?.toFixed(2)}, 4h ${(c.state.t4 * 100).toFixed(2)}%, 24h ${(c.state.t24 * 100).toFixed(2)}%, decision ${c.state.act}`;
    });
    await step('earn: close both legs, signed by the wallet', async () => {
      const r = await pacRun({ id: carryId }, false, '/api/carry/close');
      must(r.status === 200 && r.j.ok, `${r.status} ${JSON.stringify(r.j).slice(0, 200)}`);
      const c = (await api('/api/carry')).j.carries.find(x => x.id === carryId);
      must(c.status === 'closed', c.status);
      return `closed; funding ${c.result?.funding?.toFixed(4)}, fees ${c.result?.fees?.toFixed(4)} USD`;
    });
  }
  await step('guard: the agent key is revoked with one signature', async () => {
    const r = await pacRun({ action: 'revoke' }, false, '/api/agent/prepare');
    if (r.status === 404) return 'no key on file';
    must(r.status === 200 && r.j.ok, `${r.status} ${JSON.stringify(r.j).slice(0, 160)}`);
    must(!(await api('/api/pacifica')).j.agent, 'still listed');
    return 'revoked on Pacifica, sealed key wiped';
  });
  await step('court: Pacifica fills paired into round trips', async () => {
    const c = (await api('/api/court/trades?wallet=' + address)).j;
    must(c.trips >= 1, JSON.stringify(c).slice(0, 160));
    return `${c.fills} fills, ${c.trips} round trips, result ${c.pnl.toFixed(2)} USD, fees ${c.fees.toFixed(2)}`;
  });
}
await step('insure: open a 10-minute policy at the engine price', async () => {
  const r = await post('/api/insure', { asset: 'c:SOL', side: 'long', leverage: 60, days: 0 });
  must(r.status === 200 && r.j.pda, `${r.status} ${r.j.error ?? ''}`);
  pda = r.j.pda;
  return `${r.j.question} · fair ${(r.j.fair * 100).toFixed(2)}%`;
});
// a long-tail policy runs next to it: it settles on the pool's own minute candles from CoinGecko onchain
const POPCAT = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';
let tailPda;
await step('long tail: open a 10-minute POPCAT policy (issuer and pool checked)', async () => {
  const r = await post('/api/insure', { asset: POPCAT, side: 'long', leverage: 40, days: 0 });
  must(r.status === 200 && r.j.pda, `${r.status} ${r.j.error ?? ''}`);
  tailPda = r.j.pda;
  return `${r.j.question} · fair ${(r.j.fair * 100).toFixed(2)}%`;
});
if (pda) {
  // cover is capped at the position's margin (unverified margin: 50 mUSDC of payout), so first ask for too much
  let yesAmt = 0;
  await step('cover above the margin is refused, with the most allowed', async () => {
    const r = await post('/api/trade', { pda, action: 'buyYes', amount: 500 });
    must(r.status === 422 && r.j.error === 'over_cover' && r.j.maxAmount > 0, `${r.status} ${JSON.stringify(r.j).slice(0, 120)}`);
    yesAmt = Math.min(2, Math.floor(r.j.maxAmount * 0.9 * 100) / 100);
    return `over_cover, max ${r.j.maxAmount} mUSDC for ${r.j.coverUsdc} mUSDC of payout`;
  });
  await step('buy cover (YES) with a wallet signature', async () => { const r = await signAndSubmit('buyYes', pda, yesAmt); return `${r.summary.out.toFixed(2)} YES for ${yesAmt} mUSDC${r.summary.sponsored ? ', fee sponsored' : ''}`; });
  await step('sell cover (YES side taken by buying NO)', async () => { const r = await signAndSubmit('buyNo', pda, 1); return `${r.summary.out.toFixed(2)} NO for 1 mUSDC`; });
  await step('a transaction changed after signing is refused', async () => {
    const p = await post('/api/trade', { pda, action: 'buyNo', amount: 1 });
    const other = await post('/api/trade', { pda, action: 'buyNo', amount: 1.5 });
    const sig = ed(Buffer.from(p.j.message, 'base64')).toString('base64');
    const s = await post('/api/submit', { ref: p.j.ref, tx: other.j.tx, signature: sig });
    must(s.status === 400, `got ${s.status}`);
    return 'tx_changed';
  });
  await step('account shows the cover with cost and value', async () => {
    await sleep(12000);
    const c = await api('/api/account/cover');
    const row = c.j.rows?.find(r => r.pda === pda);
    must(row, 'policy not in account');
    must(Math.abs(row.spent - (yesAmt + 1)) < 1e-6 && row.side === 'both', `spent ${row.spent}, side ${row.side}`);
    return `spent ${row.spent}, worth ${row.value.toFixed(2)}, status ${row.status}`;
  });
  let settled = null;
  await step('Halley settles it on CoinGecko after the close', async () => {
    for (let i = 0; i < 40; i++) {
      const m = await api('/api/market?pda=' + pda);
      if (m.j.settledAt) { settled = m.j; return `${m.j.outcome.toUpperCase()} at ${m.j.settlePrice} (${Math.round((Date.parse(m.j.settledAt) - Date.parse(m.j.endAt)) / 1000)} s after close)`; }
      await sleep(30000);
    }
    throw new Error('not settled 20 minutes after the close');
  });
  if (settled) {
    await step('settlement alert reaches the account feed', async () => {
      for (let i = 0; i < 6; i++) { const a = await api('/api/account/alerts'); const s = a.j.alerts?.find(x => x.kind === 'settled'); if (s) return s.text.split('\n')[0]; await sleep(10000); }
      throw new Error('no settled alert');
    });
    await step('claim the winning side', async () => {
      for (let i = 0; i < 10; i++) {                         // the chain may lag the database by a few seconds
        const p = await post('/api/trade', { pda, action: 'claim' });
        if (p.status === 409) { await sleep(6000); continue; }
        must(p.status === 200, `${p.status} ${p.j.error ?? ''}`);
        const sig = ed(Buffer.from(p.j.message, 'base64')).toString('base64');
        const s = await post('/api/submit', { ref: p.j.ref, tx: p.j.tx, signature: sig });
        must(s.status === 200, `${s.status} ${s.j.error ?? ''}`);
        return 'claimed on chain';
      }
      throw new Error('not resolved on chain');
    });
    if (tailPda) await step('long tail settled on CoinGecko onchain minute candles', async () => {
      for (let i = 0; i < 30; i++) {
        const m = await api('/api/market?pda=' + tailPda);
        if (m.j.outcome) { must(/minute/.test(m.j.settleProof?.from ?? '') || m.j.settleProof?.from === 'opening price', JSON.stringify(m.j.settleProof)); return `${m.j.outcome.toUpperCase()} at ${m.j.settlePrice}, ${m.j.settleProof.from} ${m.j.settleProof.at?.slice(11, 16)} UTC, ${m.j.settleProof.points ?? 0} candles`; }
        await sleep(10000);
      }
      throw new Error('not settled');
    });
    await step('account shows the result', async () => {
      await sleep(12000);
      const c = await api('/api/account/cover'); const row = c.j.rows.find(r => r.pda === pda);
      must(row && row.outcome, 'no outcome');
      return `${row.outcome.toUpperCase()}, paid ${row.spent}, got back ${row.payout.toFixed(2)}, result ${row.pnl >= 0 ? '+' : ''}${row.pnl.toFixed(2)}, status ${row.status}`;
    });
  }
}

/* 4. Telegram mini app auth */
await step('profile adds it up', async () => {
  const a = await api('/api/account/profile');
  must(a.status === 200 && a.j.plan.id === 'pro' && a.j.activity.trades >= 2 && a.j.insured.n >= 1, `${a.status} ${JSON.stringify(a.j.activity ?? a.j)}`);
  return `${a.j.activity.trades} trades, ${a.j.activity.volume.toFixed(2)} traded, net ${a.j.total.result.toFixed(2)}, plan ${a.j.plan.name}`;
});
await step('revenue: creator fees and Pro on the public page', async () => {
  const r = await api('/api/revenue');
  must(r.status === 200 && r.j.earned.creator > 0 && r.j.pro.payments >= 1, `${r.status}`);
  return `${r.j.earned.creator.toFixed(2)} in fees on ${r.j.volume.all.toFixed(0)} volume, ${r.j.earned.pro} from Pro (may lag 60 s)`;
});
if (process.env.TT) await step('mini app: Telegram signature accepted, forgery refused', async () => {
  const user = JSON.stringify({ id: 1, first_name: 'E2E' }), auth = Math.floor(Date.now() / 1000);
  const data = new URLSearchParams({ auth_date: String(auth), user });
  const check = [...data.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(process.env.TT).digest();
  data.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  const ok = await api('/api/tg/me', { headers: { 'x-tg-init': data.toString() } });
  data.set('hash', '0'.repeat(64));
  const bad = await api('/api/tg/me', { headers: { 'x-tg-init': data.toString() } });
  must(ok.status === 200 && bad.status === 401, `good ${ok.status}, forged ${bad.status}`);
  data.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  const prof = await api('/api/tg/profile', { headers: { 'x-tg-init': data.toString() } });
  must(prof.status === 200 && prof.j.linked === false, `profile ${prof.status} ${JSON.stringify(prof.j).slice(0, 80)}`);
  return 'ok / 401, profile tab answers (chat not linked)';
});
await step('sign out', async () => { await post('/api/auth/logout'); cookie = ''; const a = await api('/api/account'); must(a.status === 401, `${a.status}`); return 'account closed to the public'; });

const fails = results.filter(r => !r.ok);
console.log(`\n${results.length - fails.length} of ${results.length} passed in ${Math.round((Date.now() - t0) / 1000)} s`);
process.exit(fails.length ? 1 : 0);
