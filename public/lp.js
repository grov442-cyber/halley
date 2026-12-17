// Halley: underwrite a cover pool. Outside LPs add liquidity next to Halley from their own wallet: the server builds the
// transaction (/api/lp/prepare), the wallet signs, the server relays only that message (/api/lp/submit).
// Standalone on purpose: app.js is a module and keeps its helpers to itself, so the few needed here are repeated.
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const n2 = v => Number(v || 0).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = p => (p * 100).toFixed(1) + '%';
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const b64 = u8 => btoa(String.fromCharCode(...u8));
async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: 'same-origin', ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || 'error'), { status: r.status, code: j.error });
  return j;
}
const ERR = { sign_in: 'Connect a wallet first.', touched: 'The level is touched: new liquidity is off on this pool.', lp_closing: 'Deposits close 30 minutes before the market closes.',
  market_closed: 'This market is closed.', bad_lp_amount: 'Amount between 1 and 500 mUSDC.', bad_amount: 'Amount between 1 and 500 mUSDC.', insufficient_funds: 'Not enough test funds. Use Get test mUSDC in the wallet menu.',
  no_position: 'You have no liquidity in this pool.', too_small: 'Amount too small.', pool_edge: 'This pool is at the edge of its price range and takes no new liquidity.',
  no_liquidity: 'The pool has no liquidity left.', tx_failed: 'The transaction failed on chain. Try again.', price_moved: 'The price moved. Try again.', expired: 'Took too long. Try again.',
  no_signer: 'Reconnect your wallet to sign.', not_found: 'Market not found.' };
const errText = e => ERR[e.code] || (/reject/i.test(e?.message) ? 'Rejected in the wallet.' : 'Something went wrong. Try again.');

/* who is signed in, and how to sign: the guest key made by app.js, or a Wallet Standard wallet */
let ME, WALLETS = [];
const me = async () => ME !== undefined ? ME : (ME = (await api('/api/me').catch(() => ({}))).address ?? null);
(() => {
  const reg = Object.freeze({ register: (...ws) => { ws.forEach(w => { if (w?.features?.['solana:signTransaction'] && !WALLETS.includes(w)) WALLETS.push(w); }); return () => {}; } });
  addEventListener('wallet-standard:register-wallet', ev => { try { ev.detail(reg); } catch {} });
  try { dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: reg })); } catch {}
})();
async function signBody(prep, address) {
  const saved = localStorage.getItem('halley-wallet') === 'guest' && localStorage.getItem('halley-guest');
  if (saved) {
    const j = JSON.parse(saved);
    if (j.address === address) {
      const key = await crypto.subtle.importKey('jwk', j.jwk, { name: 'Ed25519' }, false, ['sign']);
      return { ref: prep.ref, tx: prep.tx, signature: b64(new Uint8Array(await crypto.subtle.sign('Ed25519', key, unb64(prep.message)))) };
    }
  }
  const w = WALLETS.find(x => x.accounts?.some(a => a.address === address)) ?? WALLETS.find(x => x.name === localStorage.getItem('halley-wallet'));
  if (!w) throw Object.assign(new Error('no_signer'), { code: 'no_signer' });
  const acc = w.accounts?.find(a => a.address === address) ?? (await w.features['standard:connect'].connect()).accounts.find(a => a.address === address);
  if (!acc) throw Object.assign(new Error('no_signer'), { code: 'no_signer' });
  const [r] = await w.features['solana:signTransaction'].signTransaction({ account: acc, transaction: unb64(prep.tx), chain: 'solana:devnet' });
  return { ref: prep.ref, signed: b64(r.signedTransaction) };
}
async function lpRun(body, onStep) {
  const address = await me(); if (!address) throw Object.assign(new Error('sign_in'), { code: 'sign_in' });
  const prep = await api('/api/lp/prepare', { method: 'POST', body: JSON.stringify(body) });
  onStep?.('sign', prep.summary);
  const signed = await signBody(prep, address);
  onStep?.('send', prep.summary);
  const r = await api('/api/lp/submit', { method: 'POST', body: JSON.stringify(signed) });
  LP = null;
  return { ...r, summary: prep.summary };
}

/* the wallet's pools */
let LP = null;
async function myPools(force) {
  const address = await me(); if (!address) return null;
  if (!force && LP && Date.now() - LP.at < 10e3) return LP.v;
  const v = await api('/api/lp?wallet=' + address); LP = { at: Date.now(), v }; return v;
}
const NOTE = 'LPs earn the premium cover sells for and carry the payout if the level is touched. None of the 2% fee goes to LPs. When the level is touched, deposits close and Halley withdraws its own liquidity; yours stays in the pool until you withdraw it.';
const STATUS = { live: 'live', touched: 'touched', closed: 'closed', settled: 'settled' };
const css = document.createElement('style');
css.textContent = `.lp-box{margin-top:14px;padding-top:14px;border-top:1px solid var(--line,rgba(127,127,127,.2))}.lp-box h4{margin:0 0 6px;font-size:15px}
.lp-box .lp-note{margin:0 0 10px;font-size:12.5px;line-height:1.45}.lp-box .lp-pos{margin:0 0 10px;font-size:13px}.lp-box .mk-btns .btn{flex:1}
.lp-all{background:none;border:0;padding:0;color:inherit;text-decoration:underline;cursor:pointer;font:inherit}#lpRows .btn{padding:4px 10px;font-size:12.5px}`;
document.head.appendChild(css);

/* ---------- market view: "Underwrite this pool" ---------- */
function box() {
  let b = $('#lpBox');
  if (!b) { const f = $('#mkFacts'); if (!f) return null; b = document.createElement('div'); b.id = 'lpBox'; f.after(b); }
  return b;
}
const curPda = () => (location.pathname.match(/^\/m\/([1-9A-HJ-NP-Za-km-z]{32,44})$/) || [])[1] || null;
let shown = null, busy = false;
async function renderBox(force) {
  const b = box(); if (!b) return;
  const pda = $('#mscrim')?.classList.contains('on') ? curPda() : null;
  if (!pda) { b.innerHTML = ''; shown = null; return; }
  if (busy || (!force && shown === pda)) return;
  shown = pda;
  try {
    const [m, mine] = await Promise.all([api('/api/market?pda=' + pda), myPools(force).catch(() => null)]);
    if (curPda() !== pda) return;
    const pos = mine?.positions?.find(p => p.pda === pda);
    const closed = Boolean(m.outcome || m.resolvedOnChain), soon = Date.parse(m.endAt) - Date.now() < 30 * 60e3;
    const open = !closed && !m.touchedAt && !soon;
    if (!open && !pos) { b.innerHTML = ''; return; }
    const why = closed ? 'This market is closed: deposits are off.' : m.touchedAt ? 'The level is touched: deposits are off on this pool.' : soon ? 'Deposits close 30 minutes before the market closes.' : '';
    b.innerHTML = `<div class="lp-box"><h4>Underwrite this pool</h4><p class="t3 lp-note">${esc(NOTE)}</p>
      ${pos ? `<p class="lp-pos num">Your liquidity: ${n2(pos.value)} mUSDC now, ${pct(pos.poolShare)} of the pool. Pays ${n2(pos.ifYes)} if YES, ${n2(pos.ifNo)} if NO.</p>` : ''}
      ${why ? `<p class="t3 lp-pos">${esc(why)}</p>` : ''}
      ${open || pos ? `<label class="amt"><span>Amount</span><input id="lpAmt" type="number" min="1" max="500" step="1" value="${pos && !open ? Math.max(1, Math.floor(pos.value)) : 25}" inputmode="decimal"><span class="t3">mUSDC</span></label>
      <div class="mk-btns">${open ? '<button class="btn btn-2 btn-lg" id="lpDep">Deposit</button>' : ''}${pos ? '<button class="btn btn-2 btn-lg" id="lpWd">Withdraw</button>' : ''}</div>` : ''}
      <div class="t3 mk-q" id="lpMsg">${pos ? '<button type="button" class="lp-all" id="lpAll">Withdraw all</button>' : (mine ? 'Deposits from 1 to 500 mUSDC. Test funds only.' : 'Connect a wallet to underwrite this pool.')}</div></div>`;
    const go = (action, btn, all) => async () => {
      const amount = Number($('#lpAmt')?.value || 0), was = btn.textContent, msg = $('#lpMsg');
      busy = true; btn.disabled = true; btn.textContent = 'Signing…';
      try {
        const r = await lpRun({ pda, action, amount, all }, (step, s) => {
          btn.textContent = step === 'sign' ? 'Sign in wallet…' : 'Sending…';
          if (step === 'sign' && action === 'withdraw' && s) msg.textContent = `≈ ${n2(s.amount)} mUSDC out: ${n2(s.redeemed)} as mUSDC, the rest as YES and NO tokens`;
        });
        busy = false; await renderBox(true);
        const m2 = $('#lpMsg'); if (m2) m2.innerHTML = `${esc(action === 'deposit' ? 'Liquidity added.' : 'Liquidity withdrawn.')} <a href="https://solscan.io/tx/${esc(r.signature)}?cluster=devnet" target="_blank" rel="noopener">View transaction</a>`;
        loadPools(true);
      } catch (e) { busy = false; if (btn.isConnected) { btn.disabled = false; btn.textContent = was; } const m2 = $('#lpMsg'); if (m2) m2.textContent = errText(e); }
    };
    $('#lpDep') && ($('#lpDep').onclick = go('deposit', $('#lpDep'), false));
    $('#lpWd') && ($('#lpWd').onclick = go('withdraw', $('#lpWd'), false));
    $('#lpAll') && ($('#lpAll').onclick = go('withdraw', $('#lpWd') ?? $('#lpAll'), true));
  } catch { if (curPda() === pda) b.innerHTML = ''; shown = null; }
}
const mk = $('#mscrim');
if (mk) {
  new MutationObserver(() => renderBox()).observe(mk, { attributes: true, attributeFilter: ['class'] });
  const t = $('#mkTrade'); if (t) new MutationObserver(() => { if (!busy) renderBox(); }).observe(t, { childList: true });
}

/* ---------- underwrite view: "Your pools" ---------- */
function poolsSection() {
  let s = $('#lpPools');
  if (!s) {
    const sell = $('#sell'); if (!sell) return null;
    s = document.createElement('section'); s.id = 'lpPools'; s.dataset.view = 'cover';
    s.innerHTML = `<div class="sh"><div><h2>Your pools</h2><p>${esc(NOTE)}</p></div></div><div class="panel tbl"><table><thead><tr><th>Pool</th><th class="r">Deposited</th><th class="r">Value now</th><th class="r hide-m">If YES</th><th class="r hide-m">If NO</th><th class="r">Status</th><th class="r"></th></tr></thead><tbody id="lpRows"></tbody></table></div>`;
    sell.after(s);
    const sync = () => s.classList.toggle('v-on', sell.classList.contains('v-on'));
    sync(); new MutationObserver(sync).observe(sell, { attributes: true, attributeFilter: ['class'] });
  }
  return s.querySelector('#lpRows');
}
function openMarket(pda) {
  const row = document.querySelector(`#liveRows tr[data-pda="${pda}"], #sellRows tr[data-pda="${pda}"]`);
  if (row) row.click(); else location.href = '/m/' + pda + location.search;
}
async function loadPools(force) {
  const rows = poolsSection(); if (!rows) return;
  if (!(await me())) { rows.innerHTML = '<tr><td colspan="7" class="t3">Connect a wallet to see the pools you underwrite.</td></tr>'; return; }
  try {
    const v = await myPools(force);
    rows.innerHTML = v.positions.length ? v.positions.map(p => `<tr data-pda="${esc(p.pda)}"><td>${p.kind === 'touch' ? '<span class="tag pol">policy</span> ' : ''}${esc(p.question)}</td>
      <td class="r num">${n2(p.deposited)}</td><td class="r num">${n2(p.value)}</td><td class="r num hide-m">${n2(p.ifYes)}</td><td class="r num hide-m">${n2(p.ifNo)}</td>
      <td class="r">${esc(p.status === 'settled' && p.outcome ? 'settled ' + String(p.outcome).toUpperCase() : STATUS[p.status] || p.status)}</td>
      <td class="r">${p.shares > 0 ? '<button class="btn btn-2" data-wd="1">Withdraw all</button>' : ''}</td></tr>`).join('')
      : '<tr><td colspan="7" class="t3">No pools yet. Open a live policy and add liquidity under Underwrite this pool.</td></tr>';
    rows.querySelectorAll('tr[data-pda]').forEach(tr => tr.addEventListener('click', ev => { if (!ev.target.closest('button')) openMarket(tr.dataset.pda); }));
    rows.querySelectorAll('button[data-wd]').forEach(btn => btn.addEventListener('click', async () => {
      const pda = btn.closest('tr').dataset.pda, was = btn.textContent; btn.disabled = true; btn.textContent = 'Signing…';
      try { await lpRun({ pda, action: 'withdraw', all: true }, s => btn.textContent = s === 'sign' ? 'Sign in wallet…' : 'Sending…'); loadPools(true); }
      catch (e) { btn.disabled = false; btn.textContent = was; const td = btn.closest('td'); td.insertAdjacentHTML('beforeend', `<div class="t3 small">${esc(errText(e))}</div>`); }
    }));
  } catch (e) { rows.innerHTML = `<tr><td colspan="7" class="t3">${esc(errText(e))}</td></tr>`; }
}
/* the wallet can change in app.js (connect, disconnect): follow the address shown in the account menu */
const addr = $('#acctAddr');
if (addr) new MutationObserver(() => { ME = addr.textContent.trim() || null; LP = null; shown = null; loadPools(true); renderBox(true); }).observe(addr, { childList: true, characterData: true, subtree: true });
if (/^\/(app|m)(\/|$)/.test(location.pathname)) {
  loadPools();
  setInterval(() => { if (!document.hidden && $('#lpPools')?.classList.contains('v-on')) loadPools(true); }, 60e3);
}

/* Phoenix strip under the hero: last 24 h of liquidations and what Halley said before the biggest one */
(async () => {
  const el = $('#phxStrip'); if (!el) return;
  try {
    const d = await fetch('/api/phoenix/digest').then(r => r.ok ? r.json() : null);
    if (!d || !d.events) return;
    const k = v => v >= 1000 ? '$' + (v / 1000).toFixed(1) + 'K' : '$' + Math.round(v);
    $('#phxN').textContent = `${d.events} events · ${k(d.notional)}`;
    const b = d.biggest, h = b && b.halley;
    $('#phxT').textContent = b ? `Biggest: ${b.coin} ${b.side} ${k(b.notional)} at $${Math.round(b.price).toLocaleString('en-US')}.` +
      (h ? ` ${h.beforeH.toFixed(1)} h before, Halley put a move to $${h.level >= 100 ? h.level.toFixed(0) : h.level.toFixed(2)} at ${Math.round(h.p * 100)}% (its nearest published level).` : '') : '';
    el.hidden = false;
  } catch {}
})();
