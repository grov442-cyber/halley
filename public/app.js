// Halley front. Talks only to our own /api. No keys, no third-party data calls from the browser.
const $ = s => document.querySelector(s);
const NS = 'http://www.w3.org/2000/svg';
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const SOL_MINT = 'So11111111111111111111111111111111111111112';

/* ---------------- helpers ---------------- */
async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: 'same-origin', ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || 'error'), { status: r.status, code: j.error });
  return j;
}
const fmtPx = v => !Number.isFinite(v) ? '—' : v >= 1000 ? '$' + Math.round(v).toLocaleString('en') : v >= 100 ? '$' + v.toFixed(1) : v >= 1 ? '$' + v.toFixed(2) : v >= .01 ? '$' + v.toFixed(4) : '$' + v.toPrecision(3);
const fmtUsd = v => v >= 1e9 ? '$' + (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? '$' + (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? '$' + (v / 1e3).toFixed(0) + 'K' : '$' + Math.round(v);
const pct = (p, d = 1) => (p * 100).toFixed(d) + '%';
const dayName = d => new Date(Date.now() + d * 864e5).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');
const short = a => a.slice(0, 4) + '…' + a.slice(-4);
const el = (tag, attrs, parent) => { const n = document.createElementNS(NS, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); if (parent) parent.appendChild(n); return n; };
const COLORS = ['#3A3A40', '#3F5F4F', '#7A5A2E', '#6B4A3A', '#3E4A63', '#5A4466', '#2F5560'];
const colorOf = s => COLORS[[...s].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 2600); }
const ERR = { data_not_configured: 'Live market data is being connected.', data_rate_limited: 'Data provider is busy, try again in a minute.', no_pool: 'No pool with liquidity for this token.', short_history: 'Not enough price history for this token yet.', bad_strike: 'Pick a level closer to the price.', too_many_requests: 'Too many requests, slow down a little.', engine_unavailable: 'The Halley engine is not reachable right now. Try again in a minute.', bad_level: 'Pick a level closer to the price.' };
const errText = e => ERR[e.code] || 'Something went wrong. Try again.';

/* ---------------- theme ---------------- */
$('#theme').addEventListener('click', () => {
  const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = t; localStorage.setItem('halley-theme', t);
  document.querySelector('meta[name=theme-color]').content = t === 'dark' ? '#09090A' : '#F2F2EF';
});

/* ---------------- state ---------------- */
const S = { token: null, dir: 'above', strike: null, days: 7, odds: null, board: [], me: null };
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
    if (maj && !(mob && d === 0)) { const t = el('text', { class: 'tl' + (d === 0 ? ' now' : ''), x: p.x - n.x * (mob ? 44 : 22), y: p.y - n.y * (mob ? 44 : 22) + (mob ? 10 : 4), 'text-anchor': 'middle' }, svg); t.textContent = d === 0 ? 'now' : (d > 0 ? '+' : '−') + Math.abs(d) + 'd'; }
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
function pickBoard(m) {
  S.token = { mint: m.mint, symbol: m.symbol, name: m.name, price: m.price };
  S.dir = m.dir; S.strike = m.strike; S.days = m.days; setDaysNearest(m.days);
  loadOdds(true);
  if (innerWidth < 1080) $('#side').scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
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
    history.replaceState(null, '', `?mint=${S.token.mint}&strike=${S.strike}&days=${S.days}&dir=${S.dir}`);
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
  $('#av').textContent = t.symbol.slice(0, 3).toUpperCase(); $('#av').style.background = colorOf(t.symbol);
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
    if ($('#rows')) $('#rows').innerHTML = S.board.length ? S.board.map((m, i) => `<tr data-i="${i}"><td><div class="tk"><span class="av" style="background:${colorOf(m.symbol)}">${esc(m.symbol.slice(0, 3).toUpperCase())}</span><span>${esc(m.symbol)} ${m.dir} <span class="num">${fmtPx(m.strike)}</span> <span class="t3">by ${dayName(m.days)}</span></span></div></td>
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
  const t = S.token; if (!t) return;
  const get = async d => covCache[t.mint + d] ??= api(`/api/odds?mint=${t.mint}&strike=${t.price}&days=${d}`).then(o => o.calibration).catch(() => null);
  const [c7, c1] = await Promise.all([get(7), get(1)]);
  const put = (c, k, v, bar, label) => { $(k).textContent = `${label} · ${t.symbol} walk-forward`; if (c?.coverage80 != null) { $(v).innerHTML = `${pct(c.coverage80)}<small>of ${c.n} held</small>`; $(bar).style.width = (c.coverage80 * 100) + '%'; } else { $(v).textContent = '—'; $(bar).style.width = 0; } };
  put(c7, '#c1k', '#c1v', '#c1b', '7-day ranges'); put(c1, '#c2k', '#c2v', '#c2b', '1-day ranges');
  if (c7?.coverage80 != null) { $('#stripCov').textContent = pct(c7.coverage80); $('#stripCovL').textContent = `of ${c7.n} 7-day ${t.symbol} ranges held, target 80%`; }
}

/* ---------------- mini charts ---------------- */
function minis() {
  const h = S.odds?.history; if (!h?.length) return;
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
    dd.innerHTML = list.length ? list.map((t, i) => `<button role="option" class="${i === act ? 'act' : ''}" data-i="${i}"><span class="av" style="background:${colorOf(t.symbol)}">${esc(t.symbol.slice(0, 3).toUpperCase())}</span><span class="nm">${esc(t.symbol)}<small>${esc(t.name)} · ${short(t.mint)}</small></span><span class="px num">${fmtPx(t.price)}</span></button>`).join('') : '<div class="msg">No Solana tokens found</div>';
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
  $('#wallet').textContent = address ? short(address) : 'Connect wallet';
  $('#wallet').classList.toggle('num', Boolean(address));
  $('#acctAddr').textContent = address || '';
  updateOpenBtn(); if (address) refreshBal(); loadLive(); loadCourt();
}
$('#wallet').addEventListener('click', ev => { ev.stopPropagation(); if (!S.me) return openModal(); $('#acctMenu').classList.toggle('hidden'); });
document.addEventListener('click', () => $('#acctMenu').classList.add('hidden'));
$('#copyAddr').onclick = () => { navigator.clipboard?.writeText(S.me); toast('Address copied'); };
$('#logout').onclick = async () => { await api('/api/auth/logout', { method: 'POST', body: '{}' }).catch(() => {}); setMe(null); toast('Disconnected'); };


/* ---------------- countdown ---------------- */
setInterval(() => {
  if (!S.odds) return; const left = Math.max(0, Date.parse(S.odds.closesAt) - Date.now());
  const dd = Math.floor(left / 864e5), hh = Math.floor(left % 864e5 / 36e5), mm = Math.floor(left % 36e5 / 6e4), ss = Math.floor(left % 6e4 / 1e3);
  $('#cd').textContent = `${dayName(S.days)} · in ${dd ? dd + 'd ' : ''}${[hh, mm, ss].map(v => String(v).padStart(2, '0')).join(':')}`;
}, 1000);

/* ---------------- boot ---------------- */
async function boot() {
  requestAnimationFrame(() => document.body.classList.add('ready'));
  drawOrbit(false);
  api('/api/me').then(r => setMe(r.address)).catch(() => {});
  const h = await api('/api/health').catch(() => ({ data: false }));
  if (!h.data) { $('#banner').classList.remove('hidden'); $('#qtxt').textContent = 'Live data is being connected'; return; }
  loadLive(); loadRecord(); loadCourt();
  const mp = location.pathname.match(/^\/m\/([1-9A-HJ-NP-Za-km-z]{32,44})$/); if (mp) openMarketView(mp[1]);
  const want = params.get('mint');
  const board = await loadBoard();
  if (want) {
    try { const t = await api('/api/token?mint=' + encodeURIComponent(want)); S.token = t; S.strike = Number(params.get('strike')) || null; S.days = Math.min(30, Math.max(1, Number(params.get('days')) || 7)); S.dir = params.get('dir') === 'below' ? 'below' : 'above'; setDaysNearest(S.days); return loadOdds(true); } catch {}
  }
  const first = board.find(m => m.mint === SOL_MINT) ?? board[0];
  if (first) pickBoard(first);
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
  chain_not_configured: 'Markets are not switched on yet.', market_closed: 'This market is closed.', bad_amount: 'Amount between 0.1 and 500 mUSDC.', expired: 'Took too long. Try again.',
  tx_failed: 'The transaction failed on chain. Try again.', price_moved: 'The price moved. Try again.', insufficient_funds: 'Not enough test funds. Use Get test mUSDC in the wallet menu.', faucet_wait: 'Test funds: one claim per hour. Try a bit later.', not_resolved: 'Not settled yet.' };
const mErr = e => MERR[e.code] || ERR[e.code] || errText(e);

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
const left = iso => { const ms = Date.parse(iso) - Date.now(); if (ms <= 0) return 'closing'; const d = Math.floor(ms / 864e5), h = Math.floor(ms % 864e5 / 36e5), mi = Math.floor(ms % 36e5 / 6e4); return d ? `${d}d ${h}h` : h ? `${h}h ${mi}m` : `${mi}m`; };
async function loadLive() {
  try {
    const qs = liveTab === 'settled' ? 'status=settled' : liveTab === 'mine' ? 'status=all&mine=1' : 'status=live';
    if (liveTab === 'mine' && !S.me) { $('#liveRows').innerHTML = '<tr><td colspan="5" class="t3">Connect a wallet to see the markets you opened or traded.</td></tr>'; return; }
    LIVE = await api('/api/markets?' + qs);
    $('#liveRows').innerHTML = LIVE.length ? LIVE.map(m => {
      const crowd = m.outcome ? `<span class="st-${m.outcome}">${m.outcome.toUpperCase()}</span>` : m.crowd != null ? pct(m.crowd) : '—';
      const delta = m.crowd != null && !m.outcome ? m.crowd - m.fair : null;
      return `<tr data-pda="${m.pda}"><td><div class="tk"><span class="av" style="background:${colorOf(m.symbol)}">${esc(m.symbol.replace('$', '').slice(0, 3).toUpperCase())}</span><span>${m.kind === 'touch' ? '<span class="tag pol">policy</span> ' : ''}${esc(m.question)}</span></div></td>
        <td class="r num">${pct(m.fair)}</td><td class="r num">${crowd}${delta != null && Math.abs(delta) >= .005 ? ` <small class="${delta > 0 ? 'up' : 'dn'}">${delta > 0 ? '+' : '−'}${Math.abs(delta * 100).toFixed(1)}</small>` : ''}</td>
        <td class="r num hide-m">${m.poolLiquidity != null ? Math.round(m.poolLiquidity).toLocaleString('en') : Math.round(m.liquidity)}</td><td class="r num">${m.outcome ? 'settled' : left(m.endAt)}</td></tr>`;
    }).join('') : `<tr><td colspan="5" class="t3">${liveTab === 'settled' ? 'Nothing settled yet. The first markets close on their dates.' : 'No policies yet. Check a trade above and insure it.'}</td></tr>`;
    document.querySelectorAll('#liveRows tr[data-pda]').forEach(r => r.addEventListener('click', () => openMarketView(r.dataset.pda)));
  } catch (e) { $('#liveRows').innerHTML = `<tr><td colspan="5" class="t3">${esc(mErr(e))}</td></tr>`; }
}
setInterval(() => { if (!document.hidden) loadLive(); }, 30e3);

/* market view */
let MV = null;
const mOpen = () => { $('#mscrim').classList.add('on'); $('#mscrim').setAttribute('aria-hidden', 'false'); };
const mClose = () => { $('#mscrim').classList.remove('on'); $('#mscrim').setAttribute('aria-hidden', 'true'); MV = null; if (location.pathname.startsWith('/m/')) history.replaceState(null, '', '/' + location.search); };
$('#mkx').onclick = mClose; $('#mscrim').addEventListener('click', ev => { if (ev.target.id === 'mscrim') mClose(); });
addEventListener('keydown', ev => { if (ev.key === 'Escape' && MV) mClose(); });
const blinkUrl = pda => `https://dial.to/?action=${encodeURIComponent('solana-action:' + location.origin + '/api/actions/m/' + pda)}&cluster=devnet`;
async function openMarketView(pda, pre) {
  MV = pre ?? null; mOpen(); history.replaceState(null, '', '/m/' + pda);
  if (pre) renderMV();
  try { MV = await api('/api/market?pda=' + pda); renderMV(); } catch (e) { $('#mq').textContent = mErr(e); }
}
function renderMV() {
  const m = MV; if (!m) return;
  const closed = Boolean(m.outcome || m.resolvedOnChain);
  $('#mq').textContent = m.question;
  $('#mkState').textContent = m.outcome ? 'settled ' + m.outcome.toUpperCase() : closed ? 'settling' : 'live';
  $('#mkState').className = 'tag' + (m.outcome ? ' st-' + m.outcome : '');
  $('#mkClose').textContent = m.outcome ? 'closed ' + new Date(m.endAt).toUTCString().slice(5, 22) + ' UTC' : 'closes in ' + left(m.endAt);
  $('#mkCrowd').textContent = m.outcome ? m.outcome.toUpperCase() : m.crowd != null ? pct(m.crowd) : '—';
  $('#mkCrowd').previousElementSibling.textContent = m.outcome ? 'Result' : 'Crowd YES';
  $('#mkPool').previousElementSibling.textContent = m.outcome ? 'Pool left' : 'Pool';
  $('#mkFair').textContent = pctS(m.fair);
  $('#mkPool').textContent = (m.poolLiquidity != null ? Math.round(m.poolLiquidity) : Math.round(m.liquidity)).toLocaleString('en');
  const pos = BAL?.positions?.find(p => p.pda === m.pda);
  const facts = [
    ['Spot when opened', fmtPx(m.spot)], m.kind === 'touch' ? ['Pays if price touches', `${fmtPx(m.strike)} (${m.dir})`] : ['Level', `${m.dir} ${fmtPx(m.strike)}`],
    m.position ? ['Insured position', `${m.position.side} ${m.position.leverage}× from ${fmtPx(m.position.entry)}`] : null,
    ['Priced by', m.source === 'engine' ? 'Halley engine' : 'open model on CoinGecko history'],
    m.coverage80 != null ? ['80% range held on history', pct(m.coverage80)] : null,
    m.outcome ? [m.kind === 'touch' ? (m.dir === 'below' ? 'Lowest CoinGecko price' : 'Highest CoinGecko price') : 'CoinGecko price at close', fmtPx(m.settlePrice)] : ['Settles on', m.kind === 'touch' ? 'CoinGecko low/high over the period' : 'CoinGecko price at close'],
    ['Trades through Halley', String(m.trades ?? 0)],
    pos ? ['Your position', `${pos.yes ? pos.yes.toFixed(2) + ' YES' : ''}${pos.yes && pos.no ? ' · ' : ''}${pos.no ? pos.no.toFixed(2) + ' NO' : ''}`] : null,
  ].filter(Boolean);
  $('#mkFacts').innerHTML = facts.map(([k, v]) => `<div><span>${esc(k)}</span><span class="num">${esc(v)}</span></div>`).join('');
  const win = m.outcome && pos && (m.outcome === 'yes' ? pos.yes : pos.no) > 0;
  $('#mkTrade').innerHTML = closed
    ? (win ? `<button class="btn btn-acc btn-lg" id="claim" style="width:100%">Claim ${(m.outcome === 'yes' ? pos.yes : pos.no).toFixed(2)} mUSDC</button>` : `<div class="t3 mk-q">${m.outcome ? 'This market is settled.' : 'Closed. Settling on the CoinGecko price.'}</div>`)
    : `<label class="amt"><span>Amount</span><input id="mkAmt" type="number" min="1" max="500" step="1" value="10" inputmode="decimal"><span class="t3">mUSDC</span></label>
       <div class="mk-btns"><button class="btn btn-yes btn-lg" id="buyYes">Buy YES</button><button class="btn btn-no btn-lg" id="buyNo">Buy NO</button></div>
       <div class="t3 mk-q" id="mkQuote">${S.me ? 'Test funds only. 2% fee goes to the pool and the market creator.' : 'Connect a wallet (a guest wallet takes one tap) to trade.'}</div>`;
  $('#buyYes') && ($('#buyYes').onclick = () => trade('buyYes'));
  $('#buyNo') && ($('#buyNo').onclick = () => trade('buyNo'));
  $('#claim') && ($('#claim').onclick = () => trade('claim'));
  $('#mkScan').href = `https://solscan.io/account/${m.pda}?cluster=devnet`;
  $('#mkBlink').onclick = () => { navigator.clipboard?.writeText(blinkUrl(m.pda)); toast('Blink copied: trade it from X, Telegram or Discord'); };
  $('#mkErr').classList.add('hidden');
}
async function trade(action) {
  if (!S.me) { mClose(); return openModal(); }
  const amount = Number($('#mkAmt')?.value || 0), btn = $(action === 'claim' ? '#claim' : '#' + action);
  const was = btn.textContent; btn.disabled = true; btn.textContent = 'Signing…';
  try {
    const prep = await api('/api/trade', { method: 'POST', body: JSON.stringify({ pda: MV.pda, action, amount }) });
    if (prep.summary?.out) $('#mkQuote').textContent = `≈ ${prep.summary.out.toFixed(2)} ${action === 'buyYes' ? 'YES' : 'NO'} for ${amount} mUSDC (fee ${prep.summary.fee.toFixed(2)})`;
    btn.textContent = 'Sending…';
    const r = await signAndSend(prep);
    toast(action === 'claim' ? 'Winnings claimed' : 'Done. Position updated');
    await refreshBal(); MV = await api('/api/market?pda=' + MV.pda); renderMV(); loadLive();
    const q = $('#mkQuote'); if (q) q.innerHTML = `<a href="https://solscan.io/tx/${r.signature}?cluster=devnet" target="_blank" rel="noopener">View transaction</a>`;
  } catch (e) {
    const msg = e.code === 'no_signer' ? 'Reconnect your wallet to sign.' : /reject/i.test(e.message) ? 'Rejected in the wallet.' : mErr(e);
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
      <table><thead><tr><th>Market</th><th class="r">We priced YES</th><th class="r">Settled at</th><th class="r">Result</th></tr></thead><tbody>${r.settled.map(m => `<tr data-pda="${m.pda}"><td>${esc(m.question)}</td><td class="r num">${pct(m.fair)}</td><td class="r num">${fmtPx(m.settlePrice)}</td><td class="r num st-${m.outcome}">${m.outcome.toUpperCase()}</td></tr>`).join('')}</tbody></table>`;
    document.querySelectorAll('#ledger tr[data-pda]').forEach(t => t.addEventListener('click', () => openMarketView(t.dataset.pda)));
  } catch {}
}

/* ================= check a trade + liquidation insurance (engine) ================= */
const CK = { asset: 'c:SOL', label: 'SOL', side: 'long', lev: 10, days: 7, res: null, eng: [] };
const pctS = p => p == null ? '—' : p < .001 ? '<0.1%' : p > .999 ? '>99.9%' : pct(p);
const usdS = v => v >= 1e9 ? '$' + (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? '$' + (v / 1e6).toFixed(0) + 'M' : fmtUsd(v);
const CKERR = { unknown_asset: 'This coin is not covered yet.', bad_stop: 'Stop must be on the losing side of the price.', bad_target: 'Target must be on the winning side of the price.',
  bad_entry: 'Entry is too far from the price.', pool_too_thin: 'Pool too thin to insure safely (under $100K liquidity).', short_history: 'Not enough price history for this token.' };
const ckErr = e => CKERR[e.code] || mErr(e);
seg($('#ckSide'), b => { CK.side = b.dataset.d; runCheck(); });
seg($('#ckDays'), b => { CK.days = +b.dataset.d; runCheck(); });
$('#ckLev').addEventListener('input', ev => { CK.lev = +ev.target.value; $('#ckLevV').textContent = CK.lev + '×'; clearTimeout(CK.t); CK.t = setTimeout(runCheck, 180); });
['#ckEntry', '#ckStop', '#ckTarget'].forEach(s => $(s).addEventListener('input', () => { clearTimeout(CK.t); CK.t = setTimeout(runCheck, 400); }));
$('#ckCover').addEventListener('input', costLine);
$('#ckForm').addEventListener('submit', ev => ev.preventDefault());

(function ckSearch() {
  const q = $('#ckQ'), dd = $('#ckDd'); let timer, list = [], act = -1;
  api('/api/assets').then(r => CK.eng = r.engine || []).catch(() => {});
  const close = () => { dd.classList.add('hidden'); act = -1; };
  const render = () => {
    dd.innerHTML = list.length ? list.map((t, i) => `<button type="button" class="${i === act ? 'act' : ''}" data-i="${i}"><span class="av" style="background:${colorOf(t.symbol)}">${esc(t.symbol.replace('$', '').slice(0, 3).toUpperCase())}</span><span class="nm">${esc(t.symbol)}<small>${esc(t.sub)}</small></span><span class="px num">${t.price ? fmtPx(t.price) : ''}</span></button>`).join('') : '<div class="msg">Nothing found</div>';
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
  const my = ++ckSeq; $('#ckOut').classList.add('skel');
  const p = new URLSearchParams({ asset: CK.asset, side: CK.side, leverage: CK.lev, days: CK.days });
  for (const [k, s] of [['entry', '#ckEntry'], ['stop', '#ckStop'], ['target', '#ckTarget']]) if ($(s).value) p.set(k, $(s).value);
  try {
    const r = await api('/api/check?' + p);
    if (my !== ckSeq) return; CK.res = r; renderCheck();
  } catch (e) { if (my === ckSeq) { $('#ckWho').textContent = ckErr(e); } }
  finally { if (my === ckSeq) $('#ckOut').classList.remove('skel'); }
}
const holdText = d => d ? `${d} day${d > 1 ? 's' : ''}` : '10 minutes (demo)';
function renderCheck() {
  const r = CK.res, a = r.asset, L = r.liquidation, eng = a.engine;
  $('#ckQ').value = a.symbol; $('#ckSrc').textContent = eng ? 'engine' : 'open model';
  $('#ckWho').textContent = `${a.name} · ${fmtPx(a.price)} · ${r.side} ${r.leverage}× from ${fmtPx(r.entry)}`;
  $('#ckWhen').textContent = 'by ' + new Date(r.closesAt).toUTCString().slice(5, 22) + ' UTC';
  $('#ckTouch').textContent = pctS(L.touch);
  $('#ckLiq').textContent = fmtPx(L.price); $('#ckLiqD').textContent = `${(L.distance * 100).toFixed(1)}% away`;
  $('#ckSafe').textContent = L.maxLeverage == null ? 'none' : `up to ${L.maxLeverage}×`;
  $('#ckBar').style.width = Math.min(100, L.touch * 100) + '%';
  const f = [
    r.stop ? ['Stop ' + fmtPx(r.stop.price) + ' gets touched', pctS(r.stop.touch)] : null,
    r.target ? ['Target ' + fmtPx(r.target.price) + ' gets touched', pctS(r.target.touch)] : null,
    r.targetFirst != null ? ['Target before stop', pctS(r.targetFirst)] : null,
    r.stopBeforeLiq === false ? ['Your stop sits past liquidation', 'liquidation comes first'] : null,
    ['Held for', holdText(r.days)],
    L.calibration?.coverage80 != null ? ['Honesty of the model', `80% ranges held ${pct(L.calibration.coverage80)} of ${Math.round(L.calibration.n / 1000)}K checks`] : ['Model', eng ? 'Halley engine' : 'open model on CoinGecko onchain history'],
  ].filter(Boolean);
  $('#ckFacts').innerHTML = f.map(([k, v]) => `<div><span>${esc(k)}</span><span class="num">${esc(v)}</span></div>`).join('');
  const c = r.crowd;
  $('#ckCrowd').innerHTML = c ? [
    ['Strength vs the market', `${c.place} of ${c.coins}`],
    ['Open interest', `${usdS(c.oiUsd)} · ${c.oiChange24h >= 0 ? '+' : '−'}${Math.abs(c.oiChange24h * 100).toFixed(1)}% 24h`],
    ['Accounts long per short', c.globalAccountRatio?.toFixed(2)],
    ['Top traders long per short', c.topAccountRatio?.toFixed(2)],
    ['Taker buys per sell', c.takerRatio?.toFixed(2)],
    ['Futures premium to spot', (c.premium * 100).toFixed(3) + '%'],
  ].map(([k, v]) => `<div><span>${esc(k)}</span><span class="num">${esc(v ?? '—')}</span></div>`).join('') : `<div><span>${eng ? 'No futures data right now' : 'Long-tail token: no futures market'}</span><span>—</span></div>`;
  $('#ckTa').innerHTML = r.ta.length ? r.ta.map(s => `<div class="su"><b>${esc(s.figure)}</b> · ${esc(s.tf)} · ${esc(s.side)} · ${esc(s.verdict || '')}
      <span class="h">${s.history?.n ? `On our history (${s.history.n} cases): ${s.history.targetHit != null ? 'target hit ' + pct(s.history.targetHit, 0) + ', stop hit ' + pct(s.history.stopHit, 0) + ', ' : ''}${s.history.expectancyR != null ? (s.history.expectancyR >= 0 ? '+' : '') + s.history.expectancyR.toFixed(2) + 'R a trade' : ''}` : 'Not enough history to judge this figure.'}</span></div>`).join('')
    : `<div class="t3">${eng ? 'No clear setup right now.' : 'Engine coins only.'}</div>`;
  $('#ckInsTxt').textContent = `Pays 1 mUSDC per unit if ${a.symbol} touches ${fmtPx(L.price)} before ${new Date(r.closesAt).toUTCString().slice(5, 22)} UTC. Opens at ${pctS(L.touch)}, the engine's price.`;
  costLine();
}
function costLine() {
  const r = CK.res; if (!r) return;
  const p = Math.max(.01, Math.min(.99, r.liquidation.touch)), cover = Math.max(1, +$('#ckCover').value || 0);
  const cost = Math.max(1, Math.ceil(cover * p / .98 * 1.05 * 100) / 100);
  CK.cost = cost;
  $('#ckCost').textContent = r.liquidation.touch < .01 ? 'Under 1%: insuring this costs more in fees than it is worth.' : `≈ ${cost.toFixed(2)} mUSDC for ${cover} mUSDC of cover · 2% fee · price moves as you buy · devnet test funds`;
  $('#ckInsure').disabled = r.liquidation.touch < .01;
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
  finally { b.disabled = false; b.textContent = 'Insure'; }
});
runCheck();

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
