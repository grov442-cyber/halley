// Halley Telegram mini app. Talks only to our own /api; Telegram identity comes from signed initData.
const LOC = document.documentElement.lang === "uk" ? "uk-UA" : "en-GB";   // dates in the reader's language
const TG = window.Telegram?.WebApp;
const INIT = TG?.initData || '';
const IN_TG = Boolean(INIT);
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
TG?.ready(); TG?.expand();
const EMBED = new URLSearchParams(location.search).has('embed') && window.parent !== window;
const SCHEME = (EMBED && new URLSearchParams(location.search).get('scheme')) || TG?.colorScheme || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
document.documentElement.dataset.scheme = SCHEME;
const BG = SCHEME === 'light' ? '#F2F2EF' : '#111114';
try { TG?.setHeaderColor?.(BG); TG?.setBackgroundColor?.(BG); TG?.setBottomBarColor?.(BG); } catch {}
TG?.onEvent?.('themeChanged', () => { document.documentElement.dataset.scheme = TG.colorScheme; });
const haptic = k => { try { k === 'ok' ? TG?.HapticFeedback?.notificationOccurred('success') : k === 'err' ? TG?.HapticFeedback?.notificationOccurred('error') : TG?.HapticFeedback?.selectionChanged(); } catch {} };

/* ---------------- helpers ---------------- */
async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: 'same-origin', ...opts, headers: { 'content-type': 'application/json', 'x-tg-init': INIT, 'x-lang': document.documentElement.lang || 'en', ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || 'error'), { status: r.status, code: j.error, data: j });
  return j;
}
const post = (p, b) => api(p, { method: 'POST', body: JSON.stringify(b ?? {}) });
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const px = v => !Number.isFinite(v) ? '—' : v >= 1000 ? '$' + Math.round(v).toLocaleString('en') : v >= 100 ? '$' + v.toFixed(1) : v >= 1 ? '$' + v.toFixed(2) : v >= .01 ? '$' + v.toFixed(4) : '$' + v.toPrecision(3);
const usd = v => !Number.isFinite(v) ? '—' : Math.abs(v) >= 1e6 ? '$' + (v / 1e6).toFixed(1) + 'M' : Math.abs(v) >= 1e3 ? '$' + (v / 1e3).toFixed(1) + 'K' : '$' + Math.round(v);
const pct = (p, d = 1) => (p * 100).toFixed(d) + '%';
const pctS = p => p == null ? 'far' : p < .001 ? '<0.1%' : p > .999 ? '>99.9%' : pct(p);
const short = a => a.slice(0, 4) + '…' + a.slice(-4);
const UN = document.documentElement.lang === 'uk' ? { h: ' год', d: ' дн', m: ' хв' } : { h: 'h', d: 'd', m: 'm' };   // time units, short
const hrs = h => h < 24 ? h + UN.h : (h / 24) + UN.d;
const left = iso => { const ms = Date.parse(iso) - Date.now(); if (ms <= 0) return 'closing'; const d = Math.floor(ms / 864e5), h = Math.floor(ms % 864e5 / 36e5), m = Math.floor(ms % 36e5 / 6e4); return d ? `${d}${UN.d} ${h}${UN.h}` : h ? `${h}${UN.h} ${m}${UN.m}` : `${m}${UN.m}`; };
let toastT;
const toast = m => { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 2600); };
const ERR = {
  bad_address: 'That is not a Solana or 0x address.', venue_unavailable: 'The venue did not answer. Try again in a minute.', watch_limit: 'You can watch up to 5 wallets.',
  watch_full: 'The watcher is full right now.', engine_unavailable: 'The Halley engine is not reachable. Try again in a minute.', bad_level: 'Liquidation is too far to price as a policy.',
  unknown_asset: 'This coin is not covered yet.', pool_too_thin: 'Pool too thin to insure (under $100K).', issuer_controls: 'Not insured: the issuer can mint more or freeze accounts.', market_limit: 'Limit of new policies for today reached.',
  maker_needs_sol: 'Halley is refilling its devnet wallet. Try again in a few minutes.', maker_needs_usdc: 'Halley is refilling its devnet wallet. Try again in a few minutes.',
  insufficient_funds: 'Not enough test funds. Get test mUSDC in Signals → Trading wallet.', faucet_wait: 'Test funds: one claim per hour.', market_closed: 'This market is closed.',
  expired: 'Took too long. Try again.', price_moved: 'The price moved. Try again.', telegram_only: 'Open Halley from Telegram to use signals.', bad_telegram_auth: 'Reopen the app from Telegram.',
  data_rate_limited: 'Data provider is busy, try again in a minute.', bad_amount: 'Amount between 0.1 and 500 mUSDC.', cover_full: 'You already hold cover for this position\'s full margin.',
};
const errText = e => ERR[e.code] || 'Something went wrong. Try again.';

/* ---------------- visual helpers: risk colour, gauge, count-up ---------------- */
const riskColor = p => p == null ? 'var(--ink3)' : p < .05 ? 'var(--yes)' : p < .15 ? 'var(--mid)' : 'var(--no)';
function gauge(p, label) {
  const L = 175.9, v = Math.max(0, Math.min(1, p ?? 0)), off = L * (1 - Math.max(v, p ? .015 : 0));
  return `<div class="gauge"><svg viewBox="0 0 132 84"><path class="track" d="M10 72 A56 56 0 0 1 122 72"/>
    <path class="val" d="M10 72 A56 56 0 0 1 122 72" stroke="${riskColor(p)}" stroke-dasharray="${L}" stroke-dashoffset="${L}" data-off="${off}"/></svg>
    <div class="lbl"><b class="num cu" data-v="${p ?? ''}" style="color:${riskColor(p)}">${pctS(p)}</b><span>${esc(label)}</span></div></div>`;
}
/** After render: sweep gauges and bars in, count numbers up. */
function animateIn(root) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    root.querySelectorAll('.gauge .val').forEach(g => g.style.strokeDashoffset = g.dataset.off);
    root.querySelectorAll('.bar i[data-w]').forEach(b => b.style.width = b.dataset.w);
  }));
  root.querySelectorAll('.cu').forEach(el => {
    const v = parseFloat(el.dataset.v); if (!Number.isFinite(v) || v < .001 || v > .999) return;
    const t0 = performance.now(), D = 900;
    const step = t => { const k = Math.min(1, (t - t0) / D), e = 1 - Math.pow(1 - k, 3); el.textContent = pct(v * e); if (k < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  });
  root.querySelectorAll('.card').forEach((c, i) => { c.classList.add('rise'); c.style.animationDelay = (i * 70) + 'ms'; });
}
const skel = n => Array.from({ length: n }, () => '<div class="skel"></div>').join('');
const ICON = {
  ok: '<svg viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>',
  warn: '<svg viewBox="0 0 24 24"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>',
  shield: '<svg viewBox="0 0 24 24"><path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6l8-3Z"/></svg>',
  wallet: '<svg viewBox="0 0 24 24"><path d="M3 7h15a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V7Zm0 0 2-3h11"/><path d="M17 14h.01"/></svg>',
};
const coinBg = s => { const h = [...s].reduce((a, c) => a + c.charCodeAt(0), 0) % 360; return `hsl(${h} 50% 45%)`; };
const coinAv = (sym, mint) => `<span class="coin" style="background:${coinBg(String(sym))}">${esc(String(sym).slice(0, 4))}<img class="ci" src="/api/icon?s=${encodeURIComponent(String(sym).replace('$', ''))}${mint ? '&m=' + encodeURIComponent(mint) : ''}" alt="" loading="lazy"></span>`;
addEventListener('error', e => { if (e.target?.classList?.contains('ci')) e.target.remove(); }, true);

/* ---------------- state ---------------- */
const ME = { settings: null, watches: [], bot: null };
const LOCAL_W = 'halley-tg-wallets';
const S = { wallet: null, pos: null, pick: {}, me: null, mkTab: 'live' };
const params = new URLSearchParams(location.search);
const startParam = TG?.initDataUnsafe?.start_param || params.get('w') || '';
if (params.has('lang')) { const u = new URL(location.href); u.searchParams.delete('lang'); history.replaceState(null, '', u.pathname + u.search + u.hash); }   // the server keeps the choice in a cookie
/* language: the reader's choice (cookie), else Telegram's own language; switching reloads the app in place */
const LANG = document.documentElement.lang === 'uk' ? 'uk' : 'en';
const setLang = l => { const u = new URL(location.href); u.searchParams.set('lang', l); location.replace(u); };
if (!/(^|;\s*)hl_lang=/.test(document.cookie) && /^uk/.test(TG?.initDataUnsafe?.user?.language_code || '') && LANG !== 'uk' && !sessionStorage.getItem('hl-lang-tried')) {
  sessionStorage.setItem('hl-lang-tried', '1'); setLang('uk');
}
document.querySelectorAll('#stLang button').forEach(b => {
  b.classList.toggle('on', b.dataset.v === LANG);
  b.addEventListener('click', () => { if (b.dataset.v !== LANG) setLang(b.dataset.v); });
});

/* ---------------- bottom bar: the bar's top edge rises and wraps around the active tab's bubble.
   Bubble and bump ride one spring; the bump widens a little with speed, the icon grows in on arrival. ---------------- */
const NAV = (() => {
  const nav = $('#tabs'), row = $('#tabs .tb-row'), path = $('#tbPath'), bub = $('#tbBub'), icon = $('#tbIcon');
  const TOP = 30, H = 62, R = 24;            // bar top inside the nav box, bar height, bar corner radius
  const BR = 24, GAP = 6, CY = TOP + 2;      // bubble radius, gap between bubble and bar, bubble centre sits on the bar edge
  let x = null, v = 0, target = 0, raf = 0, swap = 0;
  const center = k => row.offsetLeft + row.clientWidth / row.children.length * (k + .5);   // the middle of the tab itself
  // the bar's top edge dips into a cradle under the bubble (a notch with a gap), with soft shoulders on both sides
  function shape(cx, stretch) {
    const w = nav.clientWidth, Rn = BR + GAP + stretch * .2, bot = TOP + H;
    const py = TOP + 7, dy = py - CY, sx = Math.sqrt(Rn * Rn - dy * dy);   // where the shoulder meets the cradle
    const tx = dy / Rn, ty = sx / Rn, k = 10;                                // cradle tangent there, going down
    const F = Math.max(5, Math.min(18 + stretch * .3, cx - sx - 3, w - cx - sx - 3));
    const L = cx - sx - F, Rr = cx + sx + F;
    const r0 = Math.max(3, Math.min(R, L)), r1 = Math.max(3, Math.min(R, w - Rr));
    const d = `M0 ${TOP + r0} Q0 ${TOP} ${r0} ${TOP} L${L} ${TOP}`
      + ` C${L + F * .55} ${TOP} ${cx - sx - k * tx} ${py - k * ty} ${cx - sx} ${py}`
      + ` A${Rn} ${Rn} 0 0 0 ${cx + sx} ${py}`
      + ` C${cx + sx + k * tx} ${py - k * ty} ${Rr - F * .55} ${TOP} ${Rr} ${TOP}`
      + ` L${w - r1} ${TOP} Q${w} ${TOP} ${w} ${TOP + r1} L${w} ${bot - R} Q${w} ${bot} ${w - R} ${bot} L${R} ${bot} Q0 ${bot} 0 ${bot - R} Z`;
    path.setAttribute('d', d);
    const s = Math.min(.08, Math.abs(v) / 9000);
    bub.style.transform = `translate(${cx - BR}px, ${CY - BR}px) scale(${1 + s}, ${1 - s * .5})`;
  }
  function tick() {
    const k = 240, c = 2 * Math.sqrt(k) * .74, dt = 1 / 60;
    v += (k * (target - x) - c * v) * dt; x += v * dt;
    shape(x, Math.min(16, Math.abs(v) / 60));
    if (swap && Math.abs(target - x) < 20) { swap = 0; icon.classList.remove('out'); }
    if (Math.abs(target - x) > .3 || Math.abs(v) > 3) raf = requestAnimationFrame(tick);
    else { x = target; v = 0; shape(x, 0); raf = 0; if (swap) { swap = 0; icon.classList.remove('out'); } }
  }
  return {
    go(k, btn) {
      target = center(k);
      const svg = btn.querySelector('svg').cloneNode(true);
      if (x == null) { x = target; icon.replaceChildren(svg); shape(x, 0); return; }
      icon.classList.add('out'); swap = 1; setTimeout(() => icon.replaceChildren(svg), 110);
      if (!raf) raf = requestAnimationFrame(tick);
    },
    resize() { const on = $$('#tabs button').findIndex(b => b.classList.contains('on')); x = target = center(Math.max(0, on)); v = 0; shape(x, 0); },
  };
})();
addEventListener('resize', () => NAV.resize());
requestAnimationFrame(() => { const b = $('#tabs button.on'); NAV.go([...$$('#tabs button')].indexOf(b), b); });

/* ---------------- tabs and back button ---------------- */
function show(id) {
  $$('.scr').forEach(s => s.classList.toggle('on', s.id === id));
  $$('#tabs button').forEach((b, k) => { b.classList.toggle('on', b.dataset.s === id); if (b.dataset.s === id) NAV.go(k, b); });
  scrollTo(0, 0); haptic();
  if (id === 's-mk') loadMarkets(); if (id === 's-check' && !CK.res) runCheck(); if (id === 's-set') renderSettings(); if (id === 's-me') loadProfile();
}
$$('#tabs button').forEach(b => b.addEventListener('click', () => show(b.dataset.s)));
// links to the website open outside Telegram's webview
$$('a[href^="https://halley.live"]').forEach(l => l.addEventListener('click', ev => { if (TG?.openLink) { ev.preventDefault(); TG.openLink(l.href); } }));
function seg(el, onPick) {
  el.querySelectorAll('button').forEach(b => b.addEventListener('click', ev => { ev.preventDefault(); el.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); haptic(); onPick(b.dataset.v); }));
  return v => el.querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.v === String(v)));
}

/* ---------------- welcome ---------------- */
if (!EMBED && !localStorage.getItem('halley-tg-welcomed')) $('#welcome').classList.remove('hidden');
$('#wGo').onclick = () => { localStorage.setItem('halley-tg-welcomed', '1'); $('#welcome').classList.add('out'); setTimeout(() => $('#welcome').classList.add('hidden'), 340); haptic('ok'); if (!walletsList().length) $('#addIn').focus(); };

/* ================= positions ================= */
const EMB_W = [];   // inside the site the phone keeps its wallets in memory, apart from the user's own app
const walletsList = () => IN_TG ? ME.watches : EMBED ? EMB_W : JSON.parse(localStorage.getItem(LOCAL_W) || '[]');
async function addWallet(a) {
  a = a.trim(); if (!a) return;
  try {
    if (IN_TG) Object.assign(ME, await post('/api/tg/watch', { address: a }));
    else if (EMBED) { if (!EMB_W.includes(a)) EMB_W.push(a); }
    else { const l = walletsList(); if (!l.includes(a)) localStorage.setItem(LOCAL_W, JSON.stringify([...l, a].slice(-5))); }
    $('#addIn').value = ''; haptic('ok'); selectWallet(IN_TG ? ME.watches.find(w => w.toLowerCase() === a.toLowerCase()) ?? a : a);
  } catch (e) { haptic('err'); toast(errText(e)); }
}
async function removeWallet(a) {
  const go = () => (async () => {
    if (IN_TG) Object.assign(ME, await post('/api/tg/unwatch', { address: a }));
    else if (EMBED) EMB_W.splice(EMB_W.indexOf(a), 1);
    else localStorage.setItem(LOCAL_W, JSON.stringify(walletsList().filter(x => x !== a)));
    S.wallet = walletsList()[0] ?? null; renderWallets(); S.wallet ? loadPositions() : ($('#posOut').innerHTML = '');
  })().catch(e => toast(errText(e)));
  if (TG?.showConfirm) TG.showConfirm(`Stop watching ${short(a)}?`, ok => ok && go()); else go();
}
function renderWallets() {
  const l = walletsList();
  $('#wallets').innerHTML = l.map(a => `<button data-a="${esc(a)}" class="${a === S.wallet ? 'on' : ''}">${esc(short(a))}</button>`).join('') + `<button class="plus" id="plus">+ Add wallet</button>`;
  $$('#wallets [data-a]').forEach(b => b.onclick = () => selectWallet(b.dataset.a));
  $('#plus').onclick = () => { $('#addForm').classList.toggle('hidden'); $('#addIn').focus(); };
  $('#addForm').classList.toggle('hidden', l.length > 0 && S.wallet != null);
  $('#examples').classList.toggle('hidden', l.length > 0);
}
$('#addForm').addEventListener('submit', ev => { ev.preventDefault(); addWallet($('#addIn').value); });
function selectWallet(a) { S.wallet = a; S.pick = {}; renderWallets(); loadPositions(); }
async function loadExamples() {
  try {
    const { wallets } = await api('/api/positions/examples');
    $('#examples').innerHTML = wallets.length ? 'No wallet handy? Try this week\'s top Jupiter traders:<br>' + wallets.map(w => `<button data-a="${esc(w.address)}">${esc(short(w.address))} · ${esc(w.coin)}</button>`).join('') : '';
    $$('#examples [data-a]').forEach(b => b.onclick = () => addWallet(b.dataset.a));
  } catch {}
}
let posSeq = 0;
async function loadPositions() {
  const a = S.wallet; if (!a) return; const my = ++posSeq;
  $('#posOut').innerHTML = skel(2);
  try { const r = await api('/api/positions?address=' + encodeURIComponent(a)); if (my !== posSeq) return; S.pos = r; renderPositions(); insFromLink(); }
  catch (e) { if (my === posSeq) $('#posOut').innerHTML = `<div class="card pad">${esc(errText(e))}</div>`; }
}
const defTerm = p => (p.policies.find(x => x.fair != null && x.fair >= .01) ?? { hours: 24 }).hours;
/* from a risk alert: ?w=…&ins=COIN&side=…&venue=… opens that position, cover set to its margin, and asks once */
let INS = params.get('ins') ? { coin: params.get('ins').toUpperCase(), side: params.get('side'), venue: params.get('venue') } : null;
function insFromLink() {
  if (!INS) return; const L = INS; INS = null;
  const i = S.pos.positions.findIndex(p => String(p.coin).toUpperCase() === L.coin && (!L.side || p.side === L.side) && (!L.venue || p.venue === L.venue));
  const p = S.pos.positions[i], b = $(`.insure[data-i="${i}"]`);
  if (!p || !b || b.disabled) { haptic('err'); return toast(`No cover to buy on ${L.coin} right now.`); }
  b.closest('.card').scrollIntoView({ block: 'center', behavior: 'smooth' });
  const h = S.pick[i] ?? defTerm(p), pol = p.policies.find(x => x.hours === h), cover = covMax(p);
  const ask = `Insure ${p.coin} ${p.side} for ${hrs(h)}: ${cover} mUSDC of cover for about ${covBuy(cover, pol.fair).toFixed(2)} mUSDC?`;
  if (TG?.showConfirm) TG.showConfirm(window.t ? window.t(ask) : ask, ok => ok && insurePosition(i, b)); else b.focus();
}
function renderPositions() {
  const r = S.pos, venue = r.venues.map(v => ({ jupiter: 'Jupiter Perps', hyperliquid: 'Hyperliquid', pacifica: 'Pacifica testnet' })[v] ?? v).join(', ');
  const head = `<div class="whead t3"><span>${r.positions.length} open on ${esc(venue)} · ${new Date(r.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span><button id="rmW">Stop watching</button></div>`;
  $('#posOut').innerHTML = head + (r.positions.length ? r.positions.map(card).join('') : `<div class="card empty"><div class="ic">${ICON.wallet}</div><b>No open positions</b><span class="t3">You will get a signal when one opens.</span></div>`);
  animateIn($('#posOut'));
  $('#rmW').onclick = () => removeWallet(S.wallet);
  $$('.terms button').forEach(b => b.onclick = () => { S.pick[b.dataset.i] = +b.dataset.h; haptic(); renderPositions(); });
  $$('.insure').forEach(b => b.onclick = () => insurePosition(+b.dataset.i, b));
}
function card(p, i) {
  const venue = { jupiter: 'Jupiter', hyperliquid: 'Hyperliquid', pacifica: 'Pacifica testnet' }[p.venue] ?? p.venue;
  const head = `<div class="pc-h">${coinAv(p.coin)}<b>${esc(p.coin)}</b><span class="tag ${p.side === 'long' ? 'yes' : 'no'}">${p.side} ${p.leverage ? (+p.leverage).toFixed(1) + '×' : ''}</span><span class="sp"></span><span class="t3 small">${venue}</span></div>`;
  if (!p.covered) return `<div class="card">${head}<div class="pad t3">Halley does not price ${esc(p.coin)} yet.</div></div>`;
  const L = p.liquidation;
  if (!L) return `<div class="card">${head}<div class="pad t3">No liquidation price from the venue.</div></div>`;
  if (L.note) return `<div class="card">${head}<div class="pad no">At or past the liquidation price ${px(L.price)}.</div></div>`;
  const hz = ME.settings?.horizon ?? 24, k = Math.max(0, L.horizons.indexOf(hz));
  const kv = `<div class="kv"><div><span>Mark</span><b class="num">${px(p.mark)}</b></div><div><span>Liquidation</span><b class="num">${px(L.price)}</b></div>
    <div><span>Distance</span><b class="num">${((L.movePct ?? L.distance) * 100).toFixed(1)}%</b></div><div><span>Size</span><b class="num">${usd(p.sizeUsd)}</b></div>
    ${Number.isFinite(p.unrealizedPnl) ? `<div><span>PnL</span><b class="num ${p.unrealizedPnl >= 0 ? 'yes' : 'no'}">${p.unrealizedPnl >= 0 ? '+' : '−'}${usd(Math.abs(p.unrealizedPnl))}</b></div>` : ''}</div>`;
  const minis = L.touch.map((t, j) => `<div class="mini ${j === k ? 'on' : ''}"><span class="k">in ${hrs(L.horizons[j])}</span><b class="num" style="color:${riskColor(t)}">${pctS(t)}</b><div class="bar"><i data-w="${Math.min(100, Math.max(t ? 3 : 0, (t ?? 0) * 100))}%" style="background:${riskColor(t)}"></i></div></div>`).join('');
  const pl = p.plan;
  const plan = pl.safe ? `<div class="plan ok">${ICON.ok}<span>Within the limit: under ${pct(pl.maxRisk, 0)} chance of liquidation in a day.</span></div>`
    : `<div class="plan bad">${ICON.warn}<span><b>Over ${pct(pl.maxRisk, 0)} a day.</b> ${[pl.addCollateralUsd ? `Add <b>${usd(pl.addCollateralUsd)}</b> margin` : null, pl.cutSizeToUsd != null ? `cut size to <b>${usd(pl.cutSizeToUsd)}</b>` : null, 'or insure it below'].filter(Boolean).join(', ')}.</span></div>`;
  const h = S.pick[i] ?? defTerm(p), pol = p.policies.find(x => x.hours === h);
  const ins = pol ? `<div class="ins"><div class="t">${ICON.shield}Insure the liquidation</div>
      <p>Pays if ${esc(p.coin)} touches ${px(pol.barrier ?? L.price)} in the next ${hrs(h)}. Covering your full ${usd(pol.payoutUsdc)} margin would cost about <b>${pol.costUsdc != null ? usd(pol.costUsdc) : '—'}</b>.</p>
      <div class="terms">${p.policies.map(x => `<button data-i="${i}" data-h="${x.hours}" class="${x.hours === h ? 'on' : ''}">${hrs(x.hours)}<small>${pctS(x.fair)}</small></button>`).join('')}</div>
      <div class="r"><input id="cov${i}" type="number" inputmode="decimal" min="1" max="${covMax(p)}" value="${covMax(p)}" aria-label="Cover in mUSDC"><span class="t3 small">mUSDC</span>
      <button class="btn acc insure" data-i="${i}" ${pol.fair == null || pol.fair < .01 ? 'disabled' : ''}>${pol.fair == null ? 'Too far to price' : pol.fair < .01 ? 'Under 1%' : 'Insure ' + hrs(h)}</button></div></div>` : '';
  const D = L.drift, M = p.market, day = D ? D.usdPerHour * 24 : 0;
  const carry = (D && Math.abs(day) > 1e-6) || M ? `<div class="carry">${D && Math.abs(day) > 1e-6 ? `<div>${day > 0 ? `Fees take <b>${usd(day)}</b> a day from the margin: liquidation moves to <b>${px(D.levels[2])}</b> in 7 days. The odds count it.` : `Funding pays this side <b>${usd(-day)}</b> a day: liquidation moves away to ${px(D.levels[2])} in 7 days.`}</div>` : ''}${M ? `<div>${esc(p.coin)} perps on ${M.venues} venues: <b>${usd(M.openInterestUsd)}</b> open interest${M.fundingAvgPct != null ? `, ${M.longsPay ? 'longs pay' : 'shorts pay'} funding` : ''}. <span class="t3">CoinGecko</span></div>` : ''}</div>` : '';
  return `<div class="card">${head}<div class="hero-risk">${gauge(L.touch[k], 'liquidation in ' + hrs(hz))}${kv}</div><div class="minis">${minis}</div>${carry}${plan}${ins}</div>`;
}
/* cover is sized to the position: the margin by default and at most (the server holds the YES bought to it too) */
const covMax = p => Math.max(1, Math.floor(p.collateralUsd || 1));   // whole mUSDC, never over the margin the server caps at
const covBuy = (cover, price) => Math.max(.1, Math.min(500, Math.floor(cover * Math.max(.01, price) / .98 * 100) / 100));   // YES out ≤ amount·0.98/price, so this never buys past the cover
async function insurePosition(i, b) {
  const p = S.pos.positions[i], h = S.pick[i] ?? defTerm(p), pol = p.policies.find(x => x.hours === h);
  const cover = Math.max(1, Math.min(covMax(p), +$('#cov' + i).value || 0));
  b.disabled = true; b.textContent = 'Opening policy…';
  try {
    await session();
    const m = await post('/api/insure', { asset: p.asset, barrier: p.policies?.find(x => x.hours === h)?.barrier ?? p.liquidation.price, hours: h, mark: p.mark,
      position: { venue: p.venue, coin: p.coin, wallet: S.pos.address, side: p.side, leverage: p.leverage, entry: p.entry, sizeUsd: p.sizeUsd, collateralUsd: p.collateralUsd } });
    await openMarket(m.pda, m, { buyYes: price => covBuy(cover, price ?? m.crowd ?? pol.fair) });
  } catch (e) { haptic('err'); toast(errText(e)); }
  finally { b.disabled = false; b.textContent = 'Insure ' + hrs(h); }
}

/* ================= check a trade ================= */
const CK = { asset: 'c:SOL', side: 'long', lev: 10, days: 7, res: null };
seg($('#ckSide'), v => { CK.side = v; runCheck(); });
seg($('#ckDays'), v => { CK.days = +v; runCheck(); });
let levT; $('#ckLev').addEventListener('input', ev => { CK.lev = +ev.target.value; $('#ckLevV').textContent = CK.lev + '×'; clearTimeout(levT); levT = setTimeout(runCheck, 250); });
let ENG = [];
api('/api/assets').then(r => ENG = r.engine).catch(() => {});
let ddT;
$('#ckQ').addEventListener('input', ev => {
  const v = ev.target.value.trim(), dd = $('#ckDd'); clearTimeout(ddT);
  if (!v) return dd.classList.add('hidden');
  ddT = setTimeout(async () => {
    const eng = ENG.filter(s => s.startsWith(v.toUpperCase())).slice(0, 5).map(s => ({ key: 'c:' + s, symbol: s, note: 'engine' }));
    let sol = [];
    if (v.length >= 2) try { sol = (await api('/api/search?q=' + encodeURIComponent(v))).filter(t => !eng.some(e => e.symbol === String(t.symbol).toUpperCase())).slice(0, 5).map(t => ({ key: t.mint, symbol: t.symbol, note: 'Solana token' })); } catch {}
    const list = [...eng, ...sol];
    dd.innerHTML = list.length ? list.map((t, k) => `<button data-k="${k}"><b>${esc(t.symbol)}</b><span class="t3 small">${t.note}</span></button>`).join('') : '<div class="pad t3">Nothing found</div>';
    dd.classList.remove('hidden');
    $$('#ckDd [data-k]').forEach(b => b.onclick = () => { const t = list[+b.dataset.k]; CK.asset = t.key; $('#ckQ').value = t.symbol; dd.classList.add('hidden'); $('#ckQ').blur(); runCheck(); });
  }, 220);
});
let ckSeq = 0;
async function runCheck() {
  const my = ++ckSeq; $('#ckOut').classList.add('skel');
  try {
    const r = await api('/api/check?' + new URLSearchParams({ asset: CK.asset, side: CK.side, leverage: CK.lev, days: CK.days }));
    if (my !== ckSeq) return; CK.res = r; renderCheck();
  } catch (e) { if (my === ckSeq) $('#ckOut').innerHTML = `<div class="pad">${esc(errText(e))}</div>`; }
  finally { if (my === ckSeq) $('#ckOut').classList.remove('skel'); }
}
/* CoinGecko around the trade: perps across venues, order-book depth, and for the long tail the pool and holders */
const FLAG = { thin_pool: 'thin pool', concentrated_holders: 'top 10 wallets hold most of it', mint_authority: 'more can be minted', freeze_authority: 'accounts can be frozen', young_pool: 'pool under 30 days old' };
function cgBox(r) {
  const M = r.market, D = r.depth, T = r.tail, l = [];
  if (M) l.push(`Perps on ${M.venues} venues hold <b>${usd(M.openInterestUsd)}</b>${M.fundingAvgPct != null ? `, ${M.longsPay ? 'longs pay' : 'shorts pay'} funding` : ''}.`);
  if (D) l.push(`<b>${usd(D.downUsd)}</b> moves it 2% down on its ${D.markets} busiest markets.`);
  if (T) {
    l.push(`Pool <b>${usd(T.liquidityUsd)}</b>${T.sale10kPct != null ? `: a $10K sale moves it about ${(T.sale10kPct * 100).toFixed(1)}%` : ''}.${T.holders ? ` ${T.holders.toLocaleString('en')} holders${T.top10Pct != null ? `, top 10 hold ${T.top10Pct.toFixed(0)}%` : ''}.` : ''}`);
    l.push(T.flags.length ? `Watch out: ${T.flags.map(f => FLAG[f] ?? f).join(', ')}.` : 'Nothing flagged.');
  }
  return l.length ? `<div class="carry">${l.map(x => `<div>${x}</div>`).join('')}<div class="t3">Data by CoinGecko</div></div>` : '';
}
function renderCheck() {
  const r = CK.res, L = r.liquidation, a = r.asset;
  const cost = Math.max(1, Math.ceil(20 * Math.max(.01, L.touch) / .98 * 1.05 * 100) / 100);
  $('#ckOut').innerHTML = `<div class="pc-h">${coinAv(a.symbol)}<b>${esc(a.symbol)}</b><span class="sp"></span><span class="t3 small">${px(a.price)} · ${a.engine ? 'Halley engine' : 'open model'}</span></div>
    <div class="hero-risk">${gauge(L.touch, 'liquidation in ' + r.days + 'd')}<div class="kv"><div><span>Liquidation</span><b class="num">${px(L.price)}</b></div><div><span>Distance</span><b class="num">${((L.movePct ?? L.distance) * 100).toFixed(1)}%</b></div>
      <div><span>Safe leverage</span><b class="num">${L.maxLeverage == null ? 'none' : 'up to ' + L.maxLeverage + '×'}</b></div><div><span>Your leverage</span><b class="num">${r.leverage}×</b></div></div></div>
    <div class="plan ${L.maxLeverage != null && r.leverage <= L.maxLeverage ? 'ok' : 'bad'}">${L.maxLeverage != null && r.leverage <= L.maxLeverage ? ICON.ok : ICON.warn}<span>${L.calibration?.coverage80 != null ? `Model honesty: 80% ranges held ${pct(L.calibration.coverage80)} of ${Math.round(L.calibration.n / 1000)}K checks on history.` : 'Open model on CoinGecko history.'} Held ${r.days} day${r.days > 1 ? 's' : ''}, to ${new Date(r.closesAt).toUTCString().slice(5, 16)}.</span></div>${cgBox(r)}
    <div class="ins"><div class="t">${ICON.shield}Insure this position</div><p>Insure it: pays 1 mUSDC per unit if ${esc(a.symbol)} touches ${px(L.price)} before the date. About ${cost.toFixed(2)} mUSDC for 20 mUSDC of cover.</p>
      <button class="btn acc" id="ckIns" ${L.touch < .01 ? 'disabled' : ''}>${L.touch < .01 ? 'Under 1%: not worth insuring' : 'Insure for ' + cost.toFixed(2) + ' mUSDC'}</button></div>`;
  animateIn($('#ckOut')); $('#ckOut').classList.remove('rise');
  const b = $('#ckIns'); if (b) b.onclick = async () => {
    b.disabled = true; b.textContent = 'Opening policy…';
    try { await session(); const m = await post('/api/insure', { asset: CK.asset, side: CK.side, leverage: CK.lev, days: CK.days }); await openMarket(m.pda, m, { buyYes: cost }); }
    catch (e) { haptic('err'); toast(errText(e)); } finally { b.disabled = false; b.textContent = 'Insure for ' + cost.toFixed(2) + ' mUSDC'; }
  };
}

/* ================= markets: live, sell cover, my bets ================= */
const LEAD = {
  live: 'Every policy and market on Halley. YES pays 1 mUSDC if the level is touched before the close.',
  sell: 'Sell cover by buying NO: you keep the premium unless the level is touched. The engine re-prices each market now; expected return is per mUSDC to the close, after the 2% fee.',
  court: 'Your settled bets judged by the engine: luck or skill, with a 95% interval.',
};
seg($('#mkTab'), v => { S.mkTab = v; loadMarkets(); });
async function loadMarkets() {
  const t = S.mkTab; $('#mkLead').textContent = LEAD[t]; const out = $('#mkOut');
  out.innerHTML = skel(1);
  try {
    if (t === 'live') {
      const l = await api('/api/markets?status=live');
      out.innerHTML = `<div class="card">${l.length ? l.map(m => `<button class="mr" data-p="${m.pda}"><span class="q">${m.kind === 'touch' ? '<span class="pol">policy</span>' : ''}${esc(m.question)}<small>closes in ${left(m.endAt)} · pool ${Math.round(m.poolLiquidity ?? m.liquidity)}</small></span><span class="v">${m.crowd != null ? pct(m.crowd) : '—'}<small>fair ${pct(m.fair)}</small></span></button>`).join('') : '<div class="pad t3">No live policies yet.</div>'}</div>`;
    } else if (t === 'sell') {
      const r = await api('/api/underwrite');
      out.innerHTML = `<div class="card">${r.markets.length ? r.markets.map(m => { const ok = m.fairNow != null && m.fairNow < 1 && m.ev != null; return `<button class="mr" data-p="${m.pda}"><span class="q">${esc(m.question)}<small>crowd ${pct(m.crowd)} · engine ${m.fairNow == null ? (m.why || '—') : m.fairNow >= 1 ? 'already touched' : pctS(m.fairNow)}</small></span><span class="v ${ok && m.ev > 0 ? 'yes' : 't3'}">${ok ? (m.ev >= 0 ? '+' : '−') + Math.abs(m.ev * 100).toFixed(1) + '%' : '—'}<small>${ok ? (m.side === 'no' ? 'sell cover' : 'buy YES') : ''}</small></span></button>`; }).join('') : '<div class="pad t3">Nothing to underwrite right now.</div>'}</div>`;
    } else {
      const me = await session(false);
      if (!me) { out.innerHTML = '<div class="card pad t3">Buy cover or sell it first. Your bets are judged here once they settle.</div>'; return; }
      const r = await api('/api/court?wallet=' + me);
      if (!r.n) { out.innerHTML = '<div class="card pad t3">No settled bets yet. Each one is judged here once its market settles.</div>'; return; }
      const v = r.verdict || {}, V = { SKILL_PROVEN: 'Skill', WORSE_THAN_MARKET: 'Worse than the market', MARKET_LUCK: 'Luck', NOT_PROVEN: 'Not proven', DIRECTION_GUESSED: 'One-way bets', TOO_FEW: 'Too few bets', ENGINE_OFF: 'Court unavailable' };
      out.innerHTML = `<div class="card verdict"><b>${esc(V[v.verdict] || '—')}</b><div class="facts">
        <div><span>Settled bets</span><span class="num">${r.n}</span></div><div><span>Staked</span><span class="num">${r.staked.toFixed(2)} mUSDC</span></div><div><span>Paid out</span><span class="num">${r.paid.toFixed(2)} mUSDC</span></div>
        <div><span>Return per dollar vs price paid</span><span class="num">${v.retPerDollar != null ? (v.retPerDollar >= 0 ? '+' : '') + (v.retPerDollar * 100).toFixed(1) + '%' : '—'}</span></div>
        <div><span>95% interval</span><span class="num">${v.retCi95 ? `${(v.retCi95[0] * 100).toFixed(1)}% to ${(v.retCi95[1] * 100).toFixed(1)}%` : 'needs 10+ events'}</span></div></div></div>
        <div class="card">${r.bets.map(b => `<button class="mr" data-p="${b.event}"><span class="q">${esc(b.question)}<small>${b.side} at ${pct(b.price)}</small></span><span class="v ${b.won ? 'yes' : 'no'}">${b.won ? 'won' : 'lost'}</span></button>`).join('')}</div>`;
    }
    animateIn(out);
    $$('#mkOut [data-p]').forEach(b => b.onclick = () => openMarket(b.dataset.p));
  } catch (e) { out.innerHTML = `<div class="card pad">${esc(errText(e))}</div>`; }
}

/* ================= market sheet ================= */
let MV = null;
const sheetOn = () => { $('#sheet').classList.add('on'); TG?.BackButton?.show(); };
const sheetOff = () => { $('#sheet').classList.remove('on'); TG?.BackButton?.hide(); MV = null; };
TG?.BackButton?.onClick(sheetOff);
$('#sheet').addEventListener('click', ev => { if (ev.target.id === 'sheet') sheetOff(); });
async function openMarket(pda, pre, auto) {
  MV = pre ?? null; sheetOn(); renderMV();
  try { MV = await api('/api/market?pda=' + pda); renderMV(); } catch {}
  if (auto?.buyYes) { $('#mvAmt').value = (typeof auto.buyYes === 'function' ? auto.buyYes(MV?.crowd) : auto.buyYes).toFixed(2); await trade('buyYes'); }
}
function renderMV() {
  const m = MV; if (!m) { $('#shBody').innerHTML = '<div class="t3">Loading…</div>'; return; }
  const closed = m.settledAt || m.resolvedOnChain;
  const pos = m.position;
  $('#shBody').innerHTML = `<span class="tag">${closed ? 'settled ' + (m.outcome || '').toUpperCase() : 'closes in ' + left(m.endAt)}</span><h3>${esc(m.question)}</h3>
    <div class="grid3"><div><span class="k">Crowd YES</span><b class="num">${m.crowd != null ? pct(m.crowd) : '—'}</b></div><div><span class="k">Fair at open</span><b class="num">${pct(m.fair)}</b></div><div><span class="k">Pool</span><b class="num">${Math.round(m.poolLiquidity ?? m.liquidity)}</b></div></div>
    ${closed ? `<div class="btns"><button class="btn acc big" id="claim">Claim if you won</button></div>` : `
    <label class="amt"><span class="t3">Amount</span><input id="mvAmt" type="number" inputmode="decimal" value="10" min="0.1" max="500"><span class="t3">mUSDC</span></label>
    <div class="btns"><button class="btn yesb" id="buyYes">Buy YES</button><button class="btn nob" id="buyNo">Buy NO</button></div>`}
    <div class="err hidden" id="mvErr"></div><div class="t3 small" id="mvQ"></div>
    <div class="facts">${pos ? `<div><span>Insured position</span><span class="num">${esc(pos.side)} ${pos.leverage ? (+pos.leverage).toFixed(1) + '×' : ''} ${pos.venue ? '· ' + esc(pos.venue) : ''}</span></div>` : ''}
      <div><span>Settles on</span><span>CoinGecko ${m.kind === 'touch' ? 'low/high over the period' : 'price at the close'}</span></div>
      ${closed && m.settlePrice != null ? `<div><span>Settled at</span><span class="num">${px(m.settlePrice)}</span></div>` : ''}
      <div><span>Trades</span><span class="num">${m.trades ?? '—'}</span></div>
      <div><span>On chain</span><a class="num" href="https://solscan.io/account/${m.pda}?cluster=devnet" target="_blank" rel="noopener" style="color:var(--ink2);text-decoration:underline">${short(m.pda)}</a></div></div>`;
  for (const a of ['buyYes', 'buyNo', 'claim']) { const b = $('#' + a); if (b) b.onclick = () => trade(a); }
}
async function trade(action) {
  const btn = $('#' + action), amount = Number($('#mvAmt')?.value || 0), was = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = 'Signing…'; }
  try {
    await session();
    const prep = await post('/api/trade', { pda: MV.pda, action, amount });
    if (btn) btn.textContent = 'Sending…';
    const r = await signAndSend(prep);
    haptic('ok'); toast(action === 'claim' ? 'Claimed' : action === 'buyYes' ? 'Cover bought' : 'Done');
    MV = await api('/api/market?pda=' + MV.pda); renderMV(); refreshBal();
    $('#mvQ').innerHTML = `<a href="https://solscan.io/tx/${r.signature}?cluster=devnet" target="_blank" rel="noopener" style="color:var(--ink2);text-decoration:underline">View transaction</a>`;
  } catch (e) {
    if (e.code === 'over_cover' && e.data?.maxAmount && $('#mvAmt')) $('#mvAmt').value = e.data.maxAmount.toFixed(2);
    haptic('err'); const el = $('#mvErr'), t = e.code === 'over_cover' ? `This policy covers ${(+e.data?.coverUsdc || 0).toFixed(2)} mUSDC of margin. Up to ${(+e.data?.maxAmount || 0).toFixed(2)} mUSDC more fits: the amount is set to that.` : errText(e);
    if (el) { el.textContent = t; el.classList.remove('hidden'); } else toast(t);
  } finally { if (btn?.isConnected) { btn.disabled = false; btn.textContent = was; } }
}

/* ================= guest wallet (Ed25519 in this device, devnet only) ================= */
const B58A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const b58 = u8 => { let n = 0n; for (const x of u8) n = n * 256n + BigInt(x); let s = ''; while (n > 0n) { s = B58A[Number(n % 58n)] + s; n /= 58n; } for (const x of u8) { if (x) break; s = '1' + s; } return s; };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const b64 = u8 => btoa(String.fromCharCode(...u8));
async function guestKey() {
  const saved = localStorage.getItem('halley-guest');
  if (saved) { const j = JSON.parse(saved); return { key: await crypto.subtle.importKey('jwk', j.jwk, { name: 'Ed25519' }, false, ['sign']), address: j.address }; }
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)), jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const address = b58(pub); localStorage.setItem('halley-guest', JSON.stringify({ address, jwk }));
  return { key: kp.privateKey, address };
}
/** Signed-in guest wallet address. create=false only reports an existing session. */
async function session(create = true) {
  if (S.me) return S.me;
  const cur = await api('/api/me').catch(() => ({}));
  const has = localStorage.getItem('halley-guest');
  if (cur.address && has && JSON.parse(has).address === cur.address) return S.me = cur.address;
  if (!create && !has) return null;
  let g;
  try { g = await guestKey(); } catch { throw Object.assign(new Error('no_crypto'), { code: 'no_crypto' }); }
  const { message, ticket } = await api('/api/auth/nonce?address=' + g.address);
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', g.key, new TextEncoder().encode(message)));
  await post('/api/auth/verify', { ticket, signature: b64(sig) });
  S.me = g.address;
  const w = await api('/api/wallet').catch(() => null);
  if (!w || w.usdc < 5) { toast('Funding your wallet with test mUSDC…'); await post('/api/faucet').catch(() => {}); await new Promise(r => setTimeout(r, 4000)); }
  refreshBal();
  return S.me;
}
ERR.no_crypto = 'This Telegram version cannot make a wallet. Update Telegram and try again.';
async function signAndSend(prep) {
  const g = await guestKey();
  const signature = b64(new Uint8Array(await crypto.subtle.sign('Ed25519', g.key, unb64(prep.message))));
  return post('/api/submit', { ref: prep.ref, tx: prep.tx, signature });
}
async function refreshBal() {
  if (!S.me) return;
  $('#gwAddr').textContent = short(S.me);
  try { const w = await api('/api/wallet'); $('#gwBal').textContent = `${w.usdc.toLocaleString('en', { maximumFractionDigits: 2 })} mUSDC`; } catch {}
}
$('#gwFund').onclick = async () => { try { await session(); await post('/api/faucet'); haptic('ok'); toast('Test funds on the way'); setTimeout(refreshBal, 4000); } catch (e) { toast(errText(e)); } };

/* ================= signals settings ================= */
const TH = [2, 5, 10, 15, 20, 30, 50];
let saveT;
function saveSettings() {
  clearTimeout(saveT);
  saveT = setTimeout(async () => {
    if (!IN_TG) return toast('Open Halley from Telegram to save signals.');
    try { Object.assign(ME, await post('/api/tg/settings', { settings: { ...ME.settings, tz: new Date().getTimezoneOffset() } })); haptic('ok'); }
    catch (e) { toast(errText(e)); }
  }, 400);
}
const setHz = seg($('#stHz'), v => { ME.settings.horizon = +v; saveSettings(); });
const setEvery = seg($('#stEvery'), v => { ME.settings.everyMin = +v; saveSettings(); });
for (const id of ['#stQf', '#stQt']) $(id).innerHTML = Array.from({ length: 24 }, (_, h) => `<option value="${h}">${String(h).padStart(2, '0')}:00</option>`).join('');
function renderSettings() {
  const s = ME.settings ?? { alerts: false, horizon: 24, thresholds: [5, 15, 30], riskDown: true, openClose: true, everyMin: 10, quiet: { on: false, from: 23, to: 8 } };
  ME.settings = s;
  $('#setNote').textContent = IN_TG ? 'Alerts arrive in this chat when a watched wallet\'s risk changes.' : 'Open Halley from Telegram to get signals in your chat.';
  $('#stAlerts').checked = s.alerts; $('#stDown').checked = s.riskDown; $('#stOC').checked = s.openClose; $('#stQuiet').checked = s.quiet.on;
  setHz(s.horizon); setEvery(s.everyMin);
  $('#stQuietT').classList.toggle('hidden', !s.quiet.on); $('#stQf').value = s.quiet.from; $('#stQt').value = s.quiet.to;
  $('#stTh').innerHTML = TH.map(t => `<button data-t="${t}" class="${s.thresholds.includes(t) ? 'on' : ''}">${t}%</button>`).join('');
  $$('#stTh button').forEach(b => b.onclick = () => {
    const t = +b.dataset.t, on = s.thresholds.includes(t);
    if (on && s.thresholds.length === 1) return toast('Keep at least one threshold.');
    s.thresholds = on ? s.thresholds.filter(x => x !== t) : [...s.thresholds, t].sort((a, b) => a - b).slice(0, 5);
    haptic(); renderSettings(); saveSettings();
  });
  if (S.me) refreshBal(); else session(false).then(a => a && refreshBal()).catch(() => {});
}
$('#stAlerts').onchange = ev => {
  ME.settings.alerts = ev.target.checked; saveSettings();
  if (ev.target.checked && IN_TG && TG?.requestWriteAccess) TG.requestWriteAccess(() => {});
};
$('#stDown').onchange = ev => { ME.settings.riskDown = ev.target.checked; saveSettings(); };
$('#stOC').onchange = ev => { ME.settings.openClose = ev.target.checked; saveSettings(); };
$('#stQuiet').onchange = ev => { ME.settings.quiet.on = ev.target.checked; $('#stQuietT').classList.toggle('hidden', !ev.target.checked); saveSettings(); };
$('#stQf').onchange = ev => { ME.settings.quiet.from = +ev.target.value; saveSettings(); };
$('#stQt').onchange = ev => { ME.settings.quiet.to = +ev.target.value; saveSettings(); };
$('#stTest').onclick = async () => {
  if (!IN_TG) return toast('Open Halley from Telegram to get signals.');
  try { await post('/api/tg/test'); haptic('ok'); toast('Sent. Check the chat.'); }
  catch { TG?.requestWriteAccess?.(ok => ok && post('/api/tg/test').then(() => toast('Sent. Check the chat.')).catch(() => {})); }
};

/* ================= boot ================= */
(async () => {
  if (IN_TG) { try { Object.assign(ME, await api('/api/tg/me')); } catch (e) { toast(errText(e)); } }
  const l = walletsList();
  const start = startParam && /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(startParam) ? startParam : null;
  if (start && !l.some(a => a.toLowerCase() === start.toLowerCase())) { localStorage.setItem('halley-tg-welcomed', '1'); $('#welcome').classList.add('hidden'); await addWallet(start); }
  else if (start || l.length) selectWallet(l.find(a => start && a.toLowerCase() === start.toLowerCase()) ?? l[0]);
  else renderWallets();
  loadExamples();
  if (ME.account) $('.topbar .t3').textContent = `Linked to ${short(ME.account)} on halley.live`;
  if (EMBED) embedTour();
})();

/* inside the site: open a live wallet, then walk the tabs until the visitor touches the phone */
async function embedTour() {
  document.documentElement.classList.add('embed');
  addEventListener('message', ev => { if (ev.origin === location.origin && ev.data?.halley === 'scheme') document.documentElement.dataset.scheme = ev.data.scheme; });
  try { const { wallets } = await api('/api/positions/examples'); if (wallets[0] && !EMB_W.length) await addWallet(wallets[0].address); } catch {}
  const order = ['s-pos', 's-check', 's-mk', 's-set', 's-me'].filter(id => $(`#tabs button[data-s="${id}"]`));
  let k = 0, stop = false;
  const halt = () => { stop = true; };
  addEventListener('pointerdown', halt, { once: true }); addEventListener('wheel', halt, { once: true }); addEventListener('keydown', halt, { once: true });
  const step = () => { if (stop) return; k = (k + 1) % order.length; show(order[k]); setTimeout(step, k === 0 ? 6500 : 3800); };
  setTimeout(step, 6500);
}

/* selects: a designed dropdown on top of the native one (which keeps the value and the change event) */
(() => {
  let open = null;
  const close = () => { if (!open) return; open.pop.remove(); open.btn.setAttribute('aria-expanded', 'false'); open = null; };
  const CHECK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>';
  function enhance(sel) {
    if (sel.dataset.ui) return; sel.dataset.ui = '1';
    const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'sel-btn'; btn.setAttribute('aria-haspopup', 'listbox'); btn.setAttribute('aria-expanded', 'false');
    const label = () => { btn.innerHTML = `<span>${sel.options[sel.selectedIndex]?.text ?? ''}</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>`; };
    label(); sel.classList.add('sel-native'); sel.after(btn); sel.addEventListener('change', label); new MutationObserver(label).observe(sel, { childList: true, subtree: true, attributes: true });
    btn.addEventListener('click', ev => {
      ev.stopPropagation(); if (open?.btn === btn) return close(); close();
      const pop = document.createElement('div'); pop.className = 'sel-pop'; pop.setAttribute('role', 'listbox');
      pop.innerHTML = [...sel.options].map((o, i) => `<button type="button" role="option" data-i="${i}" class="${i === sel.selectedIndex ? 'on' : ''}" aria-selected="${i === sel.selectedIndex}"><span>${o.text}</span>${i === sel.selectedIndex ? CHECK : ''}</button>`).join('');
      document.body.appendChild(pop);
      const r = btn.getBoundingClientRect(), w = Math.max(r.width, 88), h = Math.min(pop.scrollHeight, 232);
      const below = innerHeight - r.bottom > h + 12;
      Object.assign(pop.style, { left: Math.min(innerWidth - w - 8, r.left) + 'px', top: (below ? r.bottom + 6 : r.top - h - 6) + 'px', width: w + 'px', maxHeight: h + 'px' });
      pop.classList.toggle('up', !below);
      pop.querySelector('.on')?.scrollIntoView({ block: 'center' });
      pop.addEventListener('click', e => { const b = e.target.closest('[data-i]'); if (!b) return; sel.selectedIndex = +b.dataset.i; sel.dispatchEvent(new Event('change', { bubbles: true })); close(); btn.focus(); });
      btn.setAttribute('aria-expanded', 'true'); open = { pop, btn };
      requestAnimationFrame(() => pop.classList.add('in'));
    });
  }
  addEventListener('click', e => { if (open && !open.pop.contains(e.target)) close(); });
  addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  addEventListener('scroll', e => { if (open && !open.pop.contains(e.target)) close(); }, true);
  addEventListener('resize', close);
  const run = () => document.querySelectorAll('select:not([data-ui])').forEach(enhance);
  new MutationObserver(run).observe(document.body, { childList: true, subtree: true }); run();
})();

/* ---------------- profile: the halley.live account this chat is linked to ---------------- */
const mu = v => (v ?? 0).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sgn = v => `${v > .005 ? '+' : v < -.005 ? '−' : ''}${mu(Math.abs(v))}`;
const hue = a => [...a].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
async function loadProfile() {
  const box = $('#meBox');
  let P = null;
  if (IN_TG) { try { P = await api('/api/tg/profile'); } catch {} }
  if (!P?.linked) {
    box.innerHTML = `<div class="card me-link"><div class="me-ic"><svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg></div>
      <b>Link your Halley account</b><p class="t3">Your cover, results, plan and the perps of your own wallet show up here. On halley.live connect your wallet, open the account and press Connect Telegram.</p>
      <a class="btn acc full" href="https://halley.live/app#wallets" target="_blank" rel="noopener" id="meGo">Open my account on halley.live</a></div>`;
    $('#meGo').addEventListener('click', ev => { if (TG?.openLink) { ev.preventDefault(); TG.openLink(ev.currentTarget.href); } });
    return;
  }
  const pro = P.plan.id === 'pro', I = P.insured, U = P.underwrote, A = P.activity;
  const since = new Date(P.since).toLocaleDateString(LOC, { day: 'numeric', month: 'short', year: 'numeric' });
  const until = P.plan.until ? new Date(P.plan.until).toLocaleDateString(LOC, { day: 'numeric', month: 'short' }) : '';
  const ps = P.perps?.positions ?? [];
  box.innerHTML = `<div class="card me-head"><span class="me-ava" style="--h:${hue(P.address)}">${esc(P.address.slice(0, 2))}</span>
      <div><b class="num">${esc(short(P.address))}</b><small>Since ${since} · linked to halley.live</small></div><span class="me-badge ${pro ? 'pro' : ''}">${pro ? 'Pro' : 'Free'}</span></div>
    <div class="me-kpis">
      <div class="card"><small>Net result</small><b class="num ${P.total.result > .005 ? 'up' : P.total.result < -.005 ? 'down' : ''}">${sgn(P.total.result)}</b><span>mUSDC${P.total.claimable > .005 ? ` · ${mu(P.total.claimable)} to claim` : ''}</span></div>
      <div class="card"><small>Traded</small><b class="num">${mu(A.volume)}</b><span>${A.trades} trade${A.trades === 1 ? '' : 's'} · ${mu(A.feesPaid)} fees</span></div>
      <div class="card"><small>Insured</small><b class="num">${I.n}</b><span>${I.n ? `paid ${mu(I.paid)} · back ${mu(I.back)}` : 'no cover bought yet'}</span></div>
      <div class="card"><small>Underwrote</small><b class="num">${U.n}</b><span>${U.n ? `${sgn(U.result)} · ${U.won} of ${U.settled} kept` : 'no cover sold yet'}</span></div>
    </div>
    ${ps.length ? `<h3 class="me-h">Your perps <span class="t3">${[...new Set(ps.map(p => ({ jupiter: 'Jupiter Perps', hyperliquid: 'Hyperliquid', pacifica: 'Pacifica testnet' })[p.venue] ?? p.venue))].join(', ')}</span></h3>
    <div class="card list">${ps.map(p => { const L = p.liquidation; return `<div class="it"><span class="me-pos">${coinAv(p.coin)}<span>${esc(p.coin)} ${esc(p.side)}${p.leverage ? ` ${Number(p.leverage).toFixed(1)}×` : ''}<small>${L ? (L.note ? 'at or past liquidation' : `liquidation ${px(L.price)}, ${((L.movePct ?? L.distance) * 100).toFixed(1)}% away`) : 'no liquidation price'}</small></span></span><b class="num">${L?.touch ? pctS(L.touch[1]) : '—'}<small>in 24h</small></b></div>`; }).join('')}</div>` : ''}
    <h3 class="me-h">Plan</h3>
    <div class="card me-plan">
      <div class="pl-t"><b>${pro ? 'Pro' : 'Free'} plan</b><span class="t3">${pro ? `until ${until}` : 'no charge'}</span></div>
      <div class="pl-u"><span>Watched wallets</span><b class="num">${P.plan.watching} of ${P.plan.wallets}</b></div>
      <div class="pl-bar"><i style="width:${Math.min(100, P.plan.watching / P.plan.wallets * 100)}%"></i></div>
      <div class="pl-u"><span>Checks</span><b>every ${pro ? 'minute' : '5 minutes'}</b></div>
      <a class="btn ${pro ? 'ghost' : 'acc'} full" href="https://halley.live/app#plan" target="_blank" rel="noopener" id="mePlan">${pro ? 'Extend Pro on halley.live' : `Go Pro · ${P.plan.price} mUSDC a month`}</a>
      ${pro ? '' : '<p class="t3">25 wallets and checks every minute. You pay from your wallet on halley.live, one signature.</p>'}
    </div>`;
  $('#mePlan').addEventListener('click', ev => { if (TG?.openLink) { ev.preventDefault(); TG.openLink(ev.currentTarget.href); } });
}
