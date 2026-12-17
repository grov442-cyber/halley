// Halley front. Talks only to our own /api. No keys, no third-party data calls from the browser.
const LOC = document.documentElement.lang === "uk" ? "uk-UA" : "en-GB";
const tLine = s => window.t ? window.t(s) : s;   // alerts are kept in English and shown in the reader's language, line by line
const UN = document.documentElement.lang === 'uk' ? { h: ' год', d: ' дн', m: ' хв' } : { h: 'h', d: 'd', m: 'm' };   // time units, short   // dates in the reader's language
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const NS = 'http://www.w3.org/2000/svg';
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const SOL_MINT = 'So11111111111111111111111111111111111111112';

/* ---------------- helpers ---------------- */
/* GETs asked for at the same moment share one request, and a fresh answer is reused for a few seconds:
   a page load asks for the same things from several places and should not hit the edge rate limit */
const INFLIGHT = new Map(), RECENT = new Map();
async function api(path, opts = {}) {
  const get = !opts.method || opts.method === 'GET';
  if (!get) { RECENT.clear(); return apiRaw(path, opts); }
  const hit = RECENT.get(path); if (hit && Date.now() - hit.at < 4000) return structuredClone(hit.j);
  if (INFLIGHT.has(path)) return structuredClone(await INFLIGHT.get(path));
  const pr = apiRaw(path, opts).then(j => { RECENT.set(path, { j, at: Date.now() }); return j; }).finally(() => INFLIGHT.delete(path));
  INFLIGHT.set(path, pr);
  return structuredClone(await pr);
}
async function apiRaw(path, opts) {
  const r = await fetch(path, { credentials: 'same-origin', ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || 'error'), { status: r.status, code: j.error, data: j });
  return j;
}
const fmtPx = v => !Number.isFinite(v) ? '—' : v >= 1000 ? '$' + Math.round(v).toLocaleString('en') : v >= 100 ? '$' + v.toFixed(1) : v >= 1 ? '$' + v.toFixed(2) : v >= .01 ? '$' + v.toFixed(4) : '$' + v.toPrecision(3);
const fmtUsd = v => v >= 1e9 ? '$' + (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? '$' + (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? '$' + (v / 1e3).toFixed(0) + 'K' : '$' + Math.round(v);
const pct = (p, d = 1) => (p * 100).toFixed(d) + '%';
const dayName = d => new Date(Date.now() + d * 864e5).toLocaleDateString(LOC, { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');
const short = a => a.slice(0, 4) + '…' + a.slice(-4);
const VENUE = { jupiter: 'Jupiter Perps', phoenix: 'Phoenix', hyperliquid: 'Hyperliquid', pacifica: 'Pacifica testnet' };
const venueName = v => VENUE[v] ?? v;
const el = (tag, attrs, parent) => { const n = document.createElementNS(NS, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); if (parent) parent.appendChild(n); return n; };
const COLORS = ['#3A3A40', '#3F5F4F', '#7A5A2E', '#6B4A3A', '#3E4A63', '#5A4466', '#2F5560'];
const colorOf = s => COLORS[[...s].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
/* coin avatar: the real logo (served by Halley from CoinGecko); the letters stay underneath until it loads */
const iconUrl = (sym, mint) => `/api/icon?s=${encodeURIComponent(String(sym || '').replace('$', ''))}${mint && !String(mint).includes(':') ? '&m=' + encodeURIComponent(mint) : ''}`;
const av = (sym, mint) => `<span class="av" style="background:${colorOf(sym || '?')}">${esc(String(sym || '?').replace('$', '').slice(0, 3).toUpperCase())}<img class="ci" src="${iconUrl(sym, mint)}" alt="" loading="lazy"></span>`;
addEventListener('error', e => { if (e.target?.classList?.contains('ci')) e.target.remove(); }, true);
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 2600); }
const ERR = { data_not_configured: 'Live market data is being connected.', data_rate_limited: 'Data provider is busy, try again in a minute.', no_pool: 'No pool with liquidity for this token.', short_history: 'Not enough price history for this token yet.', bad_strike: 'Pick a level closer to the price.', too_many_requests: 'Too many requests, slow down a little.', engine_unavailable: 'The Halley engine is not reachable right now. Try again in a minute.', bad_level: 'Pick a level closer to the price.' };
const errText = e => ERR[e.code] || 'Something went wrong. Try again.';

/* ---------------- language: English or Ukrainian, kept in a cookie by the server ---------------- */
const LANG = document.documentElement.lang === 'uk' ? 'uk' : 'en';
(() => {
  const b = $('#lang'); if (!b) return;
  b.textContent = LANG === 'uk' ? 'EN' : 'UA';
  b.setAttribute('aria-label', LANG === 'uk' ? 'Language: English' : 'Мова: українська');
  b.title = LANG === 'uk' ? 'In English' : 'Українською';
  b.addEventListener('click', () => { const u = new URL(location.href); u.searchParams.set('lang', LANG === 'uk' ? 'en' : 'uk'); location.href = u; });
})();

/* ---------------- theme ---------------- */
$('#theme').addEventListener('click', () => {
  const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = t; localStorage.setItem('halley-theme', t);
  document.querySelector('meta[name=theme-color]').content = t === 'dark' ? '#111114' : '#F2F2EF';
});

/* ---------------- state ---------------- */
const S = { token: null, dir: 'above', strike: null, days: 7, odds: null, board: [], me: null };
/* halley.live is the shell; /app is the product. Same script, two modes. */
const APP = /^\/(app|m|c)(\/|$)/.test(location.pathname);
document.body.classList.toggle('app', APP);
const VIEWS = { home: 'Overview', mine: 'My cover', wallets: 'Wallets and signals', plan: 'Plan', positions: 'Positions', check: 'Check and open', funding: 'Earn funding', trade: 'Pacifica account', hyperliquid: 'Hyperliquid', cover: 'Cover market' };
const ALIAS = { carry: 'funding', pacifica: 'trade', account: 'home', live: 'cover', sell: 'cover', levels: 'cover', inst: 'cover', court: 'mine' };
const ACC_VIEWS = ['home', 'mine', 'wallets', 'plan'];
function curView() { const h = location.hash.slice(1), v = ALIAS[h] ?? h; return VIEWS[v] ? v : (S.me ? 'home' : 'positions'); }
function route(scroll = true) {
  if (!APP) return;
  const v = curView(), acc = ACC_VIEWS.includes(v);
  document.querySelectorAll('[data-view]').forEach(el => el.classList.toggle('v-on', el.dataset.view.split(' ').includes(v)));
  document.querySelectorAll('[data-sub]').forEach(el => el.classList.toggle('s-on', el.dataset.sub.split(' ').includes(v)));
  document.querySelectorAll('.app-nav a[data-v]').forEach(a => a.classList.toggle('on', a.dataset.v === v));
  const an = document.querySelector('.app-nav'), on = an?.querySelector('a.on');   // phones: keep the open tab in view
  if (an && on && an.scrollWidth > an.clientWidth) an.scrollTo({ left: on.offsetLeft - (an.clientWidth - on.offsetWidth) / 2, behavior: 'smooth' });
  document.body.dataset.view = v;
  const t = document.querySelector('#acTitle'); if (t) t.textContent = VIEWS[v];
  document.querySelector('#account')?.classList.toggle('gated', acc && !S.me);
  document.title = `${VIEWS[v]} · Halley`;
  if (scroll) scrollTo(0, 0);
}
/** Go to a part of the product: inside the app it switches the view, on the site it opens the app there. */
function goView(v, q = '') { if (APP) { if (location.hash.slice(1) === v) route(); else location.hash = v; } else location.href = `/app${q}#${v}`; }
addEventListener('hashchange', () => route());
const params = new URLSearchParams(location.search);

/* ---------------- segmented control ---------------- */
function seg(g, onPick) {
  const pill = g.querySelector('.pill'), bs = [...g.querySelectorAll('button')];
  const place = b => { pill.style.left = b.offsetLeft + 'px'; pill.style.width = b.offsetWidth + 'px'; };
  bs.forEach(b => b.addEventListener('click', () => { bs.forEach(x => x.setAttribute('aria-pressed', x === b)); place(b); onPick?.(b); }));
  const set = v => { const b = bs.find(x => x.dataset.d == v); if (b) { bs.forEach(x => x.setAttribute('aria-pressed', x === b)); place(b); } };
  requestAnimationFrame(() => place(bs.find(b => b.getAttribute('aria-pressed') === 'true')));
  return set;
}
const setDays = seg($('#days'), b => { S.days = +b.dataset.d; loadOdds(); });

/* ---------------- orbit (Kepler ellipse, sun at focus) ---------------- */
const a = 290, e = .74, b = a * Math.sqrt(1 - e * e), C = { x: 340, y: 286 }, F = { x: C.x + a * e, y: C.y };
const SPAN = 14, MSPAN = Math.PI * .93;
let VB = [-10, 0, 740, 560];
function kepler(M) { let E = M + e * Math.sin(M); for (let i = 0; i < 40; i++) E -= (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E)); return E; }
function posAt(d) { const E = kepler(Math.max(-SPAN, Math.min(SPAN, d)) / SPAN * MSPAN); return { x: C.x + a * Math.cos(E), y: C.y - b * Math.sin(E) }; }
function normal(p) { const nx = (p.x - C.x) / (a * a), ny = (p.y - C.y) / (b * b), l = Math.hypot(nx, ny); return { x: nx / l, y: ny / l }; }
function arcPath(d0, d1, n = 120) { let s = ''; for (let i = 0; i <= n; i++) { const p = posAt(d0 + (d1 - d0) * i / n); s += (i ? 'L' : 'M') + p.x.toFixed(1) + ',' + p.y.toFixed(1); } return s; }

function orbitItems() {
  const items = S.board.map(x => ({ ...x, key: x.mint }));
  if (S.token && S.odds) {
    const cur = { key: 'sel', mint: S.token.mint, symbol: S.token.symbol, days: S.days, fair: S.dir === 'above' ? S.odds.above : S.odds.below, sel: true };
    const i = items.findIndex(x => x.mint === cur.mint && x.days === cur.days);
    if (i >= 0) items[i] = { ...items[i], sel: true, fair: cur.fair }; else items.push(cur);
  }
  return items;
}
function drawOrbit(animateTo) {
  const svg = $('#orbit'); svg.innerHTML = '';
  const mob = innerWidth < 720;
  VB = mob ? [-100, -56, 920, 650] : [-10, 0, 740, 560]; svg.setAttribute('viewBox', VB.join(' '));
  const defs = el('defs', {}, svg), g0 = el('g', {}, svg);
  for (let i = 0; i < 24; i++) { const an = i / 24 * Math.PI * 2; el('line', { class: 'g-ray', x1: F.x + Math.cos(an) * 40, y1: F.y + Math.sin(an) * 40, x2: F.x + Math.cos(an) * 900, y2: F.y + Math.sin(an) * 900 }, g0); }
  [90, 180, 300, 440].forEach(r => el('circle', { class: 'g-ring', cx: F.x, cy: F.y, r }, g0));
  el('path', { class: 'orb-past', d: arcPath(-SPAN, 0) }, svg);
  el('path', { class: 'orb-fut', d: arcPath(0, SPAN) }, svg);
  const prog = el('path', { class: 'orb-prog', d: arcPath(0, S.days) }, svg);
  for (let d = -SPAN; d <= SPAN; d++) {
    const p = posAt(d), n = normal(p), maj = d % 7 === 0, L = maj ? 10 : 5;
    el('line', { class: 'tick' + (maj ? ' maj' : ''), x1: p.x - n.x * L, y1: p.y - n.y * L, x2: p.x - n.x, y2: p.y - n.y }, svg);
    if (maj && !(mob && d === 0)) { const t = el('text', { class: 'tl' + (d === 0 ? ' now' : ''), x: p.x - n.x * (mob ? 44 : 22), y: p.y - n.y * (mob ? 44 : 22) + (mob ? 10 : 4), 'text-anchor': 'middle' }, svg); t.textContent = d === 0 ? 'now' : (d > 0 ? '+' : '−') + Math.abs(d) + UN.d.trim(); }
  }
  el('circle', { class: 'sun-r', cx: F.x, cy: F.y, r: 22 }, svg);
  el('circle', { class: 'sun-c', cx: F.x, cy: F.y, r: 9 }, svg);
  const sl = el('text', { class: 'sun-l', x: F.x, y: F.y + (mob ? 62 : 40), 'text-anchor': 'middle' }, svg); sl.textContent = 'Sol';
  const p0 = posAt(0); const dx = p0.x - F.x, dy = p0.y - F.y, dl = Math.hypot(dx, dy), ux = dx / dl, uy = dy / dl, px = -uy, py = ux, TL = 64, TW = 9;
  const gr = el('linearGradient', { id: 'tailg', gradientUnits: 'userSpaceOnUse', x1: p0.x, y1: p0.y, x2: p0.x + ux * TL, y2: p0.y + uy * TL }, defs);
  el('stop', { offset: 0, 'stop-color': '#FF6A3D', 'stop-opacity': .9 }, gr); el('stop', { offset: 1, 'stop-color': '#FF6A3D', 'stop-opacity': 0 }, gr);
  el('path', { d: `M${p0.x + px * 3},${p0.y + py * 3} L${p0.x + ux * TL + px * TW},${p0.y + uy * TL + py * TW} L${p0.x + ux * TL - px * TW},${p0.y + uy * TL - py * TW} L${p0.x - px * 3},${p0.y - py * 3}Z`, fill: 'url(#tailg)' }, svg);
  el('circle', { cx: p0.x, cy: p0.y, r: 4.5, fill: '#FF6A3D' }, svg);
  for (const m of orbitItems()) {
    const p = posAt(m.days), n = normal(p), g = el('g', { class: 'mk' + (m.sel ? ' on' : ''), tabindex: 0 }, svg);
    const off = mob ? 40 : 26, lx = p.x + n.x * off, ly = p.y + n.y * off, anchor = n.x > .25 ? 'start' : n.x < -.25 ? 'end' : 'middle';
    const up = n.y < -.3, lh = mob ? 30 : 14;
    const ty = up ? ly - lh - (mob ? 6 : 4) : ly - (mob ? 4 : 2), py2 = up ? ly - (mob ? 6 : 4) : ly + lh + (mob ? 2 : 0);
    el('line', { class: 'lead', x1: p.x + n.x * 8, y1: p.y + n.y * 8, x2: p.x + n.x * (off - 6), y2: p.y + n.y * (off - 6) }, g);
    el('circle', { class: 'hit', cx: p.x, cy: p.y, r: 18 }, g);
    el('circle', { class: 'ring', cx: p.x, cy: p.y, r: 11 }, g);
    el('circle', { class: 'dot', cx: p.x, cy: p.y, r: 5 }, g);
    el('text', { class: 'lt', x: lx, y: ty, 'text-anchor': anchor }, g).textContent = m.symbol;
    el('text', { class: 'lp', x: lx, y: py2, 'text-anchor': anchor }, g).textContent = pct(m.fair);
    const pick = () => { if (!m.sel) pickBoard(m); };
    g.addEventListener('click', pick);
    g.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); pick(); } });
    g.addEventListener('mouseenter', () => showTip(m, p));
    g.addEventListener('mouseleave', () => $('#tip').classList.remove('on'));
  }
  if (animateTo && !reduce) { const L = prog.getTotalLength(); prog.style.strokeDasharray = L; prog.style.strokeDashoffset = L; prog.getBoundingClientRect(); prog.style.transition = 'stroke-dashoffset 700ms cubic-bezier(.2,0,0,1)'; prog.style.strokeDashoffset = 0; }
}
function showTip(m, p) {
  const r = $('#orbit').getBoundingClientRect(), s = Math.min(r.width / VB[2], r.height / VB[3]), ox = (r.width - VB[2] * s) / 2 - VB[0] * s, oy = (r.height - VB[3] * s) / 2 - VB[1] * s;
  const tip = $('#tip');
  tip.innerHTML = `<b>${esc(m.symbol)}${m.strike ? ' ' + m.dir + ' ' + fmtPx(m.strike) : ''}</b><br><span class="t3">closes ${dayName(m.days)} · fair ${pct(m.fair)}</span>`;
  tip.style.left = (ox + p.x * s + 14) + 'px'; tip.style.top = (oy + p.y * s - 44) + 'px'; tip.classList.add('on');
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/* ---------------- selected question ---------------- */
function pickBoard(m, quiet) {
  S.token = { mint: m.mint, symbol: m.symbol, name: m.name, price: m.price };
  S.dir = m.dir; S.strike = m.strike; S.days = m.days; setDaysNearest(m.days);
  loadOdds(true);
  if (!quiet && innerWidth < 1080) $('#side').scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
}
function setDaysNearest(d) { setDays([1, 3, 7, 14].includes(d) ? d : -1); }

let oddsSeq = 0, shownP = null;
async function loadOdds(animateOrbit) {
  if (!S.token) return;
  const my = ++oddsSeq;
  $('#py').classList.add('skel');
  try {
    if (!S.strike) { S.strike = Number((S.token.price * 1.05).toPrecision(4)); S.dir = 'above'; }
    const o = await api(`/api/odds?mint=${S.token.mint}&strike=${S.strike}&days=${S.days}`);
    if (my !== oddsSeq) return;
    S.odds = o; S.token = { ...S.token, ...o.token };
    renderSide(); drawTail(); drawOrbit(animateOrbit); renderRecord(); minis();
    if (new URLSearchParams(location.search).get('mint')) history.replaceState(null, '', `?mint=${S.token.mint}&strike=${S.strike}&days=${S.days}&dir=${S.dir}`);
  } catch (e) {
    if (my !== oddsSeq) return;
    $('#qtxt').textContent = errText(e);
  } finally { if (my === oddsSeq) $('#py').classList.remove('skel'); }
}
function countTo(to) {
  const n = $('#py'), from = shownP ?? to; shownP = to;
  if (reduce || from === to) { n.textContent = to.toFixed(1) + '%'; return; }
  const t0 = performance.now(); const f = t => { const k = Math.min(1, (t - t0) / 500), q = 1 - Math.pow(1 - k, 3); n.textContent = (from + (to - from) * q).toFixed(1) + '%'; if (k < 1) requestAnimationFrame(f); }; requestAnimationFrame(f);
}
function renderSide() {
  const t = S.token, o = S.odds, p = S.dir === 'above' ? o.above : o.below, d = (S.strike / t.price - 1) * 100;
  $('#av').innerHTML = esc(t.symbol.slice(0, 3).toUpperCase()) + `<img class="ci" src="${iconUrl(t.symbol, t.mint)}" alt="">`; $('#av').style.background = colorOf(t.symbol);
  $('#who').textContent = `${t.name} · ${fmtPx(t.price)}`;
  $('#src').textContent = o.source === 'engine' ? 'engine' : 'open model';
  $('#qtxt').innerHTML = `${esc(t.symbol)} ${S.dir} <em>${fmtPx(S.strike)}</em> by ${dayName(S.days)}`;
  countTo(p * 100);
  $('#pn').textContent = pct(1 - p);
  $('#pd').textContent = (d >= 0 ? '+' : '−') + Math.abs(d).toFixed(1) + '%';
  const seedBps = S.dir === 'above' ? o.seedBps : Math.min(9900, Math.max(100, Math.round(o.below * 1e4)));
  $('#seed').textContent = seedBps.toLocaleString('en') + ' bps';
  $('#cov').textContent = o.calibration?.coverage80 != null ? `${pct(o.calibration.coverage80)} of ${o.calibration.n}` : '—';
  updateOpenBtn();
}
function updateOpenBtn() {
  const b = $('#open');
  if (!S.me) { b.textContent = 'Connect wallet to open'; return; }
  if (!S.odds) { b.textContent = 'Open market'; return; }
  const p = S.dir === 'above' ? S.odds.above : S.odds.below;
  b.textContent = 'Open market at ' + Math.min(99, Math.max(1, Math.round(p * 100))) + '¢';
}

/* ---------------- level chart: where the price has been (CoinGecko daily closes), drag the level ---------------- */
function drawTail() {
  const svg = $('#tail'), o = S.odds; if (!o) return;
  const w = svg.clientWidth || 376, h = 172, L = 8, R = 8, T0 = 22, B = 24, spot = S.token.price;
  const hist = (o.history || []).filter(v => v > 0), lh = hist.map(v => Math.log(v / spot));
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  const lo = Math.min(-0.1, ...lh, Math.log(S.strike / spot)), hi = Math.max(0.1, ...lh, Math.log(S.strike / spot));
  const pad = (hi - lo) * 0.15, x0 = lo - pad, x1 = hi + pad;
  const X = lx => L + (lx - x0) / (x1 - x0) * (w - L - R);
  const NB = 36, bins = new Array(NB).fill(0);
  lh.forEach(v => { bins[Math.min(NB - 1, Math.max(0, Math.floor((v - x0) / (x1 - x0) * NB)))]++; });
  const sm = bins.map((_, i) => (bins[i - 1] || 0) * .25 + bins[i] * .5 + (bins[i + 1] || 0) * .25), mx = Math.max(1e-9, ...sm);
  const Y = q => h - B - q * (h - B - T0);
  const pts = sm.map((v, i) => [X(x0 + (i + .5) / NB * (x1 - x0)), Y(v / mx)]);
  pts.unshift([X(x0), Y(0)]); pts.push([X(x1), Y(0)]);
  const curve = 'M' + pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join('L');
  const kl = Math.log(S.strike / spot), kx = X(Math.min(x1, Math.max(x0, kl)));
  const side = S.dir === 'above' ? pts.filter(p => p[0] >= kx) : pts.filter(p => p[0] <= kx);
  const area = side.length ? `M${side[0][0]},${Y(0)}` + side.map(p => `L${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('') + `L${side[side.length - 1][0]},${Y(0)}Z` : '';
  let ax = '';
  [0, .25, .5, .75, 1].forEach(f => { const lx = x0 + f * (x1 - x0), x = X(lx); ax += `<line class="gl" x1="${x}" x2="${x}" y1="${T0}" y2="${h - B}"/><text class="al" x="${x}" y="${h - 6}" text-anchor="${f === 0 ? 'start' : f === 1 ? 'end' : 'middle'}">${fmtPx(spot * Math.exp(lx))}</text>`; });
  const gx2 = S.dir === 'above' ? w - R : L, right = kx > w * .7;
  svg.innerHTML = `<defs><linearGradient id="massg" gradientUnits="userSpaceOnUse" x1="${kx}" y1="0" x2="${gx2}" y2="0"><stop offset="0" stop-color="#FF6A3D" stop-opacity=".42"/><stop offset="1" stop-color="#FF6A3D" stop-opacity=".06"/></linearGradient></defs>
    ${ax}<line class="ax" x1="${L}" x2="${w - R}" y1="${h - B}" y2="${h - B}"/>
    <path d="${area}" fill="url(#massg)"/><path class="curve" d="${curve}"/>
    <line class="spot" x1="${X(0)}" x2="${X(0)}" y1="${T0 - 6}" y2="${h - B}"/>
    <line class="strike" x1="${kx}" x2="${kx}" y1="${T0 - 6}" y2="${h - B}"/>
    <rect class="knob" x="${kx - 5}" y="${T0 - 14}" width="10" height="10" rx="2"/>
    <text class="sl" x="${kx + (right ? -10 : 10)}" y="${T0 - 5}" text-anchor="${right ? 'end' : 'start'}">${fmtPx(S.strike)}</text>
    <rect class="knob-h" x="${kx - 16}" y="0" width="32" height="${h - B}"/>`;
  svg._map = { x0, x1, L, R, w };
}
(function drag() {
  const svg = $('#tail'); let on = false, raf, timer;
  const at = ev => {
    const mp = svg._map; if (!mp || !S.token) return;
    const r = svg.getBoundingClientRect(), x = (ev.clientX - r.left) * (mp.w / r.width);
    const f = Math.min(1, Math.max(0, (x - mp.L) / (mp.w - mp.L - mp.R)));
    S.strike = Number((S.token.price * Math.exp(mp.x0 + f * (mp.x1 - mp.x0))).toPrecision(4));
    cancelAnimationFrame(raf); raf = requestAnimationFrame(drawTail);
    $('#qtxt').innerHTML = `${esc(S.token.symbol)} ${S.dir} <em>${fmtPx(S.strike)}</em> by ${dayName(S.days)}`;
    clearTimeout(timer); timer = setTimeout(() => loadOdds(false), 220);
  };
  svg.addEventListener('pointerdown', ev => { on = true; svg.setPointerCapture(ev.pointerId); at(ev); });
  svg.addEventListener('pointermove', ev => { if (on) at(ev); });
  svg.addEventListener('pointerup', () => on = false);
})();

/* ---------------- board + table ---------------- */
async function loadBoard() {
  try {
    S.board = await api('/api/board');
    if ($('#rows')) $('#rows').innerHTML = S.board.length ? S.board.map((m, i) => `<tr data-i="${i}"><td><div class="tk">${av(m.symbol, m.mint)}<span>${esc(m.symbol)} ${m.dir} <span class="num">${fmtPx(m.strike)}</span> <span class="t3">by ${dayName(m.days)}</span></span></div></td>
      <td class="r num">${pct(m.fair)}</td><td class="r num hide-m">${fmtPx(m.price)}</td><td class="r num hide-m">${fmtUsd(m.liquidityUsd)}</td><td class="r num">${m.days}d</td></tr>`).join('')
      : '<tr><td colspan="5" class="t3">No prices yet.</td></tr>';
    document.querySelectorAll('#rows tr[data-i]').forEach(r => r.addEventListener('click', () => { pickBoard(S.board[+r.dataset.i]); $('#inst').scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' }); }));
    drawOrbit(false);
    return S.board;
  } catch (e) {
    if ($('#rows')) $('#rows').innerHTML = `<tr><td colspan="5" class="t3">${esc(errText(e))}</td></tr>`;
    return [];
  }
}

/* ---------------- track record (live from the selected token) ---------------- */
const covCache = {};
async function renderRecord() {
  const t = S.token; if (!t || !$('#stripCov')) return;
  const c7 = await (covCache[t.mint + 7] ??= api(`/api/odds?mint=${t.mint}&strike=${t.price}&days=7`).then(o => o.calibration).catch(() => null));
  if (c7?.coverage80 != null) { $('#stripCov').textContent = pct(c7.coverage80); $('#stripCovL').textContent = `of ${c7.n} 7-day ${t.symbol} ranges held, target 80%`; }
}

/* ---------------- mini charts ---------------- */
function minis() {
  const h = S.odds?.history; if (!h?.length || !$('#m1')) return;
  const mn = Math.min(...h), mx = Math.max(...h);
  $('#m1').innerHTML = `<line class="ml" x1="0" x2="320" y1="119" y2="119"/><path class="m1" d="M${h.map((x, i) => (i / (h.length - 1) * 320).toFixed(1) + ',' + (108 - (x - mn) / ((mx - mn) || 1) * 92).toFixed(1)).join('L')}"/>`;
  let up = [], dn = []; for (let i = 0; i <= 40; i++) { const x = i / 40 * 300, w2 = Math.sqrt(i / 40) * 46; up.push(x.toFixed(1) + ',' + (60 - w2).toFixed(1)); dn.unshift(x.toFixed(1) + ',' + (60 + w2).toFixed(1)); }
  $('#m2').innerHTML = `<path d="M${up.concat(dn).join('L')}Z" fill="var(--bg-4)"/><line class="ml" x1="0" x2="320" y1="60" y2="60" stroke-dasharray="2 3"/><line class="ma" x1="0" x2="300" y1="36" y2="36"/><text class="mt" x="306" y="40">level</text>`;
  const p = S.dir === 'above' ? S.odds.above : S.odds.below, y = 120 - p * 100 * 1.1;
  $('#m3').innerHTML = `<line class="ml" x1="0" x2="320" y1="${y}" y2="${y}" stroke-dasharray="2 3"/><text class="mt" x="0" y="${y - 6}">opens at ${Math.round(p * 100)}¢</text><circle cx="4" cy="${y}" r="3.5" fill="#FF6A3D"/>`;
}

/* ---------------- search ---------------- */
(function search() {
  const q = $('#q'), dd = $('#dd'); let timer, list = [], act = -1;
  const close = () => { dd.classList.add('hidden'); act = -1; };
  const render = () => {
    dd.innerHTML = list.length ? list.map((t, i) => `<button role="option" class="${i === act ? 'act' : ''}" data-i="${i}">${av(t.symbol, t.mint)}<span class="nm">${esc(t.symbol)}<small>${esc(t.name)} · ${short(t.mint)}</small></span><span class="px num">${fmtPx(t.price)}</span></button>`).join('') : '<div class="msg">No Solana tokens found</div>';
    dd.classList.remove('hidden');
    dd.querySelectorAll('button').forEach(b => b.addEventListener('mousedown', ev => { ev.preventDefault(); choose(list[+b.dataset.i]); }));
  };
  const choose = t => { close(); q.value = ''; q.blur(); S.token = t; S.strike = null; loadOdds(true); };
  q.addEventListener('input', () => {
    clearTimeout(timer); const v = q.value.trim(); if (v.length < 2) return close();
    dd.innerHTML = '<div class="msg">Searching…</div>'; dd.classList.remove('hidden');
    timer = setTimeout(async () => { try { list = await api('/api/search?q=' + encodeURIComponent(v)); act = list.length ? 0 : -1; render(); } catch (e) { dd.innerHTML = `<div class="msg">${esc(errText(e))}</div>`; } }, 250);
  });
  q.addEventListener('keydown', ev => {
    if (dd.classList.contains('hidden')) return;
    if (ev.key === 'ArrowDown') { act = Math.min(list.length - 1, act + 1); render(); ev.preventDefault(); }
    if (ev.key === 'ArrowUp') { act = Math.max(0, act - 1); render(); ev.preventDefault(); }
    if (ev.key === 'Enter' && list[act]) { choose(list[act]); ev.preventDefault(); }
    if (ev.key === 'Escape') close();
  });
  q.addEventListener('blur', () => setTimeout(close, 100));
  addEventListener('keydown', ev => { if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') { ev.preventDefault(); q.focus(); } });
})();

/* ---------------- wallets: Wallet Standard (Phantom, MetaMask, Solflare, Backpack…) ---------------- */
const wallets = [];
function addWallet(w) {
  const ok = w?.chains?.some(c => c.startsWith('solana:')) && w.features?.['standard:connect'] && w.features?.['solana:signMessage'];
  if (ok && !wallets.some(x => x.name === w.name)) wallets.push(w);
  if (!$('#scrim').classList.contains('on')) return; renderWallets();
}
(function discover() {
  const api2 = Object.freeze({ register: (...ws) => { ws.forEach(addWallet); return () => {}; } });
  addEventListener('wallet-standard:register-wallet', ev => { try { ev.detail(api2); } catch {} });
  try { dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api2 })); } catch {}
})();
const INSTALL = [
  { name: 'Phantom', url: 'https://phantom.com/download' },
  { name: 'MetaMask', url: 'https://metamask.io/download' },
];
function renderWallets() {
  const wl = $('#wl'); wl.innerHTML = '';
  if (window.crypto?.subtle) { const g = document.createElement('button'); g.className = 'guest'; g.innerHTML = '<span class="ph" style="background:#FF6A3D"></span>Guest wallet<small>one tap · devnet</small>'; g.onclick = connectGuest; wl.appendChild(g); }
  const legacy = !wallets.some(w => /phantom/i.test(w.name)) && window.phantom?.solana?.isPhantom;
  wallets.forEach(w => { const b = document.createElement('button'); b.innerHTML = `${w.icon ? `<img alt="" src="${esc(w.icon)}">` : '<span class="ph"></span>'}${esc(w.name)}<small>detected</small>`; b.onclick = () => connectStd(w); wl.appendChild(b); });
  if (legacy) { const b = document.createElement('button'); b.innerHTML = '<span class="ph"></span>Phantom<small>detected</small>'; b.onclick = connectPhantomLegacy; wl.appendChild(b); }
  INSTALL.filter(i => !wallets.some(w => w.name.toLowerCase().includes(i.name.toLowerCase())) && !(legacy && i.name === 'Phantom')).forEach(i => {
    const a2 = document.createElement('a'); a2.href = i.url; a2.target = '_blank'; a2.rel = 'noopener'; a2.innerHTML = `<span class="ph"></span>${i.name}<small>install</small>`; wl.appendChild(a2);
  });
}
const openModal = () => { $('#merr').classList.add('hidden'); renderWallets(); $('#scrim').classList.add('on'); $('#scrim').setAttribute('aria-hidden', 'false'); };
const closeModal = () => { $('#scrim').classList.remove('on'); $('#scrim').setAttribute('aria-hidden', 'true'); };
$('#mx').onclick = closeModal; $('#scrim').addEventListener('click', ev => { if (ev.target.id === 'scrim') closeModal(); });
addEventListener('keydown', ev => { if (ev.key === 'Escape') closeModal(); });
const merr = m => { $('#merr').textContent = m; $('#merr').classList.remove('hidden'); };
const b64 = u8 => btoa(String.fromCharCode(...u8));

async function signIn(address, signFn) {
  const { message, ticket } = await api('/api/auth/nonce?address=' + address);
  const sig = await signFn(new TextEncoder().encode(message));
  const r = await api('/api/auth/verify', { method: 'POST', body: JSON.stringify({ ticket, signature: b64(sig) }) });
  setMe(r.address); closeModal(); toast('Wallet connected');
}
async function connectStd(w) {
  try {
    const { accounts } = await w.features['standard:connect'].connect();
    const acc = accounts.find(x => x.chains?.some(c => c.startsWith('solana:'))) ?? accounts[0];
    if (!acc) return merr('No Solana account in this wallet.');
    await signIn(acc.address, async msg => (await w.features['solana:signMessage'].signMessage({ account: acc, message: msg }))[0].signature);
    SIGNER = { kind: 'std', w, acc }; localStorage.setItem('halley-wallet', w.name);
  } catch (e) { merr(e?.code === 4001 || /reject/i.test(e?.message) ? 'Request rejected in the wallet.' : 'Could not connect: ' + (e?.message || 'error')); }
}
async function connectPhantomLegacy() {
  try {
    const p = window.phantom.solana; const r = await p.connect();
    await signIn(r.publicKey.toString(), async msg => (await p.signMessage(msg, 'utf8')).signature);
  } catch (e) { merr(/reject/i.test(e?.message) ? 'Request rejected in the wallet.' : 'Could not connect: ' + (e?.message || 'error')); }
}
function setMe(address) {
  S.me = address;
  $('#wallet').textContent = APP ? (address ? short(address) : (innerWidth < 480 ? 'Connect' : 'Connect wallet')) : 'Open app';
  $('#wallet').classList.toggle('num', Boolean(APP && address));
  $('#acctAddr').textContent = address || '';
  $('#posMine')?.classList.toggle('hidden', !address);
  if (APP && address) pacLoad().then(() => { if (CK.res) openLine(); const v = curView(); if (v === 'funding') { fuRender(); fuList(); } if (v === 'trade') trLoad(); if (v === 'hyperliquid') hlLoad(); }); else PAC = null;
  updateOpenBtn(); if (APP && address) refreshBal(); if (APP) { loadLive(); loadCourt(); loadAccount(); } route(false);
}
$('#wallet').addEventListener('click', ev => { ev.stopPropagation(); if (!APP) return goView(S.me ? 'home' : 'home'); if (!S.me) return openModal(); $('#acctMenu').classList.toggle('hidden'); });
document.addEventListener('click', () => $('#acctMenu').classList.add('hidden'));
$('#copyAddr').onclick = () => { navigator.clipboard?.writeText(S.me); toast('Address copied'); };
$('#logout').onclick = async () => { await api('/api/auth/logout', { method: 'POST', body: '{}' }).catch(() => {}); setMe(null); toast('Disconnected'); };


/* ---------------- countdown ---------------- */
setInterval(() => {
  if (!S.odds) return; const left = Math.max(0, Date.parse(S.odds.closesAt) - Date.now());
  const dd = Math.floor(left / 864e5), hh = Math.floor(left % 864e5 / 36e5), mm = Math.floor(left % 36e5 / 6e4), ss = Math.floor(left % 6e4 / 1e3);
  $('#cd').textContent = `${dayName(S.days)} · in ${dd ? dd + UN.d + ' ' : ''}${[hh, mm, ss].map(v => String(v).padStart(2, '0')).join(':')}`;
}, 1000);

/* ---------------- boot ---------------- */
async function boot() {
  requestAnimationFrame(() => document.body.classList.add('ready'));
  drawOrbit(false);
  route(false);
  api('/api/me').then(r => setMe(r.address)).catch(() => {});
  const h = await api('/api/health').catch(() => ({ data: false }));
  if (!h.data) { $('#banner').classList.remove('hidden'); $('#qtxt').textContent = 'Live data is being connected'; return; }
  if (APP) { loadLive(); loadCourt(); } else loadRecord();
  if (!APP) return;
  const mp = location.pathname.match(/^\/m\/([1-9A-HJ-NP-Za-km-z]{32,44})$/); if (mp) openMarketView(mp[1]);
  const want = params.get('mint');
  const board = await loadBoard();
  if (want) {
    try { const t = await api('/api/token?mint=' + encodeURIComponent(want)); S.token = t; S.strike = Number(params.get('strike')) || null; S.days = Math.min(30, Math.max(1, Number(params.get('days')) || 7)); S.dir = params.get('dir') === 'below' ? 'below' : 'above'; setDaysNearest(S.days); return loadOdds(true); } catch {}
  }
  const first = board.find(m => m.mint === SOL_MINT) ?? board[0];
  if (first) pickBoard(first, true);
}
boot();
let rt; addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { drawOrbit(false); drawTail(); }, 120); });

/* ================= markets: open, trade, settle (Solana devnet, pm-AMM) ================= */
let SIGNER = null;
const B58A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const b58 = u8 => { let n = 0n; for (const x of u8) n = n * 256n + BigInt(x); let s = ''; while (n > 0n) { s = B58A[Number(n % 58n)] + s; n /= 58n; } for (const x of u8) { if (x) break; s = '1' + s; } return s; };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const MERR = { sign_in: 'Connect a wallet first.', market_limit: 'You opened 5 markets today. Try again tomorrow.', market_limit_global: 'Daily market limit reached. Try again tomorrow.',
  maker_needs_sol: 'The market maker is refilling devnet SOL. Try again in a few minutes.', maker_needs_usdc: 'The market maker is refilling test USDC. Try again in a minute.',
  chain_not_configured: 'Markets are not switched on yet.', market_closed: 'This market is closed.', touched: 'The level is already touched: cover is no longer sold on this market.', closing: 'The market closes in a few minutes: new buys are off.', bad_amount: 'Amount between 0.1 and 500 mUSDC.', expired: 'Took too long. Try again.',
  tx_failed: 'The transaction failed on chain. Try again.', price_moved: 'The price moved. Try again.', insufficient_funds: 'Not enough test funds. Use Get test mUSDC in the wallet menu.', faucet_wait: 'Test funds: one claim per hour. Try a bit later.', not_resolved: 'Not settled yet.', not_touched: 'No touch on record yet.', no_yes: 'You hold no YES on this market.', reserve_empty: 'The program reserve is empty right now. Try again later or claim at the close.' };
const mErr = e => MERR[e.code] || ERR[e.code] || errText(e);
MERR.cover_full = 'You already hold cover for this position\'s full margin.';
const overCover = d => { const a = $('#mkAmt'); if (a && d?.maxAmount) a.value = d.maxAmount.toFixed(2); return `This policy covers ${(+d?.coverUsdc || 0).toFixed(2)} mUSDC of margin. Up to ${(+d?.maxAmount || 0).toFixed(2)} mUSDC more fits: the amount is set to that.`; };

/* guest wallet: an Ed25519 key made in this browser (devnet only, test funds) */
async function guestKey() {
  const saved = localStorage.getItem('halley-guest');
  if (saved) { const j = JSON.parse(saved); const key = await crypto.subtle.importKey('jwk', j.jwk, { name: 'Ed25519' }, false, ['sign']); return { key, address: j.address }; }
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)), jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const address = b58(pub); localStorage.setItem('halley-guest', JSON.stringify({ address, jwk }));
  return { key: kp.privateKey, address };
}
async function connectGuest() {
  try {
    const g = await guestKey();
    await signIn(g.address, async msg => new Uint8Array(await crypto.subtle.sign('Ed25519', g.key, msg)));
    SIGNER = { kind: 'guest', key: g.key, address: g.address }; localStorage.setItem('halley-wallet', 'guest');
    const w = await api('/api/wallet').catch(() => null);
    if (!w || w.usdc < 5) { toast('Funding your guest wallet with test mUSDC…'); await api('/api/faucet', { method: 'POST', body: '{}' }).catch(() => {}); }
    refreshBal();
  } catch (e) { merr('This browser cannot make a guest wallet. Try Chrome, Safari or Firefox, or a wallet app.'); }
}
async function ensureSigner() {
  if (SIGNER && (SIGNER.address || SIGNER.acc?.address) === S.me) return SIGNER;
  if (localStorage.getItem('halley-wallet') === 'guest') { const g = await guestKey(); if (g.address === S.me) return SIGNER = { kind: 'guest', key: g.key, address: g.address }; }
  const w = wallets.find(x => x.accounts?.some(a => a.address === S.me)) ?? wallets.find(x => x.name === localStorage.getItem('halley-wallet'));
  if (w) {
    const acc = w.accounts?.find(a => a.address === S.me) ?? (await w.features['standard:connect'].connect()).accounts.find(a => a.address === S.me);
    if (acc && w.features['solana:signTransaction']) return SIGNER = { kind: 'std', w, acc };
  }
  throw Object.assign(new Error('no_signer'), { code: 'no_signer' });
}
async function signAndSend(prep) {
  const sg = await ensureSigner();
  let body;
  if (sg.kind === 'guest') body = { ref: prep.ref, tx: prep.tx, signature: btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('Ed25519', sg.key, unb64(prep.message))))) };
  else {
    const chain = sg.acc.chains?.find(c => c === 'solana:devnet') ?? 'solana:devnet';
    const [r] = await sg.w.features['solana:signTransaction'].signTransaction({ account: sg.acc, transaction: unb64(prep.tx), chain });
    body = { ref: prep.ref, signed: btoa(String.fromCharCode(...r.signedTransaction)) };
  }
  return api('/api/submit', { method: 'POST', body: JSON.stringify(body) });
}

/* balances */
let BAL = null;
async function refreshBal() {
  if (!S.me) return;
  try { BAL = await api('/api/wallet'); $('#acctBal').textContent = `${BAL.usdc.toLocaleString('en', { maximumFractionDigits: 2 })} mUSDC · ${BAL.sol.toFixed(3)} SOL`; } catch { $('#acctBal').textContent = '—'; }
}
$('#getFunds').onclick = async ev => { ev.stopPropagation(); try { await api('/api/faucet', { method: 'POST', body: '{}' }); toast('Test funds on the way'); setTimeout(refreshBal, 4000); } catch (e) { toast(mErr(e)); } };

/* open a market at the fair price */
$('#open').addEventListener('click', async () => {
  if (!S.me) return openModal();
  if (!S.odds) return;
  const b = $('#open'), was = b.textContent; b.disabled = true; b.textContent = 'Opening on Solana…';
  try {
    const m = await api('/api/markets', { method: 'POST', body: JSON.stringify({ mint: S.token.mint, strike: S.strike, days: S.days, dir: S.dir }) });
    toast('Market is live'); loadLive(); openMarketView(m.pda, m);
  } catch (e) { toast(mErr(e)); } finally { b.disabled = false; b.textContent = was; }
});
$('#blink').addEventListener('click', () => { navigator.clipboard?.writeText(location.href); toast('Link to this price copied'); });

/* live markets table */
let LIVE = [], liveTab = 'live';
const setLiveTab = seg($('#liveTab'), b => { liveTab = b.dataset.d; loadLive(); });
const left = iso => { const ms = Date.parse(iso) - Date.now(); if (ms <= 0) return 'closing'; const d = Math.floor(ms / 864e5), h = Math.floor(ms % 864e5 / 36e5), mi = Math.floor(ms % 36e5 / 6e4); return d ? `${d}${UN.d} ${h}${UN.h}` : h ? `${h}${UN.h} ${mi}${UN.m}` : `${mi}${UN.m}`; };
async function loadLive() {
  try {
    const qs = liveTab === 'settled' ? 'status=settled' : liveTab === 'mine' ? 'status=all&mine=1' : 'status=live';
    if (liveTab === 'mine' && !S.me) { $('#liveRows').innerHTML = '<tr><td colspan="5" class="t3">Connect a wallet to see the markets you opened or traded.</td></tr>'; return; }
    LIVE = await api('/api/markets?' + qs);
    $('#liveRows').innerHTML = LIVE.length ? LIVE.map(m => {
      const crowd = m.outcome ? `<span class="st-${m.outcome}">${m.outcome.toUpperCase()}</span>` : m.crowd != null ? pct(m.crowd) : '—';
      const delta = m.crowd != null && !m.outcome ? m.crowd - m.fair : null;
      return `<tr data-pda="${m.pda}"><td><div class="tk">${av(m.symbol, m.mint)}<span>${m.program ? '<span class="tag tag-prog" title="Listed and resolved by Halley\'s Solana program from Pyth">program</span>' : m.kind === 'touch' ? '<span class="tag pol">policy</span> ' : ''}${esc(m.question)}</span></div></td>
        <td class="r num">${pct(m.fair)}</td><td class="r num">${crowd}${delta != null && Math.abs(delta) >= .005 ? ` <small class="${delta > 0 ? 'up' : 'dn'}">${delta > 0 ? '+' : '−'}${Math.abs(delta * 100).toFixed(1)}</small>` : ''}</td>
        <td class="r num hide-m">${m.poolLiquidity != null ? Math.round(m.poolLiquidity).toLocaleString('en') : Math.round(m.liquidity)}</td><td class="r num">${m.outcome ? 'settled' : left(m.endAt)}</td></tr>`;
    }).join('') : `<tr><td colspan="5" class="t3">${liveTab === 'settled' ? 'Nothing settled yet. The first markets close on their dates.' : 'No policies yet. Check a trade above and insure it.'}</td></tr>`;
    document.querySelectorAll('#liveRows tr[data-pda]').forEach(r => r.addEventListener('click', () => openMarketView(r.dataset.pda)));
  } catch (e) { $('#liveRows').innerHTML = `<tr><td colspan="5" class="t3">${esc(mErr(e))}</td></tr>`; }
}
setInterval(() => { if (APP && !document.hidden) loadLive(); }, 30e3);

/* market view */
let MV = null;
const mOpen = () => { $('#mscrim').classList.add('on'); $('#mscrim').setAttribute('aria-hidden', 'false'); };
const mClose = () => { $('#mscrim').classList.remove('on'); $('#mscrim').setAttribute('aria-hidden', 'true'); MV = null; if (location.pathname.startsWith('/m/')) history.replaceState(null, '', '/' + location.search); };
$('#mkx').onclick = mClose; $('#mscrim').addEventListener('click', ev => { if (ev.target.id === 'mscrim') mClose(); });
addEventListener('keydown', ev => { if (ev.key === 'Escape' && MV) mClose(); });
const blinkUrl = pda => `https://dial.to/?action=${encodeURIComponent('solana-action:' + location.origin + '/api/actions/m/' + pda)}&cluster=devnet`;
window.openMarketView = (...x) => openMarketView(...x);
async function openMarketView(pda, pre) {
  MV = pre ?? null; mOpen(); history.replaceState(null, '', '/m/' + pda);
  if (pre) renderMV();
  try { MV = await api('/api/market?pda=' + pda); renderMV(); } catch (e) { $('#mq').textContent = mErr(e); }
}
function renderMV() {
  const m = MV; if (!m) return;
  const closed = Boolean(m.outcome || m.resolvedOnChain);
  $('#mq').textContent = m.question;
  const touched = !closed && Boolean(m.touchedAt);
  $('#mkState').textContent = m.outcome ? 'settled ' + m.outcome.toUpperCase() : closed ? 'settling' : touched ? 'touched' : 'live';
  $('#mkState').className = 'tag' + (m.outcome ? ' st-' + m.outcome : '');
  $('#mkClose').textContent = m.outcome ? 'closed ' + new Date(m.endAt).toUTCString().slice(5, 22) + ' UTC' : 'closes in ' + left(m.endAt);
  $('#mkCrowd').textContent = m.outcome ? m.outcome.toUpperCase() : m.crowd != null ? pct(m.crowd) : '—';
  $('#mkCrowd').previousElementSibling.textContent = m.outcome ? 'Result' : 'Crowd YES';
  $('#mkPool').previousElementSibling.textContent = m.outcome ? 'Pool left' : 'Pool';
  $('#mkFair').textContent = pctS(m.fair);
  $('#mkPool').textContent = (m.poolLiquidity != null ? Math.round(m.poolLiquidity) : Math.round(m.liquidity)).toLocaleString('en');
  const pos = BAL?.positions?.find(p => p.pda === m.pda);
  const facts = [
    m.kind === 'funding' ? ['Funding when opened', `${(m.spot * 100).toFixed(4)}% an hour against ${m.position?.side ?? ''}s`] : ['Spot when opened', fmtPx(m.spot)],
    m.kind === 'funding' ? ['Pays if funding over the term', `costs ${m.position?.side ?? ''}s over ${(Math.abs(m.strike) * 100).toFixed(3)}%`] : m.kind === 'touch' ? ['Pays if price touches', `${fmtPx(m.strike)} (${m.dir})`] : ['Level', `${m.dir} ${fmtPx(m.strike)}`],
    m.position?.side ? ['Insured position', `${m.position.side} ${m.position.leverage}× from ${fmtPx(m.position.entry)}`] : null,
    ['Priced by', m.source === 'engine' ? 'Halley engine' : m.program ? 'open model, listed by Halley\'s program' : 'open model on CoinGecko history'],
    m.coverage80 != null ? ['80% range held on history', pct(m.coverage80)] : null,
    m.kind === 'funding' ? (m.outcome ? ['Funding over the term', `${(m.settlePrice * 100).toFixed(3)}% · ${m.settleProof?.points ?? ''} hourly records`] : ['Settles on', 'Hyperliquid hourly funding record over the term']) : null,
    m.kind === 'funding' ? null : m.program ? ['Settles on', 'Pyth price, checked on chain by Halley\'s program (no key decides)'] : m.outcome ? [m.kind === 'touch' ? (m.dir === 'below' ? 'Lowest CoinGecko price' : 'Highest CoinGecko price') : 'CoinGecko price at close', fmtPx(m.settlePrice) + (m.settleProof?.at ? ` · ${m.settleProof.from ?? ''} ${new Date(m.settleProof.at).toUTCString().slice(17, 22)} UTC` : '')] : ['Settles on', m.kind === 'touch' ? 'CoinGecko low/high over the period' : 'CoinGecko price at close'],
    m.touchedAt ? ['Level touched', `${fmtPx(m.touchPrice)} · ${new Date(m.touchedAt).toUTCString().slice(5, 22)} UTC`] : null,
    ['Trades through Halley', String(m.trades ?? 0)],
    m.exit?.length > 1 ? ['Sell 10 YES now → near the close', `${m.exit[0].usdc.toFixed(2)} → ${m.exit[m.exit.length - 1].usdc.toFixed(2)} mUSDC`] : null,
    pos ? ['Your position', `${pos.yes ? pos.yes.toFixed(2) + ' YES' : ''}${pos.yes && pos.no ? ' · ' : ''}${pos.no ? pos.no.toFixed(2) + ' NO' : ''}`] : null,
  ].filter(Boolean);
  const sc = (a, kind = 'account') => `https://solscan.io/${kind}/${a}?cluster=devnet`;
  const prog = m.program ? `<div class="mk-prog"><span class="tag tag-prog">on-chain program</span>
      <a href="${sc(m.program.id)}" target="_blank" rel="noopener">Program</a> · <a href="${sc(m.program.touchAccount)}" target="_blank" rel="noopener">Touch record</a>${m.program.touchTx ? ` · <a href="${sc(m.program.touchTx, 'tx')}" target="_blank" rel="noopener">Touch transaction</a>` : ''}
      <div class="t3">${m.onchain?.touched ? `Touch on record at ${esc(fmtPx(m.onchain.touchPrice))}${m.onchain.touchPublishTs ? ' · Pyth time ' + new Date(m.onchain.touchPublishTs * 1000).toUTCString().slice(17, 22) + ' UTC' : ''}. YES can be paid now from the program's reserve (${Math.floor(m.onchain.reserve ?? 0)} mUSDC).` : 'Anyone can record a touch with a Pyth price; the program checks it and resolves the market itself.'}</div></div>` : '';
  $('#mkFacts').innerHTML = prog + facts.map(([k, v]) => `<div><span>${esc(k)}</span><span class="num">${esc(v)}</span></div>`).join('')
    + (m.exit?.length > 1 ? `<div class="mk-exit t3"><p>Exit clock: the pool thins as the close nears, so the same YES sells for less even at the same price. mUSDC for 10 YES:</p><div class="mk-exit-r">${m.exit.map((e, i) => `<div><div>${i === m.exit.length - 1 ? 'last 10 min' : e.inMin ? 'in ' + Math.round(e.inMin / 60) + ' h' : 'now'}</div><div class="num">${e.usdc.toFixed(2)}</div></div>`).join('')}</div></div>` : '');
  const win = m.outcome && pos && (m.outcome === 'yes' ? pos.yes : pos.no) > 0;
  const payable = m.program && m.onchain?.touched && m.onchain.outcome === 'open' && pos?.yes > 0;
  $('#mkTrade').innerHTML = payable
    ? `<button class="btn btn-acc btn-lg" id="payNow" style="width:100%">Get paid now: ${Math.min(pos.yes, m.onchain.reserve ?? 0).toFixed(2)} mUSDC</button>
       <div class="t3 mk-q" id="mkQuote">The touch is on record on chain. Halley's program buys your YES at 1 mUSDC each now; no wait for the close.</div>`
    : touched
    ? `<div class="t3 mk-q">The level was touched at ${esc(fmtPx(m.touchPrice))}. ${m.program ? 'YES holders can be paid now by the program.' : 'YES pays at the close;'} Cover is no longer sold on this market.</div>`
    : closed
    ? (win ? `<button class="btn btn-acc btn-lg" id="claim" style="width:100%">Claim ${(m.outcome === 'yes' ? pos.yes : pos.no).toFixed(2)} mUSDC</button>` : `<div class="t3 mk-q">${m.outcome ? 'This market is settled.' : 'Closed. Settling on the CoinGecko price.'}</div>`)
    : `<label class="amt"><span>Amount</span><input id="mkAmt" type="number" min="1" max="500" step="1" value="10" inputmode="decimal"><span class="t3">mUSDC</span></label>
       <div class="mk-btns"><button class="btn btn-yes btn-lg" id="buyYes">Buy YES</button><button class="btn btn-no btn-lg" id="buyNo">Buy NO</button></div>
       <div class="t3 mk-q" id="mkQuote">${S.me ? 'Test funds only. 2% fee goes to the pool and the market creator.' : 'Connect a wallet (a guest wallet takes one tap) to trade.'}</div>`;
  $('#buyYes') && ($('#buyYes').onclick = () => trade('buyYes'));
  $('#buyNo') && ($('#buyNo').onclick = () => trade('buyNo'));
  $('#claim') && ($('#claim').onclick = () => trade('claim'));
  $('#payNow') && ($('#payNow').onclick = () => trade('payNow'));
  // keep me covered: on a policy the wallet holds YES in, renew it at each close from a budget approved once
  const policy = m.kind === 'touch' && [4, 24, 72, 168].includes(Math.round((m.days || 0) * 24));
  if (policy && !touched && !closed && pos?.yes > 0 && S.me) {
    const k = m.keep;
    $('#mkTrade').insertAdjacentHTML('beforeend', k?.active
      ? `<div class="mk-keep"><b>Keep me covered: on.</b> ${k.renewals ? `Renewed ${k.renewals}×. ` : ''}${k.times_left} renewal${k.times_left > 1 ? 's' : ''} of ${(+k.amount).toFixed(2)} mUSDC left, each at the position's liquidation price then. <button class="lnk" id="kpStop" type="button">Stop</button></div>`
      : `<div class="mk-keep"><b>Keep me covered</b> <span class="t3">renews this cover at each close, at the liquidation price then. One signature approves the budget; Halley can spend nothing else, and it stops when the position closes.</span>
         <div class="mk-keep-r"><label class="amt"><span>Each term</span><input id="kpAmt" type="number" min="0.1" max="100" step="0.5" value="5" inputmode="decimal"><span class="t3">mUSDC</span></label>
         <label class="amt"><span>Times</span><input id="kpTimes" type="number" min="1" max="12" step="1" value="4" inputmode="numeric"></label>
         <button class="btn" id="keepCovered" type="button">Keep me covered</button></div></div>`);
    $('#keepCovered') && ($('#keepCovered').onclick = () => trade('keepCovered'));
    $('#kpStop') && ($('#kpStop').onclick = async () => { await api('/api/cover/keep/stop', { method: 'POST', body: JSON.stringify({ id: k.id }) }); toast('Keep me covered stopped. Revoke the approve in your wallet to be sure.'); MV = await api('/api/market?pda=' + MV.pda); renderMV(); });
  }
  $('#mkScan').href = `https://solscan.io/account/${m.pda}?cluster=devnet`;
  $('#mkBlink').onclick = () => { navigator.clipboard?.writeText(blinkUrl(m.pda)); toast('Blink copied: trade it from X, Telegram or Discord'); };
  $('#mkErr').classList.add('hidden');
}
async function trade(action) {
  if (!S.me) { mClose(); return openModal(); }
  const keep = action === 'keepCovered', amount = Number((keep ? $('#kpAmt') : $('#mkAmt'))?.value || 0), btn = $('#' + action);
  const was = btn.textContent; btn.disabled = true; btn.textContent = 'Signing…';
  try {
    const prep = await api('/api/trade', { method: 'POST', body: JSON.stringify({ pda: MV.pda, action, amount, times: keep ? Number($('#kpTimes')?.value || 4) : undefined, wallet: keep ? (POS.res?.address || undefined) : undefined }) });
    if (prep.summary?.out && action !== 'payNow') $('#mkQuote').textContent = `≈ ${prep.summary.out.toFixed(2)} ${action === 'buyYes' ? 'YES' : 'NO'} for ${amount} mUSDC (fee ${prep.summary.fee.toFixed(2)})`;
    btn.textContent = 'Sending…';
    const r = await signAndSend(prep);
    toast(action === 'claim' ? 'Winnings claimed' : action === 'payNow' ? 'Paid at the touch by the program' : keep ? `Keep me covered is on: up to ${prep.summary.times} renewals of ${prep.summary.amount} mUSDC` : 'Done. Position updated');
    await refreshBal(); MV = await api('/api/market?pda=' + MV.pda); renderMV(); loadLive(); loadAccount();
    const q = $('#mkQuote'); if (q) q.innerHTML = `<a href="https://solscan.io/tx/${r.signature}?cluster=devnet" target="_blank" rel="noopener">View transaction</a>`;
  } catch (e) {
    const msg = e.code === 'no_signer' ? 'Reconnect your wallet to sign.' : /reject/i.test(e.message) ? 'Rejected in the wallet.' : e.code === 'over_cover' ? overCover(e.data) : mErr(e);
    $('#mkErr').textContent = msg; $('#mkErr').classList.remove('hidden');
    if (e.code === 'no_signer') { mClose(); openModal(); }
  } finally { if (btn.isConnected) { btn.disabled = false; btn.textContent = was; } }
}

/* track record from settled markets */
async function loadRecord() {
  try {
    const r = await api('/api/record');
    if (!r.n) return;
    const bins = r.bins.filter(b => b.n);
    $('#ledger').innerHTML = `<div class="rel">${bins.map(b => `<div>priced ${Math.round(b.from * 100)}–${Math.round(b.to * 100)}%<b>${pct(b.happened, 0)} happened</b>${b.n} market${b.n > 1 ? 's' : ''}</div>`).join('')}</div>
      <table><thead><tr><th>Market</th><th class="r">We priced YES</th><th class="r">Settled at</th><th class="r">Result</th><th class="r hide-m">Proof</th></tr></thead><tbody>${r.settled.map((m, i) => `<tr data-pda="${m.pda}"${i >= 8 ? ' class="more" hidden' : ''}><td>${esc(m.question)}</td><td class="r num">${pct(m.fair)}</td><td class="r num">${fmtPx(m.settlePrice)}</td><td class="r num st-${m.outcome}">${m.outcome.toUpperCase()}</td><td class="r hide-m small">${m.settleTx ? `<a class="lnk" href="https://solscan.io/tx/${esc(m.settleTx)}?cluster=devnet" target="_blank" rel="noopener" onclick="event.stopPropagation()">${esc(m.settleProof?.from ? `${m.settleProof.from}, ${m.settleProof.points ?? 1} pt` : 'settle tx')}</a>` : '—'}</td></tr>`).join('')}</tbody></table>`;
    if (r.settled.length > 8) {
      $('#ledger').insertAdjacentHTML('beforeend', `<button class="btn btn-2 ledger-all" id="ledgerAll">Show all ${r.settled.length} settled</button>`);
      $('#ledgerAll').onclick = e => { document.querySelectorAll('#ledger tr.more').forEach(t => t.hidden = false); e.currentTarget.remove(); };
    }
    document.querySelectorAll('#ledger tr[data-pda]').forEach(t => t.addEventListener('click', () => openMarketView(t.dataset.pda)));
  } catch {}
}

/* ================= check a trade + liquidation insurance (engine) ================= */
const CK = { asset: 'c:SOL', label: 'SOL', side: 'long', lev: 10, days: 7, res: null, eng: [] };
const pctS = p => p == null ? '—' : p < .001 ? '<0.1%' : p > .999 ? '>99.9%' : pct(p);
const usdS = v => v >= 1e9 ? '$' + (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? '$' + (v / 1e6).toFixed(0) + 'M' : fmtUsd(v);
const CKERR = { unknown_asset: 'This coin is not covered yet.', bad_stop: 'Stop must be on the losing side of the price.', bad_target: 'Target must be on the winning side of the price.',
  bad_entry: 'Entry is too far from the price.', pool_too_thin: 'Pool too thin to insure safely (under $100K liquidity).', issuer_controls: 'Not insured: the issuer can still mint more or freeze accounts.', short_history: 'Not enough price history for this token.' };
const ckErr = e => CKERR[e.code] || mErr(e);
const ckSetSide = seg($('#ckSide'), b => { CK.side = b.dataset.d; runCheck(); });
const ckSetDays = seg($('#ckDays'), b => { CK.days = +b.dataset.d; runCheck(); });
// one-click link /c/sol-10x-long(-3d): the check opens filled in
(function clink() {
  const m = /^\/c\/([a-z0-9]{1,12})-(\d{1,3}(?:\.5)?)x-(long|short)(?:-(\d{1,2})d)?\/?$/i.exec(location.pathname); if (!m) return;
  CK.asset = 'c:' + m[1].toUpperCase(); CK.label = m[1].toUpperCase(); CK.lev = Math.min(50, +m[2]); CK.side = m[3].toLowerCase(); CK.days = m[4] ? +m[4] : 7;
  if (![0, 1, 3, 7, 14].includes(CK.days)) CK.days = 7;
  // entry, stop and target travel in the query, so the link opens the same check and not only its base case
  const qs = new URLSearchParams(location.search);
  for (const [k, s] of [['entry', '#ckEntry'], ['stop', '#ckStop'], ['target', '#ckTarget']]) { const v = +qs.get(k); if (v > 0) $(s).value = v; }
  $('#ckLev').value = CK.lev; $('#ckLevV').textContent = CK.lev + '×'; ckSetSide(CK.side); ckSetDays(CK.days); $('#ckQ').value = CK.label;
  history.replaceState(null, '', location.pathname + '#check');
})();
$('#ckLev').addEventListener('input', ev => { CK.lev = +ev.target.value; $('#ckLevV').textContent = CK.lev + '×'; clearTimeout(CK.t); CK.t = setTimeout(runCheck, 180); });
['#ckEntry', '#ckStop', '#ckTarget'].forEach(s => $(s).addEventListener('input', () => { clearTimeout(CK.t); CK.t = setTimeout(runCheck, 400); }));
$('#ckCover').addEventListener('input', costLine);
$('#ckForm').addEventListener('submit', ev => ev.preventDefault());
$('#ckShare')?.addEventListener('click', () => {
  if (!CK.asset.startsWith('c:')) return toast('Links work for coins in the engine list.');
  const qs = new URLSearchParams();
  for (const [k, s] of [['entry', '#ckEntry'], ['stop', '#ckStop'], ['target', '#ckTarget']]) if (+$(s).value > 0) qs.set(k, $(s).value);
  const u = `${location.origin}/c/${CK.asset.slice(2).toLowerCase()}-${CK.lev}x-${CK.side}${CK.days !== 7 ? '-' + CK.days + 'd' : ''}${qs.size ? '?' + qs : ''}`;
  navigator.clipboard?.writeText(u); toast('Copied: ' + u.replace(/^https?:\/\//, ''));
});

(function ckSearch() {
  const q = $('#ckQ'), dd = $('#ckDd'); let timer, list = [], act = -1;
  api('/api/assets').then(r => CK.eng = r.engine || []).catch(() => {});
  const close = () => { dd.classList.add('hidden'); act = -1; };
  const render = () => {
    dd.innerHTML = list.length ? list.map((t, i) => `<button type="button" class="${i === act ? 'act' : ''}" data-i="${i}">${av(t.symbol, t.mint)}<span class="nm">${esc(t.symbol)}<small>${esc(t.sub)}</small></span><span class="px num">${t.price ? fmtPx(t.price) : ''}</span></button>`).join('') : '<div class="msg">Nothing found</div>';
    dd.classList.remove('hidden');
    dd.querySelectorAll('button').forEach(b => b.addEventListener('mousedown', ev => { ev.preventDefault(); choose(list[+b.dataset.i]); }));
  };
  const choose = t => { close(); q.value = t.symbol; q.blur(); CK.asset = t.key; CK.label = t.symbol; ['#ckEntry', '#ckStop', '#ckTarget'].forEach(s => $(s).value = ''); runCheck(); };
  q.addEventListener('focus', () => q.select());
  q.addEventListener('input', () => {
    clearTimeout(timer); const v = q.value.trim(); if (v.length < 1) return close();
    const up = v.toUpperCase();
    const eng = CK.eng.filter(s => s.startsWith(up)).slice(0, 5).map(s => ({ key: 'c:' + s, symbol: s, sub: 'Halley engine · perps' }));
    list = eng; act = list.length ? 0 : -1; render();
    if (v.length < 2) return;
    timer = setTimeout(async () => {
      try { const sol = (await api('/api/search?q=' + encodeURIComponent(v))).filter(t => !eng.some(e => e.symbol === String(t.symbol).toUpperCase())).slice(0, 5)
          .map(t => ({ key: t.mint, symbol: t.symbol, sub: `Solana token · ${short(t.mint)} · pool ${fmtUsd(t.liquidityUsd)}`, price: t.price }));
        list = eng.concat(sol); act = list.length ? 0 : -1; render(); } catch {}
    }, 250);
  });
  q.addEventListener('keydown', ev => {
    if (dd.classList.contains('hidden')) return;
    if (ev.key === 'ArrowDown') { act = Math.min(list.length - 1, act + 1); render(); ev.preventDefault(); }
    if (ev.key === 'ArrowUp') { act = Math.max(0, act - 1); render(); ev.preventDefault(); }
    if (ev.key === 'Enter' && list[act]) { choose(list[act]); ev.preventDefault(); }
    if (ev.key === 'Escape') close();
  });
  q.addEventListener('blur', () => setTimeout(close, 100));
})();

let ckSeq = 0;
async function runCheck() {
  // the old answer stops being valid the moment the inputs change: nothing can be insured or opened on it meanwhile
  const my = ++ckSeq; $('#ckOut').classList.add('skel'); CK.res = null; ckLock(true);
  const p = new URLSearchParams({ asset: CK.asset, side: CK.side, leverage: CK.lev, days: CK.days });
  for (const [k, s] of [['entry', '#ckEntry'], ['stop', '#ckStop'], ['target', '#ckTarget']]) if ($(s).value) p.set(k, $(s).value);
  try {
    const r = await api('/api/check?' + p);
    if (my !== ckSeq) return; CK.res = r; $('#ckOut').classList.remove('stale'); renderCheck(); loadFc();
  } catch (e) { if (my === ckSeq) { $('#ckWho').textContent = ckErr(e) + ' The numbers below are from the last check and no longer apply.'; $('#ckOut').classList.add('stale'); } }
  finally { if (my === ckSeq) $('#ckOut').classList.remove('skel'); }
}
function ckLock(on) { for (const s of ['#ckInsure', '#ckOpenBtn']) { const b = $(s); if (b) b.disabled = on; } }
const holdText = d => d ? `${d} day${d > 1 ? 's' : ''}` : '10 minutes (demo)';
function renderCheck() {
  const r = CK.res, a = r.asset, L = r.liquidation, eng = a.engine;
  $('#ckQ').value = a.symbol; $('#ckSrc').textContent = eng ? 'engine' : 'open model';
  $('#ckWho').textContent = `${a.name} · ${fmtPx(a.price)} · ${r.side} ${r.leverage}× from ${fmtPx(r.entry)}`;
  $('#ckWhen').textContent = 'by ' + new Date(r.closesAt).toUTCString().slice(5, 22) + ' UTC';
  $('#ckTouch').textContent = pctS(L.touch);
  $('#ckLiq').textContent = fmtPx(L.price); $('#ckLiqD').textContent = `${((L.movePct ?? L.distance) * 100).toFixed(1)}% away`;
  $('#ckSafe').textContent = L.maxLeverage == null ? 'none' : `up to ${L.maxLeverage}×`;
  $('#ckBar').style.width = Math.min(100, L.touch * 100) + '%';
  const f = [
    r.stop ? ['Stop ' + fmtPx(r.stop.price) + ' gets touched', pctS(r.stop.touch)] : null,
    r.target ? ['Target ' + fmtPx(r.target.price) + ' gets touched', pctS(r.target.touch)] : null,
    r.targetFirst != null ? ['Target before stop', pctS(r.targetFirst) + (r.targetFirstDrift ? ' · with the engine\'s view' : '')] : null,
    r.direction && r.direction.view !== 'none' ? ['Engine view on direction, ' + r.direction.tf, r.direction.proven ? `${r.direction.view}, ${pct(r.direction.pSide, 0)} · proven on history` : `${r.direction.view} · not proven yet, reference only`] : null,
    r.stopBeforeLiq === false ? ['Your stop sits past liquidation', 'liquidation comes first'] : null,
    ['Held for', holdText(r.days)],
    L.calibration?.coverage80 != null ? ['Honesty of the model', `80% ranges held ${pct(L.calibration.coverage80)} of ${Math.round(L.calibration.n / 1000)}K checks`] : ['Model', eng ? 'Halley engine' : 'open model on CoinGecko onchain history'],
  ].filter(Boolean);
  $('#ckFacts').innerHTML = f.map(([k, v]) => `<div><span>${esc(k)}</span><span class="num">${esc(v)}</span></div>`).join('');
  const c = r.relativeStrength;
  $('#ckCrowdH').textContent = r.tail ? 'Long-tail check' : 'Market around it';
  const cgRows = cgFacts(r);
  $('#ckCrowd').innerHTML = (c ? [
    ['Strength vs the market', `${c.place} of ${c.coins}`],
    ['Open interest', `${usdS(c.oiUsd)} · ${c.oiChange24h >= 0 ? '+' : '−'}${Math.abs(c.oiChange24h * 100).toFixed(1)}% 24h`],
    ['Accounts long per short', c.globalAccountRatio?.toFixed(2)],
    ['Top traders long per short', c.topAccountRatio?.toFixed(2)],
    ['Taker buys per sell', c.takerRatio?.toFixed(2)],
    ['Futures premium to spot', (c.premium * 100).toFixed(3) + '%'],
  ] : []).concat(cgRows).map(([k, v]) => `<div><span>${esc(k)}</span><span class="num">${esc(v ?? '—')}</span></div>`).join('') || `<div><span>No market data right now</span><span>—</span></div>`;
  $('#ckTa').innerHTML = r.ta.length ? r.ta.map(s => `<div class="su"><b>${esc(s.figure)}</b> · pattern, not proven · ${esc(s.tf)} · ${esc(s.side)} · ${esc(s.verdict || '')}
      <span class="h">${s.history?.n ? `On our history (${s.history.n} cases): ${s.history.targetHit != null ? 'target hit ' + pct(s.history.targetHit, 0) + ', stop hit ' + pct(s.history.stopHit, 0) + ', ' : ''}${s.history.expectancyR != null ? (s.history.expectancyR >= 0 ? '+' : '') + s.history.expectancyR.toFixed(2) + 'R a trade' : ''}` : 'Not enough history to judge this figure.'}</span></div>`).join('')
    : `<div class="t3">${eng ? 'No clear setup right now.' : 'Engine coins only.'}</div>`;
  openLine();
  $('#ckInsTxt').textContent = `Pays 1 mUSDC per unit if ${a.symbol} touches ${fmtPx(L.price)} before ${new Date(r.closesAt).toUTCString().slice(5, 22)} UTC. Opens at ${pctS(L.touch)}, the engine's price, plus a small premium load.`;
  costLine();
}
/* CoinGecko around the trade: perps across venues, 2% order-book depth, and for the long tail the pool and holders */
const FLAG = { thin_pool: 'thin pool', concentrated_holders: 'top 10 wallets hold most of it', mint_authority: 'more can be minted', freeze_authority: 'accounts can be frozen', young_pool: 'pool under 30 days old' };
function cgFacts(r) {
  const o = [], M = r.market, D = r.depth, T = r.tail;
  if (M) { o.push(['Perps across venues', `${M.venues} venues · ${usdS(M.openInterestUsd)} open`]); if (M.fundingAvgPct != null) o.push(['Funding, average', `${M.fundingAvgPct.toFixed(4)}% · ${M.longsPay ? 'longs pay' : 'shorts pay'}`]); }
  if (D) { o.push(['Moves it 2% down', `${usdS(D.downUsd)} on ${D.markets} markets`]); o.push(['Average spread', D.spreadPct.toFixed(3) + '%']); }
  if (T) {
    o.push(['Pool liquidity', usdS(T.liquidityUsd)]);
    if (T.sale10kPct != null) o.push(['A $10K sale moves it', '≈ ' + (T.sale10kPct * 100).toFixed(T.sale10kPct < .01 ? 2 : 1) + '%']);
    if (T.holders) o.push(['Holders', `${T.holders.toLocaleString('en')}${T.top10Pct != null ? ` · top 10 hold ${T.top10Pct.toFixed(0)}%` : ''}`]);
    if (T.ageDays != null) o.push(['Pool age', T.ageDays < 1 ? 'under a day' : Math.round(T.ageDays) + ' days']);
    if (T.buys24h != null) o.push(['Trades in 24h', `${T.buys24h.toLocaleString('en')} buys · ${(T.sells24h ?? 0).toLocaleString('en')} sells`]);
    o.push(['Watch out', T.flags.length ? T.flags.map(f => FLAG[f] ?? f).join(', ') : 'nothing flagged']);
  }
  return o;
}
function costLine() {
  const r = CK.res; if (!r) return;
  const p = Math.max(.01, Math.min(.99, r.liquidation.touch)), cover = Math.max(1, +$('#ckCover').value || 0);
  const cost = Math.max(1, Math.ceil(cover * p / .98 * 1.05 * 100) / 100);
  CK.cost = cost;
  // the minimum price is 1 mUSDC: a cover that pays no more than it costs is no cover, so it cannot be bought
  const net = cover - cost, pointless = net < 0.01;
  $('#ckCost').textContent = r.liquidation.touch < .01 ? 'Under 1%: insuring this costs more in fees than it is worth.'
    : pointless ? `At ${cover} mUSDC of cover the minimum price of 1 mUSDC takes the whole payout. Raise the cover to insure.`
    : `≈ ${cost.toFixed(2)} mUSDC for ${cover} mUSDC of cover · 2% fee · price moves as you buy · devnet test funds`;
  $('#ckInsure').disabled = r.liquidation.touch < .01 || pointless;
  /* both outcomes before you pay, in the same units */
  let pay = $('#ckPay');
  if (!pay) { pay = document.createElement('div'); pay.id = 'ckPay'; pay.className = 'ck-pay small'; $('#ckCost').after(pay); }
  pay.classList.toggle('hidden', r.liquidation.touch < .01 || pointless);
  pay.innerHTML = `<div><b>Touched ${esc(fmtPx(r.liquidation.price))}</b><span>cover pays ${cover} mUSDC · net ${net >= 0 ? '+' : '−'}${Math.abs(net).toFixed(2)}</span></div>`
    + `<div><b>Not touched</b><span>you lose ${cost.toFixed(2)} mUSDC, the trade runs on</span></div>`;
}
$('#ckInsure').addEventListener('click', async () => {
  const r = CK.res; if (!r) return;
  if (!S.me) return openModal();
  const b = $('#ckInsure'); b.disabled = true; b.textContent = 'Opening policy…';
  try {
    const m = await api('/api/insure', { method: 'POST', body: JSON.stringify({ asset: CK.asset, side: CK.side, leverage: CK.lev, days: CK.days, entry: $('#ckEntry').value || undefined }) });
    loadLive(); await openMarketView(m.pda, m);
    const amt = $('#mkAmt'); if (amt) { amt.value = CK.cost.toFixed(2); await trade('buyYes'); }
  } catch (e) { toast(ckErr(e)); }
  finally { b.textContent = 'Insure'; b.disabled = !CK.res; costLine(); }
});
/* funding cover: three lines priced on Hyperliquid's own funding history for this coin, side and hold */
let fcSeq = 0;
async function loadFc() {
  const box = $('#ckFc'); if (!box) return;
  const my = ++fcSeq, days = CK.days >= 7 ? 7 : CK.days >= 3 ? 3 : 1;
  if (!CK.asset.startsWith('c:')) return box.classList.add('hidden');
  try {
    const r = await api(`/api/fcover/quote?coin=${encodeURIComponent(CK.asset.slice(2))}&side=${CK.side}&days=${days}`);
    if (my !== fcSeq) return;
    const fp = x => (x * 100).toFixed(Math.abs(x) < 0.01 ? 3 : 2) + '%';
    $('#ckFcTxt').textContent = `Funding is the other way a leveraged position bleeds. Over ${days} day${days > 1 ? 's' : ''} ${r.coin} funding has typically cost ${r.side}s ${fp(r.typical)}; the worst stretch in 90 days was ${fp(r.worst)}. Each YES pays 1 mUSDC if the term goes past the line.`;
    $('#ckFcOpts').innerHTML = r.options.map(o => `<button type="button" class="btn" data-line="${o.line}">over ${fp(o.line)} <span class="t3 num">${pctS(o.p)}</span></button>`).join('');
    $('#ckFcNote').textContent = `At ${CK.lev}× a $1,000 margin is a $${(1000 * CK.lev).toLocaleString()} position: past a line of ${fp(r.options[0].line)} it pays $${(1000 * CK.lev * r.options[0].line).toFixed(2)} in funding. ${r.source}.`;
    $('#ckFcOpts').querySelectorAll('button').forEach(b => b.addEventListener('click', async () => {
      if (!S.me) return openModal();
      b.disabled = true;
      try { const m = await api('/api/fcover', { method: 'POST', body: JSON.stringify({ coin: r.coin, side: r.side, days, line: +b.dataset.line }) }); loadLive(); await openMarketView(m.pda, m); }
      catch (e) { toast(ckErr(e)); } finally { b.disabled = false; }
    }));
    box.classList.remove('hidden');
  } catch { if (my === fcSeq) box.classList.add('hidden'); }
}
if (APP) runCheck();

/* ================= court: luck or skill on Halley bets (engine /v1/court/bets) ================= */
let courtTab = 'mine';
seg($('#courtTab'), b => { courtTab = b.dataset.d; loadCourt(); });
const VERDICT = {
  SKILL_PROVEN: ['Skill', 'Your return beats the prices you paid, and the 95% interval stays above zero.'],
  WORSE_THAN_MARKET: ['Worse than the market', 'Your return is below the prices you paid, and the 95% interval stays below zero.'],
  MARKET_LUCK: ['Luck', 'You are up, but the interval still includes zero: the wins are not yet distinguishable from chance.'],
  NOT_PROVEN: ['Not proven', 'The 95% interval includes zero. Neither skill nor bad bets are shown yet.'],
  DIRECTION_GUESSED: ['One-way bets', 'Most bets were on the same direction; the result is the move, not the pricing.'],
  TOO_FEW: ['Too few bets', 'The court needs at least 10 settled events to give a verdict.'],
  ENGINE_OFF: ['Court unavailable', 'The Halley engine is not reachable right now. Try again in a minute.'],
};
async function loadCourt() {
  if (!$('#court')) return;
  if (courtTab === 'mine' && !S.me) { $('#crV').textContent = '—'; $('#crWhy').textContent = 'Connect a wallet (a guest wallet takes one tap) to see the verdict on your bets.'; $('#crFacts').innerHTML = ''; $('#crBets').innerHTML = ''; return; }
  try {
    const r = await api('/api/court' + (courtTab === 'mine' ? '?wallet=' + S.me : ''));
    if (!r.n) { $('#crV').textContent = 'No settled bets'; $('#crWhy').textContent = courtTab === 'mine' ? 'Buy YES or NO on a policy or market. Once it settles, it is judged here.' : 'Nothing settled yet.'; $('#crFacts').innerHTML = ''; $('#crBets').innerHTML = ''; return; }
    const v = r.verdict || {}, [title, why] = VERDICT[v.verdict] || [String(v.verdict || '—').replace(/_/g, ' ').toLowerCase(), ''];
    $('#crV').textContent = title; $('#crWhy').textContent = why;
    const ci = v.retCi95 ? `${(v.retCi95[0] * 100).toFixed(1)}% to ${(v.retCi95[1] * 100).toFixed(1)}%` : 'needs 10+ events';
    const facts = [['Settled bets', String(r.n)], ['Events', v.events != null ? String(v.events) : '—'], ['Staked', r.staked.toFixed(2) + ' mUSDC'], ['Paid out', r.paid.toFixed(2) + ' mUSDC'],
      ['Return per dollar vs price paid', v.retPerDollar != null ? (v.retPerDollar >= 0 ? '+' : '') + (v.retPerDollar * 100).toFixed(1) + '%' : '—'], ['95% interval', ci],
      ['Bets on a fall', v.downShare != null ? pct(v.downShare, 0) + (v.oneSided ? ' · one-sided' : '') : '—']];
    $('#crFacts').innerHTML = facts.map(([k, x]) => `<div><span>${esc(k)}</span><span class="num">${esc(x)}</span></div>`).join('');
    $('#crBets').innerHTML = `<table><thead><tr><th>Bet</th><th class="r">Side</th><th class="r">Price paid</th><th class="r">Result</th></tr></thead><tbody>${r.bets.map(b => `<tr data-pda="${b.event}"><td>${esc(b.question)}</td><td class="r num">${b.side}</td><td class="r num">${pct(b.price)}</td><td class="r num ${b.won ? 'st-yes' : 'st-no'}">${b.won ? 'won' : 'lost'}</td></tr>`).join('')}</tbody></table>`;
    document.querySelectorAll('#crBets tr[data-pda]').forEach(t => t.addEventListener('click', () => openMarketView(t.dataset.pda)));
  } catch (e) { $('#crV').textContent = '—'; $('#crWhy').textContent = mErr(e); }
}

/* ================= positions: read a wallet on Jupiter Perps / Hyperliquid, risk card and plan per position ================= */
const POS = { res: null, pick: {}, bot: null };
api('/api/bot').then(r => { POS.bot = r.telegram; if (POS.res) renderPositions(); }).catch(() => {});
const hrsText = h => h < 24 ? h + UN.h : (h / 24) + UN.d;
const sgnUsd = v => (v >= 0 ? '+' : '−') + fmtUsd(Math.abs(v));
const POSERR = { bad_address: 'That is not a Solana or 0x address.', venue_unavailable: 'The venue did not answer. Try again in a minute.', bad_hours: 'Pick a term.', bad_level: 'Liquidation is too far from the price to price as a policy.' };
async function loadPositions(addr) {
  addr = addr.trim(); if (!addr) return;
  $('#posAddr').value = addr; history.replaceState(null, '', '?w=' + encodeURIComponent(addr) + '#positions');
  $('#posOut').innerHTML = '<div class="panel pos-msg t3">Reading positions and pricing each one…</div>';
  try { POS.res = await api('/api/positions?address=' + encodeURIComponent(addr)); POS.pick = {}; renderPositions(); insFromLink(); }
  catch (e) { $('#posOut').innerHTML = `<div class="panel pos-msg">${esc(POSERR[e.code] || mErr(e))}</div>`; }
}
function renderPositions() {
  const r = POS.res, venue = r.venues.map(venueName).join(', ');
  if (!r.positions.length) { $('#posOut').innerHTML = `<div class="panel pos-msg">No open positions on ${esc(venue)} for this wallet. <span class="t3">No position yet? Check a trade below before you open it.</span></div>`; return; }
  const tgl = POS.bot ? ` · <a class="lnk" target="_blank" rel="noopener" href="https://t.me/${encodeURIComponent(POS.bot)}?start=${encodeURIComponent(r.address)}">Watch on Telegram: alerts when the risk climbs</a>` : '';
  $('#posOut').innerHTML = `<div class="t3 pos-src">${r.positions.length} open on ${esc(venue)} · read ${new Date(r.at).toUTCString().slice(17, 22)} UTC · liquidation prices are the venue's own${tgl}</div>` + r.positions.map(posCard).join('');
  document.querySelectorAll('.pc [data-h]').forEach(b => b.addEventListener('click', () => { POS.pick[b.dataset.i] = +b.dataset.h; renderPositions(); }));
  document.querySelectorAll('.pc .pc-buy').forEach(b => b.addEventListener('click', () => insurePosition(+b.dataset.i, b)));
  document.querySelectorAll('.pc [data-act]').forEach(b => b.addEventListener('click', () => pacAct(+b.dataset.i, b.dataset.act, b)));
}
const defTerm = p => (p.policies.find(x => x.fair != null && x.fair >= .01) ?? { hours: 24 }).hours;
function posCard(p, i) {
  const head = `<div class="pc-h"><b>${esc(p.coin)}</b><span class="tag ${p.side === 'long' ? 'st-yes' : 'st-no'}">${p.side} ${p.leverage ? (+p.leverage).toFixed(1) + '×' : ''}</span>
    <span class="t3">${esc(venueName(p.venue))}${p.marginType ? ' · ' + esc(p.marginType) : ''}</span><span class="sp"></span>
    <span class="t3 num">size ${fmtUsd(p.sizeUsd)} · margin ${fmtUsd(p.collateralUsd)}${Number.isFinite(p.unrealizedPnl) ? ` · <span class="${p.unrealizedPnl >= 0 ? 'st-yes' : 'st-no'}">${sgnUsd(p.unrealizedPnl)}</span>` : ''}</span></div>`;
  if (!p.covered) return `<div class="panel pc">${head}<p class="t3 pc-pad">Halley does not price ${esc(p.coin)} yet: it is outside the engine list and the top-300 coins.</p></div>`;
  const L = p.liquidation;
  if (!L) return `<div class="panel pc">${head}<p class="t3 pc-pad">No liquidation price from the venue (fully collateralised or cross margin with room).</p>${actRow(p, i)}</div>`;
  if (L.note) return `<div class="panel pc">${head}<p class="pc-pad st-no">At or past the liquidation price ${fmtPx(L.price)}.</p></div>`;
  const touch = L.touch.map((t, k) => `<div class="pc-t"><span class="k">next ${hrsText(L.horizons[k])}</span><b class="num">${t == null ? 'far' : pctS(t)}</b><i style="--w:${Math.min(100, (t ?? 0) * 100)}%"></i></div>`).join('');
  const pl = p.plan;
  const plan = pl.safe ? `<div class="pc-plan ok"><b>Within the limit.</b> The chance of liquidation in the next day is under ${pct(pl.maxRisk, 0)}. Up to ${pl.safeLeverage ?? '—'}× would still be.</div>`
    : `<div class="pc-plan"><b>Over the ${pct(pl.maxRisk, 0)} day limit.</b> To get under it: ${[
      pl.addCollateralUsd ? `add <b class="num">${fmtUsd(pl.addCollateralUsd)}</b> of margin` : null,
      pl.cutSizeToUsd != null ? `or cut size to <b class="num">${fmtUsd(pl.cutSizeToUsd)}</b> (${pl.safeLeverage ?? 1}×)` : null,
      'or insure the liquidation below'].filter(Boolean).join(', ')}.</div>`;
  const h = POS.pick[i] ?? defTerm(p), pol = p.policies.find(x => x.hours === h);
  const terms = p.policies.map(x => `<button type="button" data-i="${i}" data-h="${x.hours}" aria-pressed="${x.hours === h}">${hrsText(x.hours)}<small class="num">${x.fair == null ? 'far' : pctS(x.fair)}</small></button>`).join('');
  const ins = pol ? `<div class="pc-ins"><div><b>Insure the liquidation</b>
      <p class="t3">Pays if ${esc(p.coin)} touches ${fmtPx(pol.barrier ?? L.price)} in the next ${hrsText(h)}${pol.barrier && Math.abs(pol.barrier / L.price - 1) > .0005 ? ', where fees will have moved your liquidation by then' : ''}. Covering your full ${fmtUsd(pol.payoutUsdc)} margin costs about <b class="num">${pol.costUsdc != null ? fmtUsd(pol.costUsdc) : '—'}</b> (${pol.fair == null ? 'the level is beyond the model range' : pctS(pol.fair) + ' chance + 2% fee'}). On devnet you buy test cover in mUSDC.</p></div>
      <div class="pc-terms" role="group" aria-label="Policy term">${terms}</div>
      <label class="amt"><span>Cover</span><input id="pcCov${i}" type="number" min="1" max="${covMax(p)}" step="1" value="${covMax(p)}" inputmode="decimal"><span class="t3">mUSDC</span></label>
      <button class="btn btn-acc pc-buy" data-i="${i}" type="button" ${pol.fair == null || pol.fair < .01 ? 'disabled' : ''}>${pol.fair == null ? 'Too far to price' : pol.fair < .01 ? 'Under 1%: not worth it' : 'Insure ' + hrsText(h)}</button></div>` : '';
  return `<div class="panel pc">${head}
    <div class="pc-m"><div><span class="k">Mark</span><b class="num">${fmtPx(p.mark)}</b></div><div><span class="k">Liquidation</span><b class="num">${fmtPx(L.price)}</b><small class="t3 num">${((L.movePct ?? L.distance) * 100).toFixed(1)}% away</small></div>
      <div><span class="k">Model</span><b>${p.model === 'engine' ? 'Halley engine' : 'open model'}</b><small class="t3 num">${L.calibration?.coverage80 != null ? `80% ranges held ${pct(L.calibration.coverage80)}` : 'CoinGecko history'}</small></div></div>
    <div class="pc-ts">${touch}</div>${carryNote(p)}${plan}${actRow(p, i)}${ins}</div>`;
}
/* what fees and the wider market do to this position: venue carry, and the coin's perps across venues from CoinGecko */
function carryNote(p) {
  const D = p.liquidation?.drift, M = p.market, out = [];
  if (D && Math.abs(D.usdPerHour) > 1e-6) {
    const day = D.usdPerHour * 24, last = D.levels[D.levels.length - 1];
    out.push(day > 0 ? `<div><span class="k">Fees</span><span><b class="num">${fmtUsd(day)}</b> a day comes out of the margin (${esc(D.source)}). Liquidation moves from ${fmtPx(p.liquidation.price)} to <b class="num">${fmtPx(last)}</b> in 7 days; the odds above use the moved level.</span></div>`
      : `<div><span class="k">Funding</span><span>This side is paid <b class="num">${fmtUsd(-day)}</b> a day (${esc(D.source)}), which moves liquidation away to ${fmtPx(last)} in 7 days.</span></div>`);
  }
  if (M) out.push(`<div><span class="k">Market</span><span>${esc(p.coin)} perps on ${M.venues} venues hold <b class="num">${fmtUsd(M.openInterestUsd)}</b> open interest${M.fundingAvgPct != null ? `; funding averages <b class="num">${M.fundingAvgPct.toFixed(4)}%</b>, ${M.longsPay ? 'longs pay shorts' : 'shorts pay longs'}` : ''}. <span class="t3">Data by CoinGecko</span></span></div>`);
  return out.length ? `<div class="pc-carry">${out.join('')}</div>` : '';
}
/* cover is sized to the position: the margin by default and at most (the server holds the YES bought to it too) */
const covMax = p => Math.max(1, Math.floor(p.collateralUsd || 1));   // whole mUSDC, never over the margin the server caps at
const covBuy = (cover, price) => Math.max(.1, Math.min(500, Math.floor(cover * Math.max(.01, price) / .98 * 100) / 100));   // YES out ≤ amount·0.98/price, so this never buys past the cover
async function insurePosition(i, b) {
  const p = POS.res.positions[i], h = POS.pick[i] ?? defTerm(p), pol = p.policies.find(x => x.hours === h);
  if (!S.me) return openModal();
  const cover = Math.max(1, Math.min(covMax(p), +$('#pcCov' + i).value || 0));
  b.disabled = true; b.textContent = 'Opening policy…';
  try {
    const m = await api('/api/insure', { method: 'POST', body: JSON.stringify({ asset: p.asset, barrier: p.policies?.find(x => x.hours === h)?.barrier ?? p.liquidation.price, hours: h, mark: p.mark,
      position: { venue: p.venue, coin: p.coin, wallet: POS.res.address, side: p.side, leverage: p.leverage, entry: p.entry, sizeUsd: p.sizeUsd, collateralUsd: p.collateralUsd } }) });
    loadLive(); await openMarketView(m.pda, m);
    const amt = $('#mkAmt'); if (amt) { amt.value = covBuy(cover, MV?.crowd ?? m.crowd ?? pol.fair).toFixed(2); await trade('buyYes'); }
  } catch (e) { toast(POSERR[e.code] || ckErr(e)); }
  finally { b.disabled = false; b.textContent = 'Insure ' + hrsText(h); }
}
/* from a Telegram risk alert: ?w=…&ins=COIN&side=…&venue=… opens that position with the cover set to its margin */
let INS = params.get('ins') ? { coin: params.get('ins').toUpperCase(), side: params.get('side'), venue: params.get('venue') } : null;
function insFromLink() {
  if (!INS) return; const L = INS; INS = null;
  const i = POS.res.positions.findIndex(p => String(p.coin).toUpperCase() === L.coin && (!L.side || p.side === L.side) && (!L.venue || p.venue === L.venue));
  const b = $(`.pc .pc-buy[data-i="${i}"]`);
  if (i < 0 || !b || b.disabled) return toast(`No cover to buy on ${L.coin} right now.`);
  b.closest('.pc').scrollIntoView({ block: 'center', behavior: 'smooth' }); b.focus();
}
$('#posForm').addEventListener('submit', ev => { ev.preventDefault(); loadPositions($('#posAddr').value); });
$('#posMine').addEventListener('click', () => S.me && loadPositions(S.me));

/* ================= act: open and manage a Pacifica position (testnet). Every step is a message the user's wallet signs ================= */
const PACERR = { pacifica_unfunded: 'Fund your Pacifica testnet account first.', pacifica_low_balance: 'Not enough test USDC on Pacifica. Get more below.', not_listed: 'Pacifica does not list this coin.',
  position_open: 'You already hold this coin on Pacifica. Manage it on the Positions screen.', no_safe_leverage: 'No leverage keeps this trade under the 5% limit over this time.',
  bad_margin: 'Margin between 10 and 1,000 USDC.', too_small: 'Too small for Pacifica: the order must be worth at least $10.', no_position: 'That position is closed already.',
  already_safe: 'The position is already under the limit.', cross_margin: 'Margin can only be added to an isolated position.', pacifica_mint_cap: 'This wallet has minted all the test USDC Pacifica allows.',
  bad_signature: 'The wallet signature did not match. Try again.', no_signer: 'Reconnect your wallet to sign.', venue_rejected: 'Pacifica refused the order.',
  bad_price: 'A limit buy goes under the price, a limit sell over it, within 50%.', stop_needed: 'Set a stop to size by risk.', no_order: 'That order is gone already.',
  hedge_not_filled: 'The hedge did not fill, so the perp leg was not sent. Nothing is left open.', spot_unavailable: 'The spot book cannot fill this size now.',
  confirm_hedge: 'Confirm you hold the hedge elsewhere.', automation_off: 'The guard key is not available on this server yet.', agent_exists: 'The guard key is already on.',
  no_agent: 'No guard key on this account.', no_carry: 'That carry is closed already.', carry_funding_against: 'Funding pays the other side now: no carry to earn.',
  carry_too_risky: 'Even at 1× the perp leg is too likely to be liquidated over this term.', carry_fees_exceed: 'Fees would eat the funding over this term. Hold longer or skip.',
  carry_no_edge: 'After fees and the liquidation risk, the expected result is not positive.', bad_size: 'Size between $20 and $5,000.', bad_days: 'Pick a term.' };
const pacErr = e => e.code === 'above_safe_leverage' ? `Above the safe leverage. Up to ${e.data?.safe}× keeps it under 5%.` : e.code === 'venue_rejected' && e.data?.detail ? `Pacifica refused it: ${e.data.detail}` : PACERR[e.code] || mErr(e);
let PAC = null;
async function signText(text) {
  const sg = await ensureSigner(), bytes = new TextEncoder().encode(text);
  if (sg.kind === 'guest') return b64(new Uint8Array(await crypto.subtle.sign('Ed25519', sg.key, bytes)));
  const [r] = await sg.w.features['solana:signMessage'].signMessage({ account: sg.acc, message: bytes });
  return b64(r.signature);
}
async function pacRun(body, note, url = '/api/pacifica/prepare') {
  const prep = await api(url, { method: 'POST', body: JSON.stringify(body) });
  if (!prep.steps?.length) return { ok: true, ...prep };
  const signatures = [];
  for (let k = 0; k < prep.steps.length; k++) { note(`Sign ${k + 1} of ${prep.steps.length} in your wallet: ${prep.steps[k].label}`); signatures.push(await signText(prep.steps[k].message)); }
  note('Sending to Pacifica…');
  return api('/api/pacifica/submit', { method: 'POST', body: JSON.stringify({ ref: prep.ref, signatures }) });
}
async function pacLoad() { if (!S.me) return PAC = null; try { PAC = await api('/api/pacifica'); } catch { PAC = null; } return PAC; }
async function pacFund(note) {
  note('Halley pays the network fee. Sign once to mint 1,000 test USDC and deposit it on Pacifica.');
  await signAndSend(await api('/api/pacifica/fund', { method: 'POST', body: '{}' }));
  note('Deposited. Waiting for Pacifica to credit it…');
  for (let k = 0; k < 30; k++) { await new Promise(r => setTimeout(r, 2000)); RECENT.delete('/api/pacifica'); await pacLoad(); if (PAC?.available >= 10) return; }
}
function safeLevOf() { const r = CK.res; return r?.liquidation.maxLeverage ? Math.floor(r.liquidation.maxLeverage) : 0; }
function openLine() {
  const r = CK.res, btn = $('#ckOpenBtn'), note = $('#ckOpenNote'); if (!r) return;
  const major = r.asset.key.startsWith('c:'), safe = safeLevOf(), lev = Math.min(Math.floor(CK.lev), safe), m = Math.max(0, +$('#ckMargin').value || 0);
  $('#ckOpen').classList.toggle('hidden', !major);
  if (!S.me) { btn.textContent = 'Connect a wallet'; btn.disabled = false; note.textContent = 'A guest wallet takes one tap. Test funds only.'; return; }
  if (!PAC) { btn.textContent = 'Open'; btn.disabled = true; note.textContent = 'Reading your Pacifica account…'; return; }
  if (!PAC.registered || PAC.available < Math.max(10, m)) { btn.textContent = 'Get 1,000 test USDC on Pacifica'; btn.disabled = false;
    note.textContent = PAC.registered ? `Available on Pacifica: ${PAC.available.toFixed(2)} USDC.` : 'No Pacifica testnet account yet. One signature makes it, Halley pays the fee.'; return; }
  if (lev < 1) { btn.textContent = 'No safe leverage'; btn.disabled = true; note.textContent = 'No leverage keeps this trade under 5% for this holding time. Hold it shorter or skip it.'; return; }
  const entry = +$('#ckEntry').value || 0, limit = entry > 0 && Math.abs(entry / r.asset.price - 1) > .001, stop = +$('#ckStop').value || 0, risk = +$('#ckRisk').value || 0;
  const px = limit ? entry : r.asset.price, byRisk = risk && stop ? risk / (Math.abs(px - stop) + px * .0008) * px : Infinity, size = Math.min(m * lev, 5000, byRisk);
  btn.disabled = false; btn.textContent = `${limit ? 'Place limit' : 'Open'} ${r.side} ${lev}× · ${fmtUsd(size)}`;
  note.textContent = (Math.floor(CK.lev) > lev ? `You picked ${CK.lev}×. Halley opens at ${lev}×, the most that keeps it under 5%. ` : '') +
    (limit ? `Limit order at ${fmtPx(entry)}, good till cancelled. ` : 'Market order, 1% slippage cap. ') + 'Isolated margin' +
    (stop ? ', your stop goes on as a stop loss' : '') + ($('#ckTarget').value ? ', your target as a take-profit' : '') +
    (byRisk < m * lev ? `. Sized so a stop-out loses about ${fmtUsd(risk)}` : '') + `. Available: ${PAC.available.toFixed(2)} USDC.`;
  levelOdds();
}
$('#ckMargin').addEventListener('input', openLine);
$('#ckRisk').addEventListener('input', () => CK.res && openLine());
/* a limit entry: the chance it fills is the chance the price touches it before the term ends (stop and target odds are in the check above) */
let lvT, lvSeq = 0;
function levelOdds() {
  clearTimeout(lvT);
  lvT = setTimeout(async () => {
    const r = CK.res; if (!r || !r.asset.key.startsWith('c:')) return;
    const qs = new URLSearchParams({ symbol: r.asset.symbol, days: Math.max(1, r.days || 1) });
    const entry = +$('#ckEntry').value || 0;
    if (!(entry && Math.abs(entry / r.asset.price - 1) > .001)) { $('#ckLv').textContent = ''; return; }
    qs.set('price', entry);
    const my = ++lvSeq;
    try {
      const o = await api('/api/pacifica/levels?' + qs), t = `in ${o.days} day${o.days > 1 ? 's' : ''}`;
      if (my !== lvSeq) return;
      $('#ckLv').textContent = o.price ? `Chance the limit at ${fmtPx(o.price.level)} fills ${t}: ${pctS(o.price.chance)} (Halley engine: the price touches it before the term ends)` : '';
    } catch { if (my === lvSeq) $('#ckLv').textContent = ''; }
  }, 450);
}
$('#ckOpenBtn').addEventListener('click', async () => {
  const r = CK.res, btn = $('#ckOpenBtn'), note = t => $('#ckOpenNote').textContent = t; if (!r) return;
  if (!S.me) return openModal();
  btn.disabled = true;
  try {
    if (!PAC?.registered || PAC.available < Math.max(10, +$('#ckMargin').value || 0)) { await pacFund(note); toast('Test USDC is on your Pacifica account'); return; }
    const lev = Math.min(Math.floor(CK.lev), safeLevOf());
    const entry = +$('#ckEntry').value || 0, limit = entry > 0 && Math.abs(entry / r.asset.price - 1) > .001;
    const out = await pacRun({ action: limit ? 'limit' : 'open', price: limit ? entry : undefined, symbol: r.asset.symbol, side: r.side, leverage: lev, days: r.days, margin: +$('#ckMargin').value,
      stop: $('#ckStop').value || undefined, tp: $('#ckTarget').value || undefined, riskUsd: +$('#ckRisk').value || undefined }, note);
    if (limit) { toast(`Limit ${r.side} ${out.symbol} placed on Pacifica`); await pacLoad(); goView('trade'); return; }
    toast(`Opened ${out.symbol} ${r.side} ${lev}× on Pacifica`);
    await pacLoad(); goView('positions'); await loadPositions(S.me);
    if ($('#ckInsToo').checked) {      // insured trade: buy cover on the new position's liquidation right after it opens
      const i = POS.res?.positions.findIndex(p => p.venue === 'pacifica' && p.coin === out.symbol), b = i >= 0 && document.querySelector(`.pc-buy[data-i="${i}"]`);
      if (b && !b.disabled) { toast('Now the cover: sign it in your wallet'); await insurePosition(i, b); } else toast('The position opened; cover is not priced for it yet');
    }
  } catch (e) { toast(pacErr(e)); }
  finally { btn.disabled = false; RECENT.delete('/api/pacifica'); await pacLoad(); openLine(); }
});
/* the action row on the signed-in wallet's own Pacifica positions: cut to the safe size, add margin, or close */
function actRow(p, i) {
  if (p.venue !== 'pacifica' || !S.me || POS.res?.address !== S.me) return '';
  const pl = p.plan, b = [];
  if (pl && !pl.safe && pl.cutSizeToUsd != null) b.push(`<button class="btn" data-act="reduce" data-i="${i}" type="button">Cut to ${pl.safeLeverage}×</button>`);
  if (pl && !pl.safe && pl.addCollateralUsd && p.marginType === 'isolated') b.push(`<button class="btn" data-act="margin" data-i="${i}" type="button">Add ${fmtUsd(pl.addCollateralUsd)} margin</button>`);
  b.push(`<button class="btn" data-act="close" data-i="${i}" type="button">Close</button>`);
  return `<div class="pc-act"><span class="t3">On Pacifica testnet, signed by your wallet:</span>${b.join('')}</div>`;
}
async function pacAct(i, act, btn) {
  const p = POS.res.positions[i], was = btn.textContent; btn.disabled = true;
  try {
    await pacRun({ action: act, symbol: p.coin }, t => btn.textContent = t.startsWith('Sign') ? 'Sign in wallet…' : 'Sending…');
    toast(act === 'close' ? `Closed ${p.coin} on Pacifica` : act === 'reduce' ? `Cut ${p.coin} to the safe size` : `Added margin to ${p.coin}`);
    setTimeout(() => loadPositions(S.me), 1500);
  } catch (e) { toast(pacErr(e)); btn.disabled = false; btn.textContent = was; }
}
(async () => {
  try {
    const { wallets } = await api('/api/positions/examples');
    $('#posEx').innerHTML = wallets.length ? 'Try a live wallet, active Phoenix and top Jupiter traders right now: ' + wallets.map(w => `<button type="button" class="lnk num" data-a="${esc(w.address)}">${esc(short(w.address))} · ${esc(w.coin)}</button>`).join(' ') : '';
    $('#posEx').querySelectorAll('[data-a]').forEach(x => x.addEventListener('click', () => loadPositions(x.dataset.a)));
  } catch { $('#posEx').textContent = ''; }
  const w = params.get('w'), want = params.get('act') === 'margin' ? (params.get('s') || '').toUpperCase() : '';
  if (w) { await loadPositions(w); if (want) marginFocus(want); }
})();
/* from a Telegram alert's "Add $X margin": bring the position's margin button into view, signed by the wallet itself */
function marginFocus(coin) {
  const ps = POS.res?.positions ?? [], i = ps.findIndex(p => p.coin === coin);
  const b = i >= 0 ? document.querySelector(`[data-act="margin"][data-i="${i}"]`) : null;
  if (b) { b.scrollIntoView({ block: 'center', behavior: 'smooth' }); b.classList.add('pulse'); toast(`${b.textContent}: one signature in your wallet`); return; }
  if (i >= 0) document.querySelectorAll('.pc')[i]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  toast(!S.me ? `Sign in with this wallet to add margin to ${coin}` : ps[i]?.venue === 'hyperliquid' ? `Add margin to ${coin} from Trade → Hyperliquid` : `No margin to add on ${coin} right now`);
}

/* ================= sell cover: crowd against the engine now, on every live market ================= */
const WHY = { touched: 'already touched', far: 'too far to price', closing: 'closing', engine: 'engine off' };
async function loadSell() {
  try {
    const r = await api('/api/underwrite');
    $('#sellRows').innerHTML = r.markets.length ? r.markets.map(m => {
      const ev = m.ev, good = ev != null && ev > 0;
      const side = m.side == null ? '—' : m.side === 'no' ? 'Sell cover (NO)' : 'Buy YES';
      return `<tr data-pda="${m.pda}" data-side="${m.side ?? ''}"><td><div class="tk">${av(m.symbol, m.mint)}<span>${m.kind === 'touch' ? '<span class="tag pol">policy</span> ' : ''}${esc(m.question)}</span></div></td>
        <td class="r num">${pct(m.crowd)}</td><td class="r num">${m.fairNow != null ? pctS(m.fairNow) : `<span class="t3">${esc(WHY[m.why] || '—')}</span>`}</td>
        <td class="r">${m.fairNow != null && m.fairNow < 1 ? side : '—'}</td>
        <td class="r num ${good ? 'st-yes' : 't3'}">${ev == null || m.fairNow >= 1 ? '—' : (ev >= 0 ? '+' : '−') + Math.abs(ev * 100).toFixed(1) + '%'}</td>
        <td class="r num hide-m">${left(m.endAt)}</td></tr>`;
    }).join('') : '<tr><td colspan="6" class="t3">No live policies to underwrite right now.</td></tr>';
    document.querySelectorAll('#sellRows tr[data-pda]').forEach(t => t.addEventListener('click', () => openMarketView(t.dataset.pda)));
  } catch (e) { $('#sellRows').innerHTML = `<tr><td colspan="6" class="t3">${esc(mErr(e))}</td></tr>`; }
}
if (APP) loadSell();
setInterval(() => { if (APP && !document.hidden) loadSell(); }, 60e3);


/* The hero object: a fan of possible weeks. Each line is one simulated 7-day price path from the mark;
   a path that reaches the liquidation price stops there with a red dot. The share of red lines is the odds. */
const FAN = (() => {
  const cv = $('#hcFan'); if (!cv) return null;
  const ctx = cv.getContext('2d');
  let W = 0, H = 0, dpr = 1, cfg = { mark: 66.85, liq: 76.94, side: 'short', p: .176 }, vol = .1;
  let paths = [], hit = 0, total = 0, last = 0, col = {}, frame = 0, spanS = 0;
  const STEPS = 120, GROW = 1500, LIFE = 6500, EVERY = 95;
  const gauss = () => { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  // the spread is tuned by feedback: after each path it widens if too few paths reached the level, narrows if too many,
  // so the share of red lines settles on the engine's number. Illustration only: the number itself comes from the engine.
  function calibrate() {
    // start where a driftless walk touches the level with the engine's odds, P = 2(1 - Φ(b/vol)), so the feedback
    // below only fine-tunes it and the view does not drift wider over the first minute
    const b = Math.abs(Math.log(cfg.liq / cfg.mark)), q = Math.min(.98, Math.max(.02, 1 - (cfg.p ?? .2) / 2));
    const t = Math.sqrt(-2 * Math.log(1 - q)), z = t - (2.515517 + .802853 * t + .010328 * t * t) / (1 + 1.432788 * t + .189269 * t * t + .001308 * t * t * t);
    vol = b / Math.max(.05, z);
  }
  function make() {
    const up = cfg.side === 'short', b = Math.abs(Math.log(cfg.liq / cfg.mark)), sd = vol / Math.sqrt(STEPS);
    const xs = [0]; let x = 0, touched = false;     // x is the move toward the level, so the barrier is always at +b
    for (let i = 1; i <= STEPS; i++) {
      x += sd * gauss();
      if (x >= b) { xs.push(b); touched = true; break; }
      xs.push(x);
    }
    total++; if (touched) hit++;
    vol *= Math.exp(.06 * ((touched ? 0 : 1) * cfg.p - (touched ? 1 : 0) * (1 - cfg.p)));
    return { xs: up ? xs : xs.map(v => -v), touched, born: performance.now() };
  }
  function colours() { const s = getComputedStyle(document.documentElement); col = { acc: s.getPropertyValue('--acc').trim(), ink: s.getPropertyValue('--ink').trim(), ink3: s.getPropertyValue('--ink-3').trim(), no: s.getPropertyValue('--no').trim() }; }
  function size() { dpr = Math.min(2, devicePixelRatio || 1); W = cv.clientWidth; H = cv.clientHeight; cv.width = W * dpr; cv.height = H * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); }
  function draw(now) {
    if (!W) size();
    if (frame++ % 90 === 0) colours();
    ctx.clearRect(0, 0, W, H);
    const up = cfg.side === 'short', b = (up ? 1 : -1) * Math.abs(Math.log(cfg.liq / cfg.mark));
    // the view fits the spread of the paths, not only the distance to the level: with high leverage the level is close
    // and the paths are wide, so a view sized on the distance alone would cut most lines off at the edges
    const want = Math.max(Math.abs(b) * 1.55, vol * 2.3);
    spanS = spanS ? spanS + (want - spanS) * .04 : want;
    const span = spanS;
    const L = 8, R = W - 8, T = 22, B = H - 20;
    const Y = v => B - (v + span) / (2 * span) * (B - T);
    const X = i => L + (R - L) * i / STEPS;
    const yb = Y(b);
    ctx.setLineDash([3, 4]); ctx.strokeStyle = col.no; ctx.globalAlpha = .7; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(L, yb); ctx.lineTo(R, yb); ctx.stroke(); ctx.setLineDash([]);
    ctx.globalAlpha = 1; ctx.fillStyle = col.no; ctx.font = '500 11px "Geist Mono", ui-monospace, monospace';
    ctx.textAlign = 'right'; ctx.fillText(`liquidation ${fmtPx(cfg.liq)}`, R, up ? yb - 7 : yb + 15);
    ctx.fillStyle = col.ink3; ctx.textAlign = 'left'; ctx.fillText(`now ${fmtPx(cfg.mark)}`, L, H - 4); ctx.textAlign = 'right'; ctx.fillText('7 days', R, H - 4);
    paths = paths.filter(p => now - p.born < LIFE);
    for (const p of paths) {
      const age = now - p.born, n = Math.min(p.xs.length - 1, Math.floor(STEPS * Math.min(1, age / GROW)));
      const fade = age < LIFE - 1500 ? 1 : (LIFE - age) / 1500;
      ctx.beginPath(); ctx.moveTo(X(0), Y(0));
      for (let i = 1; i <= n; i++) ctx.lineTo(X(i), Y(p.xs[i]));
      ctx.lineWidth = p.touched ? 1.25 : 1;
      ctx.strokeStyle = p.touched ? col.no : col.ink3; ctx.globalAlpha = (p.touched ? .6 : .22) * fade; ctx.stroke();
      if (p.touched && n === p.xs.length - 1) { ctx.globalAlpha = fade; ctx.fillStyle = col.no; ctx.beginPath(); ctx.arc(X(n), Y(p.xs[n]), 2.6, 0, 7); ctx.fill(); }
      else if (n < p.xs.length - 1) { ctx.globalAlpha = .95; ctx.fillStyle = col.acc; ctx.beginPath(); ctx.arc(X(n), Y(p.xs[n]), 1.6, 0, 7); ctx.fill(); }
    }
    ctx.globalAlpha = .18; ctx.fillStyle = col.acc; ctx.beginPath(); ctx.arc(X(0), Y(0), 9, 0, 7); ctx.fill();
    ctx.globalAlpha = 1; ctx.beginPath(); ctx.arc(X(0), Y(0), 4, 0, 7); ctx.fill();
  }
  function counter() { const el = $('#hcSim'); if (el && total) el.innerHTML = `<b class="num">${hit}</b> of <b class="num">${total}</b> simulated weeks hit liquidation. Each line is one possible week.`; }
  function still() { const t = performance.now() - GROW; for (let i = 0; i < 90; i++) paths.push({ ...make(), born: t }); counter(); draw(performance.now()); }
  function loop(now) {
    if (now - last > EVERY) { paths.push(make()); last = now; if (total % 3 === 0) counter(); }
    draw(now); requestAnimationFrame(loop);
  }
  addEventListener('resize', () => { W = 0; });
  colours(); calibrate();
  if (reduce) still(); else requestAnimationFrame(loop);
  return { set(c) { cfg = c; calibrate(); spanS = 0; hit = 0; total = 0; paths = []; if (reduce) still(); } };
})();
/* ================= hero: a real position from this week's top Jupiter traders, priced live ================= */
$('#heroForm').addEventListener('submit', ev => { ev.preventDefault(); const v = $('#heroAddr').value.trim(); if (!v) return $('#heroAddr').focus(); goView('positions', '?w=' + encodeURIComponent(v)); });
(async () => {
  const col = p => p == null ? 'var(--ink-3)' : p < .05 ? 'var(--yes)' : p < .15 ? 'var(--mid)' : 'var(--no)';
  try {
    const { wallets } = await api('/api/positions/examples');
    let r = null, p = null;
    for (const w of wallets) {
      const x = await api('/api/positions?address=' + encodeURIComponent(w.address)).catch(() => null);
      p = x?.positions.find(q => q.covered && q.liquidation && !q.liquidation.note && q.liquidation.touch[2] != null);
      if (p) { r = x; break; }
    }
    if (!p) return;
    const L = p.liquidation, t7 = L.touch[2], pol = p.policies?.find(q => q.hours === 168);
    $('#hcWho').textContent = `${short(r.address)} on ${venueName(p.venue)}`;
    $('#hcCoin').textContent = p.coin; $('#hcSide').textContent = `${p.side} ${(+p.leverage).toFixed(1)}×`;
    $('#hcSize').textContent = fmtUsd(p.sizeUsd) + ' position';
    $('#hcFoot').innerHTML = `<span>4h <b style="color:${col(L.touch[0])}">${pctS(L.touch[0])}</b></span><span>24h <b style="color:${col(L.touch[1])}">${pctS(L.touch[1])}</b></span><span class="sp"></span>`
      + (pol?.costUsdc != null ? `<span class="cv">cover for 7 days <b>${fmtUsd(pol.costUsdc)}</b></span>` : '');
    FAN?.set({ mark: +p.mark, liq: +L.price, side: p.side, p: t7 });
    const el = $('#hcP'), t0 = performance.now(); el.style.color = col(t7);
    const step = t => { const k = Math.min(1, (t - t0) / 1400), e = 1 - Math.pow(1 - k, 3); el.textContent = pct(t7 * e); if (k < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  } catch {}
})();

/* ================= track record: the live test and the test on history, scored the same way ================= */
let QA = null, qaTab = 'fwd', qaModel = 'engine';
const setQaTab = seg($('#qaTab'), b => { qaTab = b.dataset.d; renderQA(); });
async function loadQA() {
  try { QA = await api('/api/quality'); renderQA(); }
  catch { $('#qa').innerHTML = '<div class="qa-wait t3">The checks are not available right now.</div>'; }
}
const p1 = v => v == null ? '—' : v < .001 ? '<0.1%' : (v * 100).toFixed(v < .1 ? 1 : 0) + '%';
const dt = iso => new Date(iso).toLocaleString(LOC, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC';
const VERD = { in_line: ['in line', 'v-ok'], overstates: ['we say too much', 'v-hi'], understates: ['we say too little', 'v-lo'], few: ['few checks yet', 'v-few'] };
function qaChart(bins) {
  const W = 320, H = 260, L = 34, B = 26, T = 8, R = 8, mx = Math.min(1, Math.max(.2, ...bins.filter(b => b.n).map(b => Math.max(b.said, b.hi))) * 1.08);
  const X = v => L + (W - L - R) * Math.sqrt(v / mx), Y = v => H - B - (H - B - T) * Math.sqrt(v / mx);   // square-root axes: small odds get room
  const ticks = [0, .02, .05, .1, .2, .35, .5, .75, 1].filter(t => t <= mx);
  const maxN = Math.max(...bins.map(b => b.n), 1);
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="What we said against what happened">`;
  for (const t of ticks) s += `<line class="ax" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}" stroke-opacity=".5"/><text x="${L - 6}" y="${Y(t) + 4}" text-anchor="end">${Math.round(t * 100)}</text><text x="${X(t)}" y="${H - 8}" text-anchor="middle">${Math.round(t * 100)}</text>`;
  s += `<line class="dg" x1="${X(0)}" y1="${Y(0)}" x2="${X(mx)}" y2="${Y(mx)}"/>`;
  for (const b of bins.filter(b => b.n)) {
    const c = b.verdict === 'in_line' ? 'var(--yes)' : b.verdict === 'few' ? 'var(--ink-3)' : b.verdict === 'overstates' ? 'var(--no)' : 'var(--mid)';
    s += `<line class="wh" x1="${X(b.said)}" x2="${X(b.said)}" y1="${Y(b.lo)}" y2="${Y(b.hi)}" stroke="${c}" stroke-opacity=".55"/>`;
    s += `<circle cx="${X(b.said)}" cy="${Y(b.happened)}" r="${3 + 6 * Math.sqrt(b.n / maxN)}" fill="${c}"><title>${b.n} checks: said ${p1(b.said)}, happened ${p1(b.happened)}</title></circle>`;
  }
  return s + `<text x="${W - R}" y="${T + 10}" text-anchor="end">dashed: perfect</text></svg>`;
}
// the correction learned from earlier checks, scored only on later checks it never saw
function qaRecal(model) {
  const r = QA.recal?.[model];
  if (!r) return '';
  const b4 = x => x.toFixed(4), gain = 1 - r.brierCal / r.brierRaw;
  const ci = r.diffLo != null ? `<small>95% range of the change: ${r.diffLo > 0 ? '+' : ''}${b4(r.diffLo)} to ${r.diffHi > 0 ? '+' : ''}${b4(r.diffHi)}</small>` : '';
  return `<div class="qa-t qa-recal"><h4>Correction learned from the record</h4>
    <p class="t3">Fit on the ${esc(r.fitOn)} (${r.trainN.toLocaleString('en')} checks), scored on the ${esc(r.testOn)} (${r.testN.toLocaleString('en')} checks). Lower Brier is better.</p>
    <div class="qa-m">
      <div><span>Raw odds</span><b>${b4(r.brierRaw)}</b><small>said ${p1(r.saidRaw)}, happened ${p1(r.happened)}</small></div>
      <div><span>Corrected odds</span><b class="${gain > 0 ? '' : 'v-hi'}">${b4(r.brierCal)}</b><small>said ${p1(r.saidCal)}, ${gain > 0 ? 'better' : 'worse'} by ${Math.abs(Math.round(gain * 100))}%</small>${ci}</div>
      <div><span>No model</span><b>${b4(r.brierRef)}</b><small>share touched at that term and distance</small></div>
      <div><span>Used for prices</span><b>${r.on ? 'Yes' : 'No'}</b><small>${r.on ? 'cover and leverage limits use the corrected odds' : 'it did not beat the raw odds on unseen checks'}</small></div>
    </div></div>`;
}
function renderQA() {
  if (!QA) return;
  const box = $('#qa'), back = qaTab === 'back';
  const g = back ? QA.back.open : qaModel === 'pos' ? QA.fwd.pos : QA.fwd[qaModel] ?? QA.fwd.engine ?? QA.fwd.open;
  const m = QA.method, pr = QA.back.progress;
  const models = back ? '' : `<div class="seg" id="qaModel" role="group" aria-label="Model"><span class="pill"></span><button data-d="engine" aria-pressed="${qaModel === 'engine'}">Halley engine</button><button data-d="open" aria-pressed="${qaModel === 'open'}">Open model</button><button data-d="pos" aria-pressed="${qaModel === 'pos'}">Real positions</button></div>`;
  const pl = QA.fwd.posLogged;
  const intro = !back && qaModel === 'pos'
    ? `Every 6 hours Halley reads the open Jupiter Perps positions of this week's top traders and the engine prices the chance each one's liquidation price is touched within 24 hours. The odds go on Solana before the day plays out. Real traders, real leverage, not levels we picked. ${pl?.n ? `${pl.n.toLocaleString('en')} positions logged so far${pl.next ? `, next results ${dt(pl.next)}` : ''}.` : 'The first round is running.'}`
    : back
    ? `The open model, the one that prices any CoinGecko token, replayed over the last ${Math.round(QA.method ? 87 : 87)} days on ${m.back.length} coins. At each date it only had prices up to that date. ${pr.running ? (pr.total ? `Running now: ${pr.done.toLocaleString('en')} of ${pr.total.toLocaleString('en')} checks.` : 'Loading prices for the run.') : ''}`
    : `From ${QA.fwd.since ? dt(QA.fwd.since) : 'today'}, every ${m.every} both models price the same levels on ${m.fwdOpen.length} coins. Each check is scored when its term ends. ${QA.fwd.logged.toLocaleString('en')} logged so far${QA.fwd.nextDue ? `, next results ${dt(QA.fwd.nextDue)}` : ''}.`;
  if (!g?.all) {
    box.innerHTML = `<div class="qa-top"><p>${intro}</p>${models}</div><div class="qa-wait t3">${back ? 'The replay is running; the first scores appear within minutes.' : 'No check has reached the end of its term yet. 24-hour checks score a day after they are logged, 7-day checks a week after.'}</div>`;
    if (!back) seg($('#qaModel'), b => { qaModel = b.dataset.d; renderQA(); });
    return;
  }
  const a = g.all, sk = a.skill;
  const binsRows = a.bins.filter(b => b.n).map(b => { const [t, c] = VERD[b.verdict]; return `<tr><td class="num">${Math.round(b.from * 100)}–${Math.round(b.to * 100)}%</td><td class="r num">${b.n}</td><td class="r num">${p1(b.said)}</td><td class="r num">${p1(b.happened)}</td><td class="r ${c}">${t}</td></tr>`; }).join('');
  const sliceRows = g.slices.filter(s => s.n).map(s => `<tr><td>${s.key}</td><td class="r num">${s.n}</td><td class="r num">${p1(s.said)}</td><td class="r num">${p1(s.happened)}</td><td class="r num">${s.skill == null ? '—' : (s.skill > 0 ? '+' : '') + Math.round(s.skill * 100) + '%'}</td></tr>`).join('');
  const assetRows = g.assets.slice(0, 14).map(s => `<tr><td>${esc(s.asset)}</td><td class="r num">${s.n}</td><td class="r num">${p1(s.said)}</td><td class="r num">${p1(s.happened)}</td><td class="r num ${s.skill != null && s.skill < 0 ? 'v-hi' : ''}">${s.skill == null ? '—' : (s.skill > 0 ? '+' : '') + Math.round(s.skill * 100) + '%'}</td></tr>`).join('');
  const lvl = x => `${esc(x.asset)} ${x.level > x.spot ? 'up' : 'down'} ${Math.abs((x.level / x.spot - 1) * 100).toFixed(0)}% in ${x.hours === 24 ? '24h' : '7d'} · ${new Date(x.at).toLocaleDateString(LOC, { day: 'numeric', month: 'short' })}`;
  box.innerHTML = `<div class="qa-top"><p>${intro}</p>${models}</div>
    <div class="qa-m">
      <div><span>Checks scored</span><b>${a.n.toLocaleString('en')}</b><small>${g.assets.length} coins</small></div>
      <div><span>We said, on average</span><b>${p1(a.said)}</b><small>chance of a touch</small></div>
      <div><span>Touched in fact</span><b>${p1(a.happened)}</b><small>of the levels</small></div>
      <div><span>Better than no model</span><b class="${sk != null && sk < 0 ? 'v-hi' : ''}">${sk == null ? '—' : (sk > 0 ? '+' : '') + Math.round(sk * 100) + '%'}</b><small>Brier ${a.brier.toFixed(4)} vs ${a.refBrier.toFixed(4)}</small></div>
    </div>
    ${!back && QA.separation ? qaSep(QA.separation) : ''}
    <div class="qa-g">
      <div class="qa-c">${qaChart(a.bins)}</div>
      <div class="qa-t">
        <h4>By what we said</h4>
        <table><thead><tr><th>We said</th><th class="r">Checks</th><th class="r">Average</th><th class="r">Happened</th><th class="r">Verdict</th></tr></thead><tbody>${binsRows}</tbody></table>
      </div>
    </div>
    <details class="qa-more"><summary>Details: by term, by coin, surprises, the correction, how it is scored</summary>
    <div class="qa-x">
      <div class="qa-t"><h4>By term and side</h4><table><thead><tr><th>Slice</th><th class="r">Checks</th><th class="r">Said</th><th class="r">Happened</th><th class="r">vs no model</th></tr></thead><tbody>${sliceRows}</tbody></table></div>
      <div class="qa-t"><h4>By coin</h4><table><thead><tr><th>Coin</th><th class="r">Checks</th><th class="r">Said</th><th class="r">Happened</th><th class="r">vs no model</th></tr></thead><tbody>${assetRows}</tbody></table></div>
    </div>
    <div class="qa-x">
      <div><h4>Touched although we said under 3%</h4><ul>${g.surprises.length ? g.surprises.map(x => `<li><span>${lvl(x)}</span><b>${p1(x.p)}</b></li>`).join('') : '<li><span>None so far.</span></li>'}</ul></div>
      <div><h4>Held although we said over 60%</h4><ul>${g.noShows.length ? g.noShows.map(x => `<li><span>${lvl(x)}</span><b>${p1(x.p)}</b></li>`).join('') : '<li><span>None so far.</span></li>'}</ul></div>
    </div>
    ${qaRecal(back ? 'open' : qaModel)}
    <p class="qa-note">How it is scored. Levels at ${m.levels[24].map(v => v * 100 + '%').join(', ')} up and down for 24 hours and ${m.levels[168].map(v => v * 100 + '%').join(', ')} for 7 days. A level counts as touched if any hourly high or low from CoinGecko reaches it, the same rule policies settle on. "Better than no model" compares the Brier score with a reference that, in hindsight, always says the share of levels that got touched at that distance and term, up or down alike. Beating it is a high bar; above zero means the odds carry real information about each case. The bars around each dot are the 90% range the result could land in by chance; a verdict is given only with 15 or more checks.${back ? ' The engine itself cannot be replayed: for the coins it models it always prices from its latest data, so it is tested only live.' : ''}</p></details>
    ${!back && QA.commits?.c ? `<p class="qa-note">Pre-registered on Solana: ${QA.commits.n.toLocaleString('en')} live checks in ${QA.commits.c} memo transactions, each sent before any of its checks could be scored. <a class="lnk" target="_blank" rel="noopener" href="https://solscan.io/tx/${esc(QA.commits.tx)}?cluster=devnet">Latest memo</a> · <a class="lnk" target="_blank" rel="noopener" href="/api/commits/${QA.commits.last}">its checks, to hash yourself</a></p>` : ''}
`;
  if (!back) seg($('#qaModel'), b => { qaModel = b.dataset.d; renderQA(); });
}
function qaSep(s) {
  const g = s.groups;
  return `<div class="qa-sep"><h4>Real positions: does a high number mean liquidation?</h4>
    <p class="t3">${s.n} liquidation levels of real Jupiter and Phoenix traders, priced by Halley a day ahead, then checked on the price path.</p>
    <div class="qa-sep-g">${g.map(x => `<div><span>We said ${Math.round(x.from * 100)}–${Math.round(x.to * 100)}%</span><b>${x.happened == null ? '—' : pct(x.happened, 0)}</b><small>reached liquidation · ${x.n} positions</small></div>`).join('')}
      <div><span>Ranking (AUC)</span><b>${s.auc == null ? '—' : s.auc.toFixed(2)}</b><small>0.5 = a coin flip, 1 = perfect</small></div></div>
    <p class="qa-note">One position can appear in several 6-hour rounds, so the cases are not fully independent. Raw odds, before any correction. Every case is in <a class="lnk" href="/api/checks.csv?run=pos">checks.csv</a>.</p></div>`;
}
if (!APP) { loadQA(); setInterval(() => { if (!document.hidden) loadQA(); }, 5 * 60e3); }

/* ================= account: what a connected wallet sees ================= */
let ACC = null, ACOV = null, PROF = null, AFEED = [], ALAST = 0;
const THRESH = [2, 5, 10, 15, 20, 30, 50];
const hzLbl = h => h === 4 ? '4h' : h === 24 ? '24h' : '7d';
async function loadAccount() {
  const on = Boolean(S.me);
  $('#navAcc').classList.toggle('hidden', !on || APP); $('#account').classList.toggle('gated', !on && ACC_VIEWS.includes(curView()));
  if (!on) { ACC = ACOV = PROF = null; AFEED = []; ALAST = 0; return; }
  $('#acAddr').textContent = S.me;
  try {
    [ACC, ACOV, PROF] = await Promise.all([api('/api/account'), api('/api/account/cover'), api('/api/account/profile').catch(() => null)]);
    const f = await api('/api/account/alerts'); AFEED = f.alerts; ALAST = AFEED[0]?.id ?? 0;
    renderAccount();
  } catch (e) { $('#acCover').innerHTML = `<div class="ac-empty">${esc(mErr(e))}</div>`; }
}
function renderAccount() {
  if (!ACC) return;
  const b = ACOV?.balance;
  $('#acBal').textContent = b ? `${b.usdc.toLocaleString('en', { maximumFractionDigits: 2 })} mUSDC · ${b.sol.toFixed(3)} SOL` : '—';
  // cover
  const t = ACOV?.totals, rows = ACOV?.rows ?? [];
  $('#acTot').textContent = rows.length ? `${t.live} live · ${t.settled} settled${t.claimable > .0001 ? ` · ${t.claimable.toFixed(2)} to claim` : ''}` : '';
  const sideName = r => r.kind === 'touch' ? (r.side === 'no' ? 'Sold cover' : r.side === 'both' ? 'Both sides' : 'Bought cover') : (r.side === 'no' ? 'NO' : r.side === 'both' ? 'Both' : 'YES');
  const stat = r => r.status === 'claim' ? `<span class="st-claim">Claim ${r.payout.toFixed(2)}</span>` : r.status === 'claimed' ? '<span class="st-claimed">Paid out</span>'
    : r.status === 'lost' ? `<span class="st-lost">${r.kind === 'touch' && r.side === 'yes' ? 'Not touched' : 'Lost'}</span>` : r.status === 'settling' ? 'Settling' : left(r.endAt);
  $('#acCover').innerHTML = rows.length ? `<table><thead><tr><th>Policy or market</th><th class="r">Paid</th><th class="r">Worth now</th><th class="r">Result</th><th class="r">Status</th></tr></thead><tbody>${rows.map(r => `
    <tr data-pda="${r.pda}"><td class="q">${esc(r.question)}<small>${sideName(r)} · ${r.units.toFixed(2)} units${r.crowd != null ? ` · crowd ${p1(r.crowd)}, Halley ${p1(r.fair)}` : ''}</small></td>
      <td class="r num">${r.spent.toFixed(2)}</td><td class="r num">${r.value.toFixed(2)}</td>
      <td class="r num ${r.pnl > .005 ? 'pnl-p' : r.pnl < -.005 ? 'pnl-n' : ''}">${r.pnl > 0 ? '+' : ''}${r.pnl.toFixed(2)}</td><td class="r">${stat(r)}</td></tr>`).join('')}</tbody></table>`
    : `<div class="ac-empty">No cover yet. Insure a position from <a href="#positions">Positions</a> or a trade from <a href="#check">Check a trade</a>, or join a live policy below: buy YES to be paid if the level is touched, buy NO to earn the premium if it holds.</div><div class="ac-open" id="acOpen"></div>`;
  if (!rows.length) acOpenPolicies();
  document.querySelectorAll('#acCover tr[data-pda]').forEach(tr => tr.addEventListener('click', () => openMarketView(tr.dataset.pda)));
  // watched wallets
  $('#acWn').textContent = `${ACC.watches.length} of ${ACC.plan?.wallets ?? 5}`;
  $('#acWatch').innerHTML = ACC.watches.map(w => `<div class="w"><span class="a">${esc(short(w.address))}</span><span class="i">${w.positions ? `${w.positions} open${w.worst ? ` · highest ${hzLbl(ACC.settings.horizon)} ${p1(w.worst.t)}, ${esc(w.worst.name)}` : ''}` : 'no open positions'}</span>
    <button data-open="${esc(w.address)}">Open</button><button data-rm="${esc(w.address)}">Remove</button></div>`).join('')
    || `<div class="w"><span class="i" style="white-space:normal">Add a wallet and Halley checks its positions for you${S.me ? `. <button class="lnk" data-add="${S.me}">Watch this wallet</button>` : ''}</span></div>`;
  $$('#acWatch [data-open]').forEach(x => x.onclick = () => { loadPositions(x.dataset.open); goView('positions'); });
  $$('#acWatch [data-rm]').forEach(x => x.onclick = async () => { ACC = await api('/api/account/unwatch', { method: 'POST', body: JSON.stringify({ address: x.dataset.rm }) }); renderAccount(); });
  $$('#acWatch [data-add]').forEach(x => x.onclick = () => watchAddr(x.dataset.add));
  // settings
  const s = ACC.settings;
  $('#stOn').checked = s.alerts;
  const tgRow = ACC.telegram.linked ? `<span class="t2">Linked</span> <button class="lnk" id="tgUn">Unlink</button>` : ACC.telegram.bot ? `<button class="btn btn-2" id="tgLink">Connect Telegram</button>` : '<span class="t3">Off</span>';
  $('#acSet').innerHTML = `
    <div class="row"><span>Horizon<small>the chance you are alerted on</small></span><div class="chips">${[4, 24, 168].map(h => `<button class="chip ${s.horizon === h ? 'on' : ''}" data-hz="${h}">${hzLbl(h)}</button>`).join('')}</div></div>
    <div class="row"><span>Thresholds<small>alert when the chance crosses</small></span><div class="chips">${THRESH.map(x => `<button class="chip ${s.thresholds.includes(x) ? 'on' : ''}" data-th="${x}">${x}%</button>`).join('')}</div></div>
    <div class="row"><span>Check every</span><div class="chips">${(ACC.plan?.every ?? [5, 10, 30, 60]).map(x => `<button class="chip ${s.everyMin === x ? 'on' : ''}" data-ev="${x}">${x}m</button>`).join('')}</div></div>
    <div class="row"><span>Risk back down</span><input type="checkbox" class="sw" data-k="riskDown" ${s.riskDown ? 'checked' : ''}></div>
    <div class="row"><span>Opened and closed positions</span><input type="checkbox" class="sw" data-k="openClose" ${s.openClose ? 'checked' : ''}></div>
    <div class="row"><span>Quiet hours<small>your local time</small></span><span><select id="qFrom">${Array.from({ length: 24 }, (_, h) => `<option ${s.quiet.from === h ? 'selected' : ''}>${h}</option>`).join('')}</select> to <select id="qTo">${Array.from({ length: 24 }, (_, h) => `<option ${s.quiet.to === h ? 'selected' : ''}>${h}</option>`).join('')}</select> <input type="checkbox" class="sw" id="qOn" ${s.quiet.on ? 'checked' : ''}></span></div>
    <div class="row"><span>Telegram<small>alerts in the chat with @${esc(ACC.telegram.bot || 'HalleyLive_bot')}</small></span><span>${tgRow}</span></div>
    <div class="row"><span>Browser<small>while this tab is open</small></span><input type="checkbox" class="sw" id="brOn" ${s.browser && 'Notification' in window && Notification.permission === 'granted' ? 'checked' : ''}></div>
    <div class="row"><span>Settlements of your cover are always sent.</span><button class="lnk" id="acTest">Send a test alert</button></div>`;
  const save = async patch => { ACC = await api('/api/account/settings', { method: 'POST', body: JSON.stringify({ settings: { ...ACC.settings, ...patch } }) }); renderAccount(); };
  $$('#acSet [data-hz]').forEach(x => x.onclick = () => save({ horizon: +x.dataset.hz }));
  $$('#acSet [data-ev]').forEach(x => x.onclick = () => save({ everyMin: +x.dataset.ev }));
  $$('#acSet [data-th]').forEach(x => x.onclick = () => { const v = +x.dataset.th, cur = ACC.settings.thresholds; const next = cur.includes(v) ? cur.filter(y => y !== v) : [...cur, v].sort((a, b) => a - b); if (next.length) save({ thresholds: next.slice(0, 5) }); });
  $$('#acSet [data-k]').forEach(x => x.onchange = () => save({ [x.dataset.k]: x.checked }));
  const quiet = () => save({ quiet: { on: $('#qOn').checked, from: +$('#qFrom').value, to: +$('#qTo').value }, tz: new Date().getTimezoneOffset() });
  $('#qOn').onchange = quiet; $('#qFrom').onchange = quiet; $('#qTo').onchange = quiet;
  $('#brOn').onchange = async ev => {
    if (ev.target.checked && 'Notification' in window && Notification.permission !== 'granted') { const p = await Notification.requestPermission(); if (p !== 'granted') { ev.target.checked = false; toast('Notifications are blocked in this browser'); return; } }
    save({ browser: ev.target.checked });
  };
  $('#acTest').onclick = async () => { await api('/api/account/test', { method: 'POST', body: '{}' }); pollAlerts(); toast('Test alert sent'); };
  if ($('#tgLink')) $('#tgLink').onclick = async () => { const r = await api('/api/account/tg-link', { method: 'POST', body: '{}' }); window.open(r.url, '_blank', 'noopener'); toast('Press Start in Telegram, then come back'); waitTgLink(); };
  if ($('#tgUn')) $('#tgUn').onclick = async () => { ACC = await api('/api/account/tg-unlink', { method: 'POST', body: '{}' }); renderAccount(); };
  renderFeed();
  renderSetup(rows);
  renderProfile();
}
/* empty cover: the live policies anyone can join right now */
async function acOpenPolicies() {
  const el = $('#acOpen'); if (!el) return;
  const live = (liveTab === 'live' && LIVE.length ? LIVE : await api('/api/markets?status=live').catch(() => [])).filter(m => !m.outcome).slice(0, 4);
  if (!live.length) { el.remove(); return; }
  el.innerHTML = `<div class="ac-oh t3 small"><span>Live now</span><span>Halley</span><span>Crowd</span><span>Closes</span></div>` + live.map(m => `
    <button class="ac-o" data-pda="${m.pda}"><span class="q">${av(m.symbol, m.mint)}${esc(m.question)}</span>
      <span class="num">${pct(m.fair)}</span><span class="num">${m.crowd != null ? pct(m.crowd) : '—'}</span><span class="num t3">${left(m.endAt)}</span></button>`).join('');
  $$('#acOpen [data-pda]').forEach(b => b.onclick = () => openMarketView(b.dataset.pda));
}
/* set-up: what is left to get the full use of the account; hides itself when everything is done */
function renderSetup(rows) {
  const el = $('#acSetup'); if (!el || !ACC) return;
  const usdc = ACOV?.balance?.usdc ?? 0;
  const steps = [
    { done: usdc > 0, t: 'Test funds', d: 'mUSDC to buy or sell cover', a: 'Get test mUSDC', go: () => $('#acFunds').click() },
    { done: ACC.watches.length > 0, t: 'Watch a wallet', d: 'Halley checks its positions for you', a: 'Add one', go: () => { goView('wallets'); setTimeout(() => $('#acAddIn').focus(), 50); } },
    { done: !!ACC.settings.alerts, t: 'Alerts on', d: 'when the chance of liquidation crosses your levels', a: 'Turn on', go: () => { goView('wallets'); $('#stOn').click(); } },
    { done: !!ACC.telegram?.linked, t: 'Telegram', d: 'alerts in the chat, the app on your phone', a: 'Connect', go: () => { goView('wallets'); $('#tgLink')?.click(); } },
    { done: rows.length > 0, t: 'First cover', d: 'insure a position or join a live policy', a: 'See policies', go: () => goView('cover') },
    { done: !!PAC?.registered, t: 'Pacifica account', d: 'test USDC to open positions and carries from Halley', a: 'Make it', go: () => goView('trade') },
    { done: !!PAC?.agent || !PAC?.automation, t: 'Guard key', d: 'Halley adds margin, cuts or closes before liquidation; it cannot withdraw', a: 'Turn on', go: () => goView('trade') },
  ];
  const n = steps.filter(x => x.done).length;
  el.classList.toggle('hidden', n === steps.length);
  el.innerHTML = `<div class="ac-h"><h3>Get set up</h3><span class="t3 small num">${n} of ${steps.length}</span></div>
    <div class="ac-bar"><i style="width:${n / steps.length * 100}%"></i></div>
    <ol class="ac-steps">${steps.map((x, i) => `<li class="${x.done ? 'done' : ''}"><span class="ck">${x.done ? '<svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7"/></svg>' : i + 1}</span><span class="tx"><b>${x.t}</b><small>${x.d}</small></span>${x.done ? '' : `<button class="btn btn-2" data-i="${i}">${x.a}</button>`}</li>`).join('')}</ol>`;
  $$('#acSetup [data-i]').forEach(b => b.onclick = () => steps[+b.dataset.i].go());
}
function renderFeed(fresh = new Set()) {
  $('#acFeed').innerHTML = AFEED.length ? AFEED.slice(0, 20).map(a => { const [title, ...rest] = a.text.split('\n').map(tLine); return `<div class="f ${fresh.has(a.id) ? 'new' : ''}"><b>${esc(title)}</b>${esc(rest.join('\n'))}<time>${dt(a.at)}</time></div>`; }).join('')
    : '<div class="none">Alerts land here: risk on your watched wallets, settlements of your cover.</div>';
  if (AFEED[0]) api('/api/account/read', { method: 'POST', body: JSON.stringify({ upto: AFEED[0].id }) }).catch(() => {});
}
async function pollAlerts() {
  if (!S.me || !ACC) return;
  try {
    const r = await api('/api/account/alerts?since=' + ALAST); if (!r.alerts.length) return;
    AFEED = [...r.alerts, ...AFEED].slice(0, 40); ALAST = AFEED[0].id;
    renderFeed(new Set(r.alerts.map(a => a.id)));
    const top = r.alerts[0].text.split('\n');
    toast(top[0]);
    if (ACC.settings.browser && 'Notification' in window && Notification.permission === 'granted' && document.hidden) new Notification('Halley', { body: r.alerts[0].text.split('\n').map(tLine).join('\n').slice(0, 180), icon: '/tg/icon-192.png' });
    if (r.alerts.some(a => a.kind === 'settled')) { ACOV = await api('/api/account/cover'); renderAccount(); }
  } catch {}
}
setInterval(pollAlerts, 60e3);
async function watchAddr(a) {
  try { ACC = await api('/api/account/watch', { method: 'POST', body: JSON.stringify({ address: a }) }); renderAccount(); toast('Watching ' + short(a)); }
  catch (e) { toast(e.code === 'watch_limit' ? 'Up to 5 wallets' : mErr(e)); }
}
$('#acAdd').addEventListener('submit', ev => { ev.preventDefault(); const v = $('#acAddIn').value.trim(); if (v) { watchAddr(v); $('#acAddIn').value = ''; } });
$('#stOn').addEventListener('change', ev => ACC && api('/api/account/settings', { method: 'POST', body: JSON.stringify({ settings: { ...ACC.settings, alerts: ev.target.checked } }) }).then(r => { ACC = r; renderAccount(); }));
$('#acFunds').onclick = async () => { try { await api('/api/faucet', { method: 'POST', body: '{}' }); toast('Test funds on the way'); setTimeout(async () => { ACOV = await api('/api/account/cover'); renderAccount(); refreshBal(); }, 5000); } catch (e) { toast(mErr(e)); } };
$('#toAcc').onclick = () => goView('home');
$('#acGateGo').onclick = () => openModal();

/* phones: tables become stacked rows, each cell keeps its column name */
(() => {
  const label = () => document.querySelectorAll('main table').forEach(t => {
    t.classList.add('stack');
    const names = [...t.querySelectorAll('thead th')].map(h => h.textContent.trim());
    t.querySelectorAll('tbody tr').forEach(r => [...r.children].forEach((c, i) => { if (names[i] && c.dataset.label !== names[i]) c.dataset.label = names[i]; }));
  });
  let q = 0; new MutationObserver(() => { if (!q) q = requestAnimationFrame(() => { q = 0; label(); }); }).observe(document.querySelector('main'), { childList: true, subtree: true });
  label();
})();

/* after Connect Telegram: check every few seconds and when the tab comes back, then say so */
let tgWait = 0;
function waitTgLink() {
  const until = Date.now() + 180e3; clearInterval(tgWait);
  const tick = async () => {
    await loadAccount().catch(() => {});
    if (ACC?.telegram?.linked) { clearInterval(tgWait); toast('Telegram linked. Alerts will arrive in the chat.'); }
    else if (Date.now() > until) clearInterval(tgWait);
  };
  tgWait = setInterval(tick, 4e3);
  addEventListener('focus', tick, { once: true });
}
if (new URLSearchParams(location.search).has('linked')) {
  history.replaceState(null, '', location.pathname + location.hash);
  setTimeout(() => loadAccount().then(() => { if (ACC?.telegram?.linked) toast('Telegram linked. Alerts will arrive in the chat.'); goView('wallets'); }).catch(() => {}), 600);
}

/* the phone in the Telegram section runs the real mini app; it follows the site theme */
(() => {
  const f = $('#tgxApp'); if (!f) return;
  const scr = $('#tgxScreen'); new ResizeObserver(() => scr.style.setProperty('--k', scr.clientWidth / 375)).observe(scr);
  const theme = () => document.documentElement.dataset.theme || 'dark';
  const load = () => { if (!f.src) f.src = `${f.dataset.src}&scheme=${theme()}`; };
  new IntersectionObserver((es, o) => { if (es.some(e => e.isIntersecting)) { load(); o.disconnect(); } }, { rootMargin: '400px' }).observe(f);
  new MutationObserver(() => f.contentWindow?.postMessage({ halley: 'scheme', scheme: theme() }, location.origin)).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();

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

/* hero and strip figures come from the live API, never from the page */
(async () => {
  try { const q = await api('/api/quality'); const x = q.back?.open?.all; if (x?.n) { $('#heroCov').textContent = `${Math.round(x.said * 100)}% → ${Math.round(x.happened * 100)}%`; $('#heroCovL').textContent = `said vs happened, ${x.n.toLocaleString('en')} checks on history`; } } catch {}
  try { const h = await api('/api/health'); if (h.coins) $('#nCoins').textContent = h.coins; } catch {}
})();

/* ---------------- profile: who you are on Halley, how your cover went, your own perps, your plan ---------------- */

const mu = v => (v ?? 0).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sgn = v => `${v > .005 ? '+' : v < -.005 ? '−' : ''}${mu(Math.abs(v))}`;
const hue = a => [...a].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
function renderProfile() {
  const P = PROF, el = $('#acProf'); if (!el) return;
  if (!P) { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  const since = new Date(P.since).toLocaleDateString(LOC, { day: 'numeric', month: 'short', year: 'numeric' });
  const pro = P.plan.id === 'pro';
  const cell = (k, v, s, cls = '') => `<div><div class="k">${k}</div><div class="v num ${cls}">${v}</div><small>${s}</small></div>`;
  const I = P.insured, U = P.underwrote, A = P.activity;
  el.innerHTML = `<div class="ac-id"><span class="ac-ava" style="--h:${hue(P.address)}">${esc(P.address.slice(0, 2))}</span>
      <div><b class="num">${esc(short(P.address))}</b><small>Since ${since}<span class="ac-badge ${pro ? 'pro' : ''}">${esc(P.plan.name)}</span>${P.telegram ? '<span class="ac-badge">Telegram</span>' : ''}</small></div></div>
    <div class="ac-kpis">
      ${cell('Net result', sgn(P.total.result), `mUSDC${P.total.claimable > .005 ? ` · ${mu(P.total.claimable)} to claim` : ''}`, P.total.result > .005 ? 'pnl-p' : P.total.result < -.005 ? 'pnl-n' : '')}
      ${cell('Insured', I.n, I.n ? `paid ${mu(I.paid)} · back ${mu(I.back)}` : 'no cover bought yet')}
      ${cell('Underwrote', U.n, U.n ? `result ${sgn(U.result)} · ${U.won} of ${U.settled} kept` : 'no cover sold yet')}
      ${cell('Traded', mu(A.volume), `${A.trades} trade${A.trades === 1 ? '' : 's'} · ${mu(A.feesPaid)} fees`)}
    </div>`;
  // the signed-in wallet's own perps, if it has any
  const pp = $('#acPerps'), ps = P.perps?.positions ?? [];
  pp.classList.toggle('hidden', !ps.length);
  if (ps.length) pp.innerHTML = `<div class="ac-h"><h3>Your perps</h3><span class="t3 small">this wallet on ${esc([...new Set(ps.map(p => venueName(p.venue)))].join(', '))}</span></div>
    <table class="stack"><thead><tr><th>Position</th><th class="r">Size</th><th class="r">Liquidation</th><th class="r">4h</th><th class="r">24h</th><th class="r">7d</th></tr></thead><tbody>${ps.map(p => {
      const L = p.liquidation;
      return `<tr><td>${av(p.coin)}<b>${esc(p.coin)}</b> <span class="t3">${esc(p.side)}${p.leverage ? ` ${Number(p.leverage).toFixed(1)}×` : ''}</span></td>
        <td class="r num">${p.sizeUsd ? '$' + Math.round(p.sizeUsd).toLocaleString('en') : '—'}</td>
        <td class="r num">${L ? (L.note ? 'at or past' : '$' + Number(L.price.toPrecision(5)) + ` <span class="t3">${((L.movePct ?? L.distance) * 100).toFixed(1)}%</span>`) : '—'}</td>
        ${[0, 1, 2].map(k => `<td class="r num">${L?.touch ? p1(L.touch[k]) : '—'}</td>`).join('')}</tr>`; }).join('')}</tbody></table>`;
  acTrade();
  // plan
  const pl = $('#acPlan'), until = P.plan.until ? new Date(P.plan.until).toLocaleDateString(LOC, { day: 'numeric', month: 'short' }) : '';
  const feat = [[`${pro ? 25 : 5} watched wallets`, `${P.plan.watching} in use`], [`Checks every ${pro ? 'minute' : '5 minutes'}`, pro ? 'fastest' : 'Pro: every minute'], ['Alerts on the site and in Telegram', '']];
  pl.innerHTML = `<div class="ac-h"><h3>Plan</h3><span class="ac-badge ${pro ? 'pro' : ''}">${pro ? `Pro until ${until}` : 'Free'}</span></div>
    <ul class="pl-f">${feat.map(([a, b]) => `<li><svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7"/></svg><span>${a}</span><small>${b}</small></li>`).join('')}</ul>
    <div class="pl-cta"><button class="btn ${pro ? 'btn-2' : 'btn-acc'}" id="plGo">${pro ? `Extend 30 days · ${P.plan.price} mUSDC` : `Go Pro · ${P.plan.price} mUSDC a month`}</button>
    <small class="t3">Paid from this wallet to the Halley treasury, one signature.</small></div>`;
  const pays = P.payments ?? [];
  $('#acPays').innerHTML = `<div class="ac-h"><h3>Payments</h3><span class="t3 small">from this wallet to the treasury</span></div>${pays.length
    ? `<table><thead><tr><th>Date</th><th>For</th><th class="r">Amount</th><th class="r">Transaction</th></tr></thead><tbody>${pays.map(x => `<tr><td class="num">${new Date(x.at).toLocaleDateString(LOC, { day: 'numeric', month: 'short', year: 'numeric' })}</td><td>${({ 'mcp-basic': 'Agents Basic, 30 days', 'mcp-builder': 'Agents Builder, 30 days', 'mcp-topup': 'Agents, 10,000 calls' })[x.kind] ?? 'Pro, 30 days'}${x.until ? ` · to ${new Date(x.until).toLocaleDateString(LOC, { day: 'numeric', month: 'short' })}` : ''}</td><td class="r num">${mu(x.amount)} mUSDC</td><td class="r"><a class="lnk" href="https://solscan.io/tx/${esc(x.tx)}?cluster=devnet" target="_blank" rel="noopener">${esc(short(x.tx))}</a></td></tr>`).join('')}</tbody></table>`
    : '<div class="ac-empty">No payments yet. Free needs none; Pro is paid here, one signature, in mUSDC.</div>'}
    <div class="pl-cmp"><div><b>Free</b><span>5 watched wallets</span><span>checks every 5 minutes</span><span>alerts on the site and in Telegram</span></div><div class="pro"><b>Pro · ${P.plan.price} mUSDC / 30 days</b><span>25 watched wallets</span><span>checks every minute</span><span>everything in Free</span></div></div>`;
  $('#plGo').onclick = async ev => {
    const b = ev.currentTarget, was = b.textContent; b.disabled = true; b.textContent = 'Waiting for your signature…';
    try {
      const prep = await api('/api/account/pro', { method: 'POST', body: '{}' });
      b.textContent = 'Paying on Solana…';
      const r = await signAndSend(prep);
      toast(`Pro is on until ${new Date(r.until).toLocaleDateString(LOC, { day: 'numeric', month: 'short' })}`);
      await loadAccount(); refreshBal();
    } catch (e) { toast(mErr(e)); b.disabled = false; b.textContent = was; }
  };
  acMcp();
}

/* keys for agents and code: plan, keys, use. The key is shown once, Halley keeps only its hash. */
async function acMcp(fresh) {
  const box = $('#acMcp'); if (!box) return;
  let M; try { M = fresh?.plans ? fresh : await api('/api/account/mcp'); } catch { box.innerHTML = ''; return; }
  const d = s => s ? new Date(s).toLocaleDateString(LOC, { day: 'numeric', month: 'short' }) : '';
  const on = M.plan === 'basic' || M.plan === 'builder', L = M.limits, n = x => Number(x).toLocaleString('en');
  const cfg = k => `{
  "mcpServers": {
    "halley": {
      "type": "http",
      "url": "${M.endpoint}",
      "headers": { "Authorization": "Bearer ${k}" }
    }
  }
}`;
  box.innerHTML = `<div class="ac-h"><h3>Keys for agents</h3><span class="ac-badge ${on ? 'pro' : ''}">${on ? `${esc(M.name)} until ${d(M.until)}` : 'No plan'}</span></div>
    ${fresh?.key ? `<div class="mk-new"><b>Your new key. Copy it now: Halley keeps only its hash.</b><code class="num">${esc(fresh.key)}</code>
      <button class="btn btn-2" data-copy="${esc(fresh.key)}">Copy key</button><pre class="num">${esc(cfg(fresh.key))}</pre><button class="btn btn-2" data-copy="${esc(cfg(fresh.key))}">Copy MCP config</button></div>` : ''}
    ${on ? `<ul class="pl-f"><li><svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7"/></svg><span>${n(L.day + (M.extra || 0))} calls a day, ${L.min} a minute</span><small>${M.extra ? `incl. ${n(M.extra)} bought` : ''}</small></li>
      <li><svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7"/></svg><span>${L.keys} key${L.keys > 1 ? 's' : ''}, ${L.hooks} webhook${L.hooks > 1 ? 's' : ''}</span><small>${M.hooks} in use</small></li></ul>
      <table class="mk-keys"><tbody>${M.keys.map(k => `<tr><td><b>${esc(k.name || 'key')}</b> <span class="t3 num">${esc(k.prefix)}…</span></td><td class="r num">${n(k.today)} today</td><td class="r"><button class="lnk" data-rev="${k.id}">Revoke</button></td></tr>`).join('') || '<tr><td class="t3">No key yet.</td></tr>'}</tbody></table>
      <div class="pl-cta">${M.keys.length < L.keys ? '<button class="btn btn-acc" id="mkNew">Create a key</button>' : ''}
      <button class="btn btn-2" data-pay="${M.plan}">Extend 30 days · ${M.plans[M.plan].price} mUSDC</button>
      ${M.plan === 'basic' ? `<button class="btn btn-2" data-pay="builder">Switch to Builder · ${M.plans.builder.price} mUSDC</button>` : ''}
      <button class="btn btn-2" data-pay="topup">+${n(M.topup.calls)} calls · ${M.topup.price} mUSDC</button>
      <small class="t3">Endpoint <span class="num">${esc(M.endpoint)}</span>. How to connect: <a class="lnk" href="/mcp/">halley.live/mcp</a></small></div>`
    : `<div class="pl-cmp"><div><b>Basic · ${M.plans.basic.price} mUSDC / 30 days</b><span>${n(M.plans.basic.day)} calls a day, ${M.plans.basic.min} a minute</span><span>all 6 tools, hosted endpoint</span><span>1 key, 1 webhook</span><span class="t3">included with Pro</span></div>
      <div class="pro"><b>Builder · ${M.plans.builder.price} mUSDC / 30 days</b><span>${n(M.plans.builder.day)} calls a day, ${M.plans.builder.min} a minute</span><span>plus wallet watch with webhooks</span><span>5 keys, 10 webhooks</span></div></div>
      <div class="pl-cta"><button class="btn btn-acc" data-pay="basic">Get Basic · ${M.plans.basic.price} mUSDC</button><button class="btn btn-2" data-pay="builder">Get Builder · ${M.plans.builder.price} mUSDC</button>
      <small class="t3">Your wallet is already verified by signing in. Pay once, then create a key. <a class="lnk" href="/mcp/">What you get</a></small></div>`}`;
  box.querySelectorAll('[data-copy]').forEach(b => b.onclick = () => navigator.clipboard.writeText(b.dataset.copy).then(() => toast('Copied')));
  box.querySelectorAll('[data-rev]').forEach(b => b.onclick = async () => { if (!confirm('Revoke this key? Agents using it stop working.')) return; try { acMcp(await api('/api/account/mcp/revoke', { method: 'POST', body: JSON.stringify({ id: +b.dataset.rev }) })); } catch (e) { toast(mErr(e)); } });
  const nk = $('#mkNew'); if (nk) nk.onclick = async () => { nk.disabled = true; try { acMcp(await api('/api/account/mcp/key', { method: 'POST', body: JSON.stringify({ name: 'agent' }) })); } catch (e) { toast(mErr(e)); nk.disabled = false; } };
  box.querySelectorAll('[data-pay]').forEach(b => b.onclick = async () => {
    const was = b.textContent; b.disabled = true; b.textContent = 'Waiting for your signature…';
    try {
      const prep = await api('/api/account/mcp/pay', { method: 'POST', body: JSON.stringify({ plan: b.dataset.pay }) });
      b.textContent = 'Paying on Solana…';
      const r = await signAndSend(prep);
      toast(r.topup ? `+${n(r.topup)} calls added` : `${b.dataset.pay === 'builder' ? 'Builder' : 'Basic'} is on until ${d(r.until)}`);
      await loadAccount(); refreshBal();
    } catch (e) { toast(mErr(e)); b.disabled = false; b.textContent = was; }
  });
}

/* proof: live figures, each linked to the data or transaction behind it */
(() => {
  const sec = $('#proof'); if (!sec) return;
  const set = (id, v, l) => { const c = $('#' + id); if (!c) return; if (v != null) c.querySelector('.pf-v').textContent = v; if (l != null) c.querySelector('.pf-l').innerHTML = l; };
  const pc = x => Math.round(x * 100) + '%', n = x => Number(x).toLocaleString('en');
  const bars = (said, hap) => `<div class="pf-bar"><div><span>Said</span><i><u style="width:${(said * 100).toFixed(1)}%"></u></i><span class="num">${pc(said)}</span></div><div><span>Happened</span><i><u style="width:${(hap * 100).toFixed(1)}%"></u></i><span class="num">${pc(hap)}</span></div></div>`;
  const day = s => new Date(s).toUTCString().slice(5, 22) + ' UTC';
  const load = async () => {
    const [q, k, r] = await Promise.all([api('/api/quality').catch(() => null), api('/api/keeper').catch(() => null), api('/api/revenue').catch(() => null)]);
    if (q?.commits?.c) {
      const c = q.commits;
      set('pfSeal', n(c.n), `<b>${c.c}</b> seals · last <a href="https://solscan.io/tx/${esc(c.tx)}?cluster=devnet" target="_blank" rel="noopener">on Solscan</a> · <a href="/api/commits/${c.last}" target="_blank" rel="noopener">check the hash</a>${c.sealed ? ` · <b>${c.sealed}</b> in Halley's program <a href="https://solscan.io/tx/${esc(c.seal_tx)}?cluster=devnet" target="_blank" rel="noopener">last seal</a>` : ''}`);
    }
    const pl = q?.fwd?.posLogged, pr = q?.fwd?.pos?.all;
    if (pr?.n) set('pfPos', n(pr.n), bars(pr.said, pr.happened) + `<div>${n(pl?.n ?? pr.n)} positions logged</div>`);
    else if (pl?.n) set('pfPos', n(pl.n), `positions logged · first results <b>${day(pl.next)}</b>`);
    const b = q?.back?.open?.all;
    if (b?.n) set('pfHist', n(b.n), bars(b.said, b.happened) + `<div>Brier <b>${b.brier.toFixed(3)}</b> · no-model reference <b>${b.refBrier.toFixed(3)}</b></div>`);
    const fe = q?.fwd?.engine?.all, fo = q?.fwd?.open?.all, ro = q?.recal?.open;
    if (fe?.n || fo?.n) {
      const said = ((fe?.said ?? 0) * (fe?.n ?? 0) + (fo?.said ?? 0) * (fo?.n ?? 0)) / ((fe?.n ?? 0) + (fo?.n ?? 0));
      const hap = ((fe?.happened ?? 0) * (fe?.n ?? 0) + (fo?.happened ?? 0) * (fo?.n ?? 0)) / ((fe?.n ?? 0) + (fo?.n ?? 0));
      set('pfLive', n((fe?.n ?? 0) + (fo?.n ?? 0)), bars(said, hap) + (ro ? `<div>Correction ${ro.on ? 'on' : 'off'}: Brier <b>${ro.brierRaw.toFixed(3)} → ${ro.brierCal.toFixed(3)}</b> on ${n(ro.testN)} unseen checks</div>` : ''));
    }
    const kl = (k?.log ?? []).filter(x => x.note === 'traded');
    if (k) {
      const d1 = kl.filter(x => Date.now() - new Date(x.at) < 864e5).length, last = kl[0];
      set('pfKeep', n(d1), (last ? `trades in 24 h · last <b>${pc(last.from_price)} → ${pc(last.to_price)}</b>, fair ${pc(last.fair)} · <a href="https://solscan.io/tx/${esc(last.tx)}?cluster=devnet" target="_blank" rel="noopener">tx</a>` : 'trades in 24 h · pools already at the fair price'));
    }
    const [g, ph] = await Promise.all([api('/api/guard').catch(() => null), api('/api/phoenix/liquidations?coin=SOL').catch(() => null)]);
    if (g?.programId) {
      const ex = `<a href="https://explorer.solana.com/address/${esc(g.programId)}?cluster=devnet" target="_blank" rel="noopener">program on Explorer</a>`;
      if (g.deployed && g.config) {
        set('pfProg', n(g.config.markets), `markets listed · <b>${n(g.config.touches)}</b> touches recorded from Pyth · ${ex}`);
        set('pfPay', n(g.config.payouts), `payouts · <b>${mu(g.config.paidOut)}</b> mUSDC paid · reserve <b>${mu(g.reserveUsdc ?? 0)}</b> mUSDC`);
      } else set('pfProg', '—', `deploying · ${ex}`);
    }
    if (ph?.liquidations) {
      const d1 = ph.liquidations.filter(x => Date.now() - new Date(x.time) < 864e5), last = ph.liquidations[0];
      set('pfPhx', n(d1.length), (last ? `SOL liquidations in 24 h · last <b>$${Number(last.price).toFixed(2)}</b> · <a href="https://solscan.io/tx/${esc(last.sig)}" target="_blank" rel="noopener">tx</a>` : 'SOL liquidations in 24 h') + ` · <a href="/judge#autopsy">autopsy: Halley's odds before each</a>`);
    }
    const o = r?.outside;
    if (o) set('pfOut', n(o.wallets), `wallets · <b>${n(o.trades)}</b> trades · <b>${n(o.claims)}</b> claims · ${n(o.ourWallets)} of ours left out`);
  };
  new IntersectionObserver((es, ob) => { if (es.some(e => e.isIntersecting)) { load(); ob.disconnect(); setInterval(load, 120e3); } }, { rootMargin: '400px' }).observe(sec);
})();

/* how Halley earns: live numbers from its own records */
(() => {
  const sec = $('#earn'); if (!sec) return;
  const load = async () => {
    try {
      const r = await api('/api/revenue');
      $('#evCreator').textContent = mu(r.earned.creator); $('#evVol').textContent = mu(r.volume.all) + ' mUSDC';
      $('#evPro').textContent = mu(r.earned.pro); $('#evProN').textContent = r.pro.active; $('#evPrice').textContent = r.model.pro.price;
      $('#evTot').textContent = mu(r.earned.total) + ' mUSDC'; $('#ev7').textContent = mu(r.earned.creator7d) + ' mUSDC';
      $('#evMk').textContent = r.markets.opened.toLocaleString('en'); $('#evTr').textContent = r.volume.traders.toLocaleString('en');
      if (r.outside) $('#evOut').textContent = `${r.outside.wallets} wallets · ${r.outside.trades} trades`;
      if (r.treasury) $('#evTreas').href = `https://solscan.io/account/${r.treasury}?cluster=devnet`;
    } catch {}
  };
  new IntersectionObserver((es, o) => { if (es.some(e => e.isIntersecting)) { load(); o.disconnect(); } }, { rootMargin: '300px' }).observe(sec);
})();

/* ================= earn funding: a perp leg on the side funding pays, a hedge leg against the price, a guard on the liquidation ================= */
const FU = { sym: 'SOL', days: 7, hedge: 'auto', q: null, seq: 0, t: null };
seg($('#fuSym'), b => { FU.sym = b.dataset.d; fuQuote(); });
seg($('#fuDays'), b => { FU.days = +b.dataset.d; fuQuote(); });
seg($('#fuHedge'), b => { FU.hedge = b.dataset.d; fuQuote(); });
$('#fuUsd').addEventListener('input', () => { clearTimeout(FU.t); FU.t = setTimeout(fuQuote, 400); });
$('#fuAuto').addEventListener('change', fuRender);
const fhrs = h => h == null ? '—' : h < 48 ? Math.round(h) + ' h' : (h / 24).toFixed(1) + ' days';
const frate = r => r == null ? '—' : (r * 100).toFixed(4) + '%/' + UN.h.trim();
const FVERD = { ok: ['Worth it', 'After fees and the liquidation risk, the expected result is positive.'], funding_against: ['Funding against', 'Funding pays the other side now. Nothing to earn.'],
  too_risky: ['Too risky', 'Even at low leverage the perp leg is too likely to be liquidated over this term.'], fees_exceed: ['Fees eat it', 'The funding over this term does not cover the fees in and out.'],
  no_edge: ['No edge', 'Fees and the liquidation risk take what funding pays.'] };
async function fuQuote() {
  if (!APP || curView() !== 'funding') return;
  const usd = Math.max(20, Math.min(5000, +$('#fuUsd').value || 0)), my = ++FU.seq;
  $('#fuOut').innerHTML = '<div class="t3">Pricing the carry…</div>';
  try { const q = await api(`/api/carry/quote?symbol=${FU.sym}&usd=${usd}&days=${FU.days}&hedge=${FU.hedge}`); if (my === FU.seq) { FU.q = q; fuRender(); } }
  catch (e) { if (my === FU.seq) $('#fuOut').innerHTML = `<div class="t3">${esc(pacErr(e))}</div>`; }
}
function fuRender() {
  const q = FU.q; if (!q) return;
  const [vt, vw] = FVERD[q.verdict] ?? [q.verdict, ''], ok = q.verdict === 'ok';
  const hedgeTxt = q.hedge === 'spot' ? `Buy ${q.qty} ${q.symbol} spot on Pacifica (${q.hedgeSpot.symbol}), first. The perp leg is sent only once it has filled.`
    : `You hold ${q.qty} ${q.symbol} ${q.side === 'short' ? 'long' : 'short'} elsewhere (a wallet or another venue).${q.hedgeSpot && !q.hedgeSpot.fillable && FU.hedge !== 'held' ? ' Pacifica spot cannot fill this size right now.' : ''} Halley cannot see it, so it cannot close it for you.`;
  const el = q.elsewhere, other = el?.top?.length ? el.top.map(t => `${esc(t.market)} ${t.funding != null ? t.funding.toFixed(4) + '%' : '—'}`).join(' · ') : null;
  $('#fuOut').innerHTML = `
    <div class="fu-v ${ok ? 'ok' : 'no'}"><b>${esc(vt)}</b><span class="t3">${esc(vw)}</span></div>
    <div class="fu-big">
      <div><div class="k">Expected after fees</div><div class="v big num">${q.expectedUsd >= 0 ? '+' : '−'}$${Math.abs(q.expectedUsd).toFixed(2)}</div><small class="t3 num">${q.aprPct != null ? q.aprPct.toFixed(1) + '% a year on the capital used' : ''}</small></div>
      <div><div class="k">Fees pay back in</div><div class="v num">${fhrs(q.breakevenHours)}</div><small class="t3 num">of ${q.days * 24} h held</small></div>
      <div><div class="k">Chance the perp leg is liquidated</div><div class="v num">${pctS(q.touch)}</div><small class="t3 num">over ${q.days} days at ${q.leverage}×, limit ${pct(q.maxRisk, 0)}</small></div>
    </div>
    <div class="facts">
      <div><span>Perp leg</span><span class="num">${q.side} ${q.qty} ${esc(q.symbol)} · ${fmtUsd(q.notional)} · ${q.leverage}× isolated, margin $${q.margin.toFixed(2)}</span></div>
      <div><span>Liquidation of the perp leg</span><span class="num">${fmtPx(q.liquidationPrice)} (mark ${fmtPx(q.mark)})</span></div>
      <div><span>Funding the ${q.side} side gets</span><span class="num">now ${frate(q.funding.now * (q.side === 'short' ? 1 : -1))} · 24h ${frate(q.funding.avg24 * (q.side === 'short' ? 1 : -1))} · 7d ${frate(q.funding.avg7 * (q.side === 'short' ? 1 : -1))}</span></div>
      <div><span>Counted at (the lowest of the three)</span><span class="num">${frate(q.funding.earnHourly)} → $${q.incomeUsd.toFixed(2)} over the term</span></div>
      <div><span>Fees in and out</span><span class="num">$${(q.fees.open + q.fees.close).toFixed(2)} (${q.fees.legs} leg${q.fees.legs > 1 ? 's' : ''} × 2, taker ${(q.fees.taker * 100).toFixed(3)}%)</span></div>
      <div><span>If the perp leg is liquidated</span><span class="num">about −$${q.lossIfLiquidatedUsd.toFixed(2)}: the hedge keeps the move, the maintenance margin and the exit fee are lost</span></div>
      ${other ? `<div><span>Funding elsewhere (CoinGecko)</span><span class="num">${other}</span></div>` : ''}
    </div>
    <p class="t3 fu-hedge">${hedgeTxt}</p>
    <p class="t3 fu-hedge">The guard, every minute: adds margin or cuts both legs when the chance of liquidation in 24 hours goes over ${pct(q.guard.defendAt24h, 0)}; closes both when it goes over ${pct(q.guard.closeAt4h, 0)} in 4 hours; closes both when ${esc(q.guard.exitWhen)}, or when closing locks in a profit after funding turns. ${$('#fuAuto').checked ? 'With the agent key it acts by itself and tells you.' : 'Without the agent key it alerts you, and you act.'}</p>
    ${q.hedge === 'held' ? '<label class="sw-l fu-conf"><input type="checkbox" class="sw" id="fuHeld"><span>I hold the hedge and will close it when Halley tells me</span></label>' : ''}
    <div class="fu-go"><button class="btn btn-acc btn-lg" id="fuOpen" ${ok ? '' : 'disabled'}>${!S.me ? 'Connect a wallet' : ok ? `Open the carry · ${fmtUsd(q.notional)}` : 'Not worth opening'}</button><small class="t3" id="fuNote"></small></div>`;
  $('#fuOpen').onclick = fuOpen;
}
async function fuOpen() {
  if (!S.me) return openModal();
  const q = FU.q, b = $('#fuOpen'), note = t => $('#fuNote').textContent = t; b.disabled = true;
  try {
    if (!PAC?.registered || PAC.available < q.margin + (q.hedge === 'spot' ? q.notional : 0) + 2) { await pacFund(note); toast('Test USDC is on your Pacifica account'); return fuQuote(); }
    const out = await pacRun({ symbol: q.symbol, usd: Math.round(q.notional), days: q.days, hedge: q.hedge, heldConfirm: $('#fuHeld')?.checked === true, auto: $('#fuAuto').checked }, note, '/api/carry/prepare');
    toast(`Carry on ${q.symbol} is open. The guard is watching it.`); note('');
    await pacLoad(); fuList();
  } catch (e) { toast(pacErr(e)); note(pacErr(e)); }
  finally { b.disabled = false; }
}
const FREASON = { closed_by_user: 'closed by you', liquidation_near: 'closed by the guard: liquidation was getting close', funding_turned: 'closed by the guard: funding turned',
  lock_profit: 'closed by the guard to keep the profit', short_gone: 'the perp leg was liquidated or closed outside Halley', nothing_left: 'nothing was left open' };
async function fuList() {
  if (!APP || !S.me) { $('#fuList').innerHTML = ''; return; }
  let r; try { r = await api('/api/carry'); } catch { return; }
  if (!r.carries.length) { $('#fuList').innerHTML = '<div class="ac-h"><h3>Your carries</h3></div><div class="t3 fu-empty">None yet.</div>'; return; }
  const sign = v => v == null ? '—' : (v >= 0 ? '+' : '−') + '$' + Math.abs(v).toFixed(2);
  $('#fuList').innerHTML = `<div class="ac-h"><h3>Your carries</h3><span class="t3 small">${r.agent ? 'guard key on' : 'alerts only'}</span></div>` + r.carries.map(c => {
    const st = c.state ?? {}, x = c.result ?? {};
    return `<div class="fu-row"><div class="fu-rh"><b>${esc(c.symbol)}</b><span class="tag">${c.side} perp + ${c.hedge === 'spot' ? 'spot' : 'held'} hedge</span><span class="tag ${c.status === 'open' ? 'pol' : ''}">${c.status}${c.auto && c.status === 'open' ? ' · auto' : ''}</span><span class="sp"></span>
      ${c.status === 'open' ? `<button class="btn" data-close="${c.id}">Close both legs</button>` : `<span class="t3 small">${esc(FREASON[c.reason] ?? c.reason ?? '')}</span>`}</div>
      <div class="fu-rm num t3">${c.qty} ${esc(c.symbol)} from ${fmtPx(c.entry)} · ${fhrs(x.hours)} · funding ${sign(x.funding)} · fees −$${(x.fees ?? 0).toFixed(2)} · net ${sign(x.net)}${x.hedgeEstimated ? ' (hedge marked at the price)' : ''}
      ${c.status === 'open' && st.at ? `<br>Liquidation ${fmtPx(st.liq)} · chance 4h ${pctS(st.t4)}, 24h ${pctS(st.t24)} · checked ${new Date(st.at).toLocaleTimeString()}` : ''}</div></div>`;
  }).join('');
  $('#fuList').querySelectorAll('[data-close]').forEach(b => b.onclick = async () => {
    b.disabled = true;
    try { await pacRun({ id: +b.dataset.close }, t => b.textContent = t.startsWith('Sign') ? 'Sign in wallet…' : 'Sending…', '/api/carry/close'); toast('Both legs closed'); }
    catch (e) { toast(pacErr(e)); }
    finally { RECENT.delete('/api/carry'); fuList(); }
  });
}

/* ================= Pacifica account: balance, guard key, open orders, court on real trades ================= */
async function trLoad() {
  if (!APP || curView() !== 'trade') return;
  if (!S.me) { $('#trAcct').innerHTML = '<div class="t3">Connect a wallet to see your Pacifica account.</div>'; ['#trGuard', '#trOrders', '#trCourt'].forEach(k => $(k).innerHTML = ''); return; }
  RECENT.delete('/api/pacifica'); await pacLoad();
  const P = PAC;
  $('#trAcct').innerHTML = !P ? '<div class="t3">Pacifica is not answering. Try again in a minute.</div>' : `<div class="ac-h"><h3>Balance</h3><span class="tag">testnet</span></div>
    <div class="facts"><div><span>Equity</span><span class="num">$${P.equity.toFixed(2)}</span></div><div><span>Available</span><span class="num">$${P.available.toFixed(2)}</span></div>
    <div><span>Open positions</span><span class="num">${P.positions.length}</span></div></div>
    <div class="tr-act"><button class="btn" id="trFund">${P.registered ? 'Add 1,000 test USDC' : 'Make the account: 1,000 test USDC'}</button><a class="btn btn-2" href="#positions" id="trPos">Positions with odds</a><small class="t3" id="trNote"></small></div>`;
  $('#trFund')?.addEventListener('click', async ev => { ev.target.disabled = true; try { await pacFund(t => $('#trNote').textContent = t); toast('Deposited on Pacifica'); } catch (e) { toast(pacErr(e)); } trLoad(); });
  $('#trPos')?.addEventListener('click', () => setTimeout(() => loadPositions(S.me), 50));
  const ag = P?.agent;
  $('#trGuard').innerHTML = `<div class="ac-h"><h3>Guard key</h3><span class="t3 small">${ag ? 'on' : 'off'}</span></div>
    <p class="t3 tr-p">${!P?.automation ? 'Automation is not switched on for this server yet.' : ag
      ? `Pacifica lets <span class="num">${esc(short(ag.address))}</span> trade for your account. It cannot withdraw. Halley uses it only to add margin, cut or close when the chance of liquidation in 24 hours goes over 5%, and when you press a button under a Telegram alert. Revoke it any time with one signature.`
      : 'An agent key lets Halley act for you: add margin, cut or close a position when the chance of liquidation in 24 hours goes over 5%, and act from a button under a Telegram alert. Pacifica does not let an agent key withdraw. You turn it on with one signature and revoke it the same way.'}</p>
    ${P?.automation ? `<div class="tr-act">${ag ? `<label class="sw-l"><input type="checkbox" class="sw" id="trGuardOn" ${ag.guard ? 'checked' : ''}><span>Guard every position</span></label><button class="btn" id="trRevoke">Revoke the key</button>` : '<button class="btn btn-acc" id="trBind">Turn on the guard key</button>'}<small class="t3" id="trGNote"></small></div>` : ''}`;
  const gn = t => $('#trGNote').textContent = t;
  $('#trBind')?.addEventListener('click', async ev => { ev.target.disabled = true; try { await pacRun({ action: 'bind' }, gn, '/api/agent/prepare'); toast('Guard key is on'); } catch (e) { toast(pacErr(e)); } trLoad(); });
  $('#trRevoke')?.addEventListener('click', async ev => { ev.target.disabled = true; try { await pacRun({ action: 'revoke' }, gn, '/api/agent/prepare'); toast('Guard key revoked'); } catch (e) { toast(pacErr(e)); } trLoad(); });
  $('#trGuardOn')?.addEventListener('change', async ev => { try { await api('/api/agent/guard', { method: 'POST', body: JSON.stringify({ on: ev.target.checked }) }); toast(ev.target.checked ? 'The guard watches every position' : 'The guard watches carries only'); } catch (e) { toast(pacErr(e)); } });
  const os = P?.orders ?? [];
  $('#trOrders').innerHTML = `<div class="ac-h"><h3>Open orders</h3><span class="t3 small">${os.length}</span></div>` + (os.length ? os.map(o =>
    `<div class="tr-o num"><span>${esc(o.symbol)} ${o.side} ${o.type.replace('_', ' ')}</span><span>${o.amount}${o.filled ? ` (${o.filled} filled)` : ''} @ ${fmtPx(o.price)}</span>${o.type === 'limit' ? `<button class="btn" data-cancel="${o.id}" data-s="${esc(o.symbol)}">Cancel</button>` : '<span class="t3 small">attached</span>'}</div>`).join('')
    : '<div class="t3 tr-p">No open orders. Place a limit entry on the Check and open screen.</div>');
  $('#trOrders').querySelectorAll('[data-cancel]').forEach(b => b.onclick = async () => { b.disabled = true; try { await pacRun({ action: 'cancel', symbol: b.dataset.s, orderId: +b.dataset.cancel }, () => b.textContent = 'Sign…'); toast('Order cancelled'); } catch (e) { toast(pacErr(e)); } trLoad(); });
  $('#trCourt').innerHTML = '<div class="ac-h"><h3>Court on your trades</h3></div><div class="t3 tr-p">Reading your Pacifica fills…</div>';
  try {
    const c = await api('/api/court/trades?wallet=' + encodeURIComponent(S.me)), v = c.verdict;
    const VV = { SKILL: 'Skill', LUCK: 'Luck', MARKET: 'The market did it', TOO_FEW: 'Too few to judge', ENGINE_OFF: 'Engine off' };
    $('#trCourt').innerHTML = `<div class="ac-h"><h3>Court on your trades</h3><span class="t3 small">${c.trips} round trips · ${c.judged} held over a day</span></div>
      <div class="facts"><div><span>Verdict</span><b>${v ? esc(VV[v.verdict] ?? v.verdict) : c.trips ? 'Needs trades held over a day' : 'No trades yet'}</b></div>
      <div><span>Result of the trades</span><span class="num">${c.pnl >= 0 ? '+' : '−'}$${Math.abs(c.pnl).toFixed(2)} · fees −$${c.fees.toFixed(2)}</span></div>
      ${v?.meanOwn != null ? `<div><span>Your own edge per trade, beyond the market</span><span class="num">${(v.meanOwn * 100).toFixed(2)}%${v.ownCi95 ? ` (95%: ${(v.ownCi95[0] * 100).toFixed(2)}% to ${(v.ownCi95[1] * 100).toFixed(2)}%)` : ''}</span></div>` : ''}
      ${v?.meanMarket != null ? `<div><span>What the market gave the same days</span><span class="num">${(v.meanMarket * 100).toFixed(2)}%</span></div>` : ''}</div>
      <p class="t3 tr-p">Your Pacifica fills, paired into round trips. The engine splits each trade into what the market (${esc(c.benchmark)}) did over the same days and what was your own choice. Skill is called only when the 95% interval of your own part stays above zero.</p>`;
  } catch { $('#trCourt').innerHTML = '<div class="ac-h"><h3>Court on your trades</h3></div><div class="t3 tr-p">Not available right now.</div>'; }
}
addEventListener('hashchange', () => { const v = curView(); if (v === 'funding') { fuQuote(); fuList(); } if (v === 'trade') trLoad(); if (v === 'hyperliquid') hlLoad(); });
if (APP) setTimeout(() => { const v = curView(); if (v === 'funding') { fuQuote(); fuList(); } if (v === 'trade') trLoad(); if (v === 'hyperliquid') hlLoad(); }, 300);
/* ================= Hyperliquid testnet: the EVM wallet authorises a Halley key, then open, guard and close from here ================= */
const HL = { st: null, prep: null, side: 'long', days: 1 };
const HLERR = { hl_no_key: 'Connect your EVM wallet and turn on the key first.', hyperliquid_unfunded: 'Your Hyperliquid testnet account has no USDC yet. Get test USDC first (see the key panel).',
  hyperliquid_low_balance: 'Not enough test USDC on Hyperliquid.', not_listed: 'Hyperliquid does not list this coin.', position_open: 'You already hold this coin. Manage it below.',
  no_safe_leverage: 'No leverage keeps this under 5% for the term.', bad_price: 'The limit price must be on the far side of the price, within 50%.', stop_needed: 'Sizing by risk needs a stop.',
  too_small: 'Under Hyperliquid\'s $10 minimum.', bad_margin: 'Margin between $10 and $1,000.', already_safe: 'Already under the limit.', cross_margin: 'Margin can be added to an isolated position only.',
  no_plan: 'Nothing to cut.', bad_level: 'Set a take-profit or a stop on the right side of the price.', other_wallet: 'This key belongs to another EVM wallet. Switch to it to revoke.',
  agent_exists: 'The key is already on for this wallet.', bad_signature: 'The signature does not match this wallet.', bad_chain: 'Your wallet did not say which chain it is on.',
  automation_off: 'Automation is not switched on for this server yet.', no_evm: 'No EVM wallet found in this browser. Install MetaMask, Rabby or Phantom.' };
const hlErr = e => e.code === 'above_safe_leverage' ? `Above the safe leverage. Up to ${e.data?.safe}× keeps it under 5%.` : e.code === 'venue_rejected' && e.data?.detail ? `Hyperliquid refused it: ${e.data.detail}` : HLERR[e.code] || mErr(e);
const evmOf = () => window.ethereum ?? window.phantom?.ethereum ?? null;
async function evmConnect() {
  const eth = evmOf(); if (!eth) throw Object.assign(new Error('no_evm'), { code: 'no_evm' });
  const [addr] = await eth.request({ method: 'eth_requestAccounts' });
  const chainId = parseInt(await eth.request({ method: 'eth_chainId' }), 16);
  return { eth, addr: addr.toLowerCase(), chainId };
}
async function hlKey(action, note) {
  const { eth, addr, chainId } = await evmConnect();
  note('Building the message…');
  const p = await api('/api/hl/key/prepare', { method: 'POST', body: JSON.stringify({ evm: addr, chainId, action }) });
  note('Sign it in your EVM wallet…');
  const signature = await eth.request({ method: 'eth_signTypedData_v4', params: [addr, JSON.stringify(p.typed)] });
  note('Sending to Hyperliquid…');
  return api('/api/hl/key/submit', { method: 'POST', body: JSON.stringify({ ref: p.ref, signature }) });
}
async function hlLoad() {
  if (!APP || curView() !== 'hyperliquid') return;
  if (!S.me) { $('#hlKey').innerHTML = '<div class="t3 tr-p">Connect your Solana wallet first: it is your Halley account. Then link an EVM wallet for Hyperliquid here.</div>'; ['#hlOpen', '#hlPos', '#hlCourt'].forEach(k => { $(k).innerHTML = ''; $(k).classList.add('hidden'); }); return; }
  ['#hlOpen', '#hlPos', '#hlCourt'].forEach(k => $(k).classList.remove('hidden'));
  try { HL.st = await apiRaw('/api/hl', {}); } catch (e) { $('#hlKey').innerHTML = `<div class="t3 tr-p">${esc(hlErr(e))}</div>`; return; }
  const st = HL.st, ag = st.agent;
  $('#hlKey').innerHTML = `<div class="ac-h"><h3>Halley key</h3><span class="tag">testnet</span></div>
    ${ag ? `<div class="facts"><div><span>EVM wallet</span><span class="num">${esc(short(st.account))}</span></div><div><span>Equity</span><span class="num">$${st.equity.toFixed(2)}</span></div>
      <div><span>Available</span><span class="num">$${st.available.toFixed(2)}</span></div><div><span>Key</span><span class="num">${esc(short(ag.address))}</span></div></div>
      <p class="t3 tr-p">Hyperliquid lets this key place orders, set leverage and add margin for your account. It cannot withdraw or transfer. ${st.funded ? '' : 'Your account has no test USDC yet: Hyperliquid gives 1,000 test USDC at app.hyperliquid-testnet.xyz/drip to an address that has deposited on Hyperliquid mainnet.'}</p>
      <div class="tr-act"><label class="sw-l"><input type="checkbox" class="sw" id="hlGuardOn" ${ag.guard ? 'checked' : ''}><span>Guard every position</span></label><button class="btn" id="hlRevoke">Revoke the key</button><small class="t3" id="hlKNote"></small></div>`
    : `<p class="t3 tr-p">${!st.automation ? 'Automation is not switched on for this server yet.' : 'Hyperliquid signs orders under its own chain id, which browser wallets will not sign while on another chain. So, as in Hyperliquid\'s own app, your EVM wallet signs one message that authorises a key to trade for your account. Halley makes the key, seals it on the server, and uses it only for what you confirm here and for the guard. It can never withdraw. Revoke it with one signature.'}</p>
      ${st.automation ? '<div class="tr-act"><button class="btn btn-acc" id="hlBind">Connect EVM wallet and turn on the key</button><small class="t3" id="hlKNote"></small></div>' : ''}`}`;
  const kn = t => { const n = $('#hlKNote'); if (n) n.textContent = t; };
  $('#hlBind')?.addEventListener('click', async ev => { ev.target.disabled = true; try { await hlKey('bind', kn); toast('The key is on'); } catch (e) { toast(hlErr(e)); kn(''); } hlLoad(); });
  $('#hlRevoke')?.addEventListener('click', async ev => { ev.target.disabled = true; try { await hlKey('revoke', kn); toast('Key revoked'); } catch (e) { toast(hlErr(e)); kn(''); } hlLoad(); });
  $('#hlGuardOn')?.addEventListener('change', async ev => { try { await api('/api/hl/guard', { method: 'POST', body: JSON.stringify({ on: ev.target.checked }) }); toast(ev.target.checked ? 'The guard watches every position' : 'The guard is off'); } catch (e) { toast(hlErr(e)); } });
  hlForm(); hlPositions(); hlCourt();
}
function hlForm() {
  const ag = HL.st?.agent;
  $('#hlOpen').innerHTML = `<div class="ac-h"><h3>Open a position</h3></div>
    <form class="fu-form" id="hlF" autocomplete="off" style="border:0">
      <div class="ck-row"><span class="ck-l">Coin</span><input id="hlSym" class="hl-in" value="${esc(HL.sym ?? 'ETH')}" maxlength="10"></div>
      <div class="ck-row"><span class="ck-l">Side</span><div class="seg" id="hlSide" role="group"><span class="pill"></span><button type="button" data-d="long" aria-pressed="${HL.side === 'long'}">Long</button><button type="button" data-d="short" aria-pressed="${HL.side === 'short'}">Short</button></div></div>
      <div class="ck-row"><span class="ck-l">Hold for</span><div class="seg" id="hlDays" role="group"><span class="pill"></span>${[0, 1, 3, 7].map(d => `<button type="button" data-d="${d}" aria-pressed="${HL.days === d}">${d ? d + UN.d : '10' + UN.m}</button>`).join('')}</div></div>
      <div class="hl-grid">
        <label class="hl-f"><span>Leverage</span><input id="hlLev" class="hl-in" type="number" min="1" max="50" value="3"></label>
        <label class="hl-f"><span>Margin, $</span><input id="hlMargin" class="hl-in" type="number" min="10" max="1000" value="20"></label>
        <label class="hl-f"><span>Limit price</span><input id="hlPx" class="hl-in" type="number" step="any" placeholder="market"></label>
        <label class="hl-f"><span>Risk at the stop, $</span><input id="hlRisk" class="hl-in" type="number" step="any" placeholder="optional"></label>
        <label class="hl-f"><span>Take-profit</span><input id="hlTp" class="hl-in" type="number" step="any" placeholder="optional"></label>
        <label class="hl-f"><span>Stop</span><input id="hlSl" class="hl-in" type="number" step="any" placeholder="optional"></label>
      </div>
      <div class="tr-act" style="padding-left:0"><button type="button" class="btn btn-acc" id="hlCheck" ${ag ? '' : 'disabled'}>Check it</button><small class="t3" id="hlONote">${ag ? 'Halley prices it first. Nothing is sent until you confirm.' : 'Turn on the key first.'}</small></div>
      <div id="hlPrep"></div>
    </form>`;
  segs('#hlSide', v => HL.side = v); segs('#hlDays', v => HL.days = +v);
  $('#hlCheck')?.addEventListener('click', hlCheck);
}
function segs(sel, fn) {
  const g = $(sel); if (!g) return;
  g.querySelectorAll('button').forEach(b => b.addEventListener('click', () => { g.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b))); fn(b.dataset.d); }));
}
async function hlCheck() {
  const v = k => +$(k).value || null, px = v('#hlPx'); HL.sym = $('#hlSym').value.trim().toUpperCase();
  const body = { action: px ? 'limit' : 'open', symbol: HL.sym, side: HL.side, days: HL.days, leverage: v('#hlLev'), margin: v('#hlMargin'), price: px, tp: v('#hlTp'), stop: v('#hlSl'), riskUsd: v('#hlRisk') };
  const out = $('#hlPrep'); out.innerHTML = '<div class="t3">Pricing…</div>';
  try { HL.prep = await api('/api/hl/prepare', { method: 'POST', body: JSON.stringify(body) }); }
  catch (e) { out.innerHTML = `<div class="t3 hl-err">${esc(hlErr(e))}</div>`; return; }
  const m = HL.prep.summary;
  out.innerHTML = `<div class="facts"><div><span>Size</span><span class="num">${m.amount} ${esc(m.symbol)} · $${m.notionalUsd.toFixed(0)}${m.sizedByRisk ? ' (sized by risk)' : ''}</span></div>
    <div><span>Leverage</span><span class="num">${m.leverage}× (safe up to ${m.safe}×)</span></div>
    <div><span>Chance of liquidation, ${m.days ? m.days + ' days' : '10 minutes'}</span><span class="num">${pctS(m.touch)}</span></div>
    ${m.liquidationPrice ? `<div><span>Liquidation near</span><span class="num">${fmtPx(m.liquidationPrice)}</span></div>` : ''}
    ${m.action === 'limit' ? `<div><span>Chance the limit fills</span><span class="num">${pctS(m.fillChance)}</span></div>` : ''}
    ${m.stopChance != null ? `<div><span>Chance the stop is hit</span><span class="num">${pctS(m.stopChance)}</span></div>` : ''}
    ${m.tpChance != null ? `<div><span>Chance the target is hit</span><span class="num">${pctS(m.tpChance)}</span></div>` : ''}</div>
    <ol class="t3 hl-steps">${HL.prep.steps.map(s => `<li>${esc(s.label)}</li>`).join('')}</ol>
    <div class="tr-act" style="padding-left:0"><button type="button" class="btn btn-acc" id="hlGo">Confirm and send</button></div>`;
  $('#hlGo').onclick = async ev => { ev.target.disabled = true;
    try { const r = await api('/api/hl/submit', { method: 'POST', body: JSON.stringify({ ref: HL.prep.ref }) }); toast(r.filled ? `Filled at ${r.filled.avgPx}` : r.orderId ? 'Order placed' : 'Done'); }
    catch (e) { toast(hlErr(e)); } hlLoad(); };
}
async function hlAct(body, label) {
  const p = await api('/api/hl/prepare', { method: 'POST', body: JSON.stringify(body) }), box = $('#hlAsk');
  box.innerHTML = `<b>${esc(label)}</b><ol class="t3 hl-steps">${p.steps.map(s => `<li>${esc(s.label)}</li>`).join('')}</ol><div class="tr-act" style="padding-left:0"><button class="btn btn-acc" id="hlYes">Confirm and send</button><button class="btn btn-2" id="hlNo">Cancel</button></div>`;
  const yes = await new Promise(ok => { $('#hlYes').onclick = () => ok(true); $('#hlNo').onclick = () => ok(false); });
  box.innerHTML = yes ? '<span class="t3">Sending…</span>' : '';
  if (yes) await api('/api/hl/submit', { method: 'POST', body: JSON.stringify({ ref: p.ref }) });
  return yes;
}
function hlPositions() {
  const st = HL.st, ps = st?.positions ?? [], os = st?.orders ?? [];
  $('#hlPos').innerHTML = `<div class="ac-h"><h3>Positions and orders</h3><span class="t3 small">${ps.length} open</span></div>` + (ps.length ? ps.map(p => {
    const t = p.liquidation?.touch, bad = p.plan && !p.plan.safe && (p.plan.addCollateralUsd > 0);
    return `<div class="tr-o num"><span>${esc(p.coin)} ${p.side} ${p.leverage ? p.leverage.toFixed(1) + '×' : ''} · $${p.sizeUsd.toFixed(0)} · PnL ${p.unrealizedPnl >= 0 ? '+' : '−'}$${Math.abs(p.unrealizedPnl).toFixed(2)}</span>
      <span>liq ${fmtPx(p.liquidationPrice)} · 24h ${t ? pctS(t[1]) : '—'}</span>
      <span>${bad ? `<button class="btn" data-hl="${p.marginType === 'isolated' ? 'margin' : 'reduce'}" data-s="${esc(p.coin)}">Make safe</button>` : ''}<button class="btn" data-hl="close" data-s="${esc(p.coin)}">Close</button></span></div>`;
  }).join('') : '<div class="t3 tr-p">No open positions on Hyperliquid testnet.</div>')
    + '<div class="tr-p" id="hlAsk"></div>' + (os.length ? os.map(o => `<div class="tr-o num"><span>${esc(o.symbol)} ${o.side} ${esc(o.type)}</span><span>${o.amount} @ ${fmtPx(o.price)}</span>${o.type === 'limit' && !o.reduceOnly ? `<button class="btn" data-hlc="${o.id}" data-s="${esc(o.symbol)}">Cancel</button>` : '<span class="t3 small">attached</span>'}</div>`).join('') : '');
  $('#hlPos').querySelectorAll('[data-hl]').forEach(b => b.onclick = async () => { b.disabled = true;
    try { if (await hlAct({ action: b.dataset.hl, symbol: b.dataset.s }, b.dataset.hl === 'close' ? `Close ${b.dataset.s}?` : `Bring ${b.dataset.s} under the limit?`)) toast('Done'); } catch (e) { toast(hlErr(e)); } hlLoad(); });
  $('#hlPos').querySelectorAll('[data-hlc]').forEach(b => b.onclick = async () => { b.disabled = true;
    try { if (await hlAct({ action: 'cancel', symbol: b.dataset.s, orderId: +b.dataset.hlc }, 'Cancel this order?')) toast('Order cancelled'); } catch (e) { toast(hlErr(e)); } hlLoad(); });
}
async function hlCourt() {
  const st = HL.st;
  if (!st?.account) { $('#hlCourt').innerHTML = '<div class="ac-h"><h3>Court on your trades</h3></div><div class="t3 tr-p">Appears once an EVM wallet is linked.</div>'; return; }
  $('#hlCourt').innerHTML = '<div class="ac-h"><h3>Court on your trades</h3></div><div class="t3 tr-p">Reading your Hyperliquid fills…</div>';
  try {
    const c = await api('/api/court/trades?wallet=' + encodeURIComponent(st.account)), v = c.verdict;
    const VV = { SKILL: 'Skill', LUCK: 'Luck', MARKET: 'The market did it', TOO_FEW: 'Too few to judge', ENGINE_OFF: 'Engine off' };
    $('#hlCourt').innerHTML = `<div class="ac-h"><h3>Court on your trades</h3><span class="t3 small">${c.trips} round trips · ${c.judged} held over a day</span></div>
      <div class="facts"><div><span>Verdict</span><b>${v ? esc(VV[v.verdict] ?? v.verdict) : c.trips ? 'Needs trades held over a day' : 'No trades yet'}</b></div>
      <div><span>Result of the trades</span><span class="num">${c.pnl >= 0 ? '+' : '−'}$${Math.abs(c.pnl).toFixed(2)} · fees −$${c.fees.toFixed(2)}</span></div></div>
      <p class="t3 tr-p">Your Hyperliquid testnet fills, paired into round trips and judged by the engine against what the market (${esc(c.benchmark)}) did over the same days.</p>`;
  } catch { $('#hlCourt').innerHTML = '<div class="ac-h"><h3>Court on your trades</h3></div><div class="t3 tr-p">Not available right now.</div>'; }
}

/* overview: the trading side of the account in one panel (Pacifica balance, carries, guard) */
async function acTrade() {
  const el = $('#acTrade'); if (!el || !S.me) return;
  if (!PAC) await pacLoad();
  const c = await api('/api/carry').catch(() => null), open = (c?.carries ?? []).filter(x => x.status === 'open');
  const net = open.reduce((a, x) => a + (x.result?.net ?? 0), 0);
  el.classList.toggle('hidden', !PAC?.registered && !open.length);
  el.innerHTML = `<div class="ac-h"><h3>Trading on Pacifica</h3><span class="tag">testnet</span></div>
    <div class="facts"><div><span>Equity</span><span class="num">${PAC ? '$' + PAC.equity.toFixed(2) : '—'}</span></div>
    <div><span>Positions · open orders</span><span class="num">${PAC?.positions.length ?? 0} · ${PAC?.orders?.length ?? 0}</span></div>
    <div><span>Carries earning funding</span><span class="num">${open.length}${open.length ? ` · net ${net >= 0 ? '+' : '−'}$${Math.abs(net).toFixed(2)}` : ''}</span></div>
    <div><span>Guard key</span><span>${PAC?.agent ? (PAC.agent.guard ? 'on, every position' : 'on, carries only') : 'off: alerts only'}</span></div></div>
    <div class="tr-act"><a class="btn btn-2" href="#funding">Earn funding</a><a class="btn btn-2" href="#trade">Pacifica account</a><a class="btn btn-2" href="#check">Check and open</a></div>`;
}

/* long-tail radar: trending Solana tokens from CoinGecko, priced by the engine */
async function radarLoad() {
  const body = $('#radarRows'); if (!body) return;
  try {
    const r = await api('/api/radar');
    if (!r.rows?.length) { body.innerHTML = '<tr><td colspan="7" class="t3">The radar fills in a few minutes after a restart.</td></tr>'; return; }
    const pc = v => v == null ? '—' : (v * 100 < 0.1 ? '<0.1%' : (v * 100).toFixed(1) + '%');
    const ch = v => v == null ? '—' : `<span class="${v >= 0 ? 'up' : 'down'}">${v >= 0 ? '+' : ''}${v.toFixed(1)}%</span>`;
    body.innerHTML = r.rows.map((t, i) => `<tr data-i="${i}" class="rd-row"><td><div class="rd-t">${av(t.symbol, t.mint)}<b>${esc(t.symbol)}</b><span class="t3 small">${esc(t.name)}</span></div></td>`
      + `<td class="r num">${fmtPx(t.price)}</td><td class="r num hide-m">${ch(t.change24h)}</td><td class="r num hide-m">${fmtUsd(t.liquidityUsd)}</td>`
      + `<td class="r num">${pc(t.long5x.d1)}</td><td class="r num">${pc(t.long5x.d7)}</td><td class="r num">${pc(t.short5x.d7)}</td></tr>`).join('');
    body.querySelectorAll('tr.rd-row').forEach(tr => tr.addEventListener('click', () => {
      const t = r.rows[+tr.dataset.i]; CK.asset = t.mint; CK.label = t.symbol; $('#ckQ').value = t.symbol;
      ['#ckEntry', '#ckStop', '#ckTarget'].forEach(s => $(s).value = ''); runCheck();
      $('#check').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }));
    $('#radarAt').textContent = 'updated ' + new Date(r.at).toLocaleTimeString(LOC, { hour: '2-digit', minute: '2-digit' });
  } catch { body.innerHTML = '<tr><td colspan="7" class="t3">Radar is not available right now.</td></tr>'; }
}
if (APP) { radarLoad(); setInterval(() => { if (curView() === 'check') radarLoad(); }, 5 * 60e3); }
