// Cover ladder: the shared touch markets Halley opens each day for SOL, BTC and ETH. A tap opens the market view.
(function () {
  const box = document.getElementById('ladderRows'); if (!box) return;
  const at = document.getElementById('ladderAt');
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmtPx = v => !Number.isFinite(v) ? '—' : v >= 1000 ? '$' + Math.round(v).toLocaleString('en') : v >= 100 ? '$' + v.toFixed(1) : v >= 1 ? '$' + v.toFixed(2) : '$' + v.toPrecision(3);
  const pct = p => (p * 100).toFixed(1) + '%';
  const STEPS = [-0.15, -0.10, -0.05, 0.05, 0.10, 0.15];
  const css = document.createElement('style');
  css.textContent = `#ladderRows td.lr{cursor:pointer;text-align:right}#ladderRows td.lr:hover{background:var(--bg-3)}
#ladderRows td.lr b{display:block;font-weight:500}#ladderRows td.lr small{color:var(--ink-3)}#ladderRows td.lr.hit b{color:var(--ink-3)}`;
  document.head.appendChild(css);
  const open = pda => typeof window.openMarketView === 'function' ? window.openMarketView(pda) : location.assign('/m/' + pda);
  const cell = r => {
    if (!r) return '<td class="r t3">—</td>';
    const p = r.crowd != null ? r.crowd : r.fair;
    return `<td class="lr num${r.touchedAt ? ' hit' : ''}" data-pda="${esc(r.pda)}" title="${esc(r.question)}" tabindex="0"><b>${fmtPx(r.strike)}</b><small>${r.touchedAt ? 'touched' : pct(p)}</small></td>`;
  };
  async function load() {
    try {
      const r = await fetch('/api/ladder', { credentials: 'same-origin' }); const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'error');
      if (!j.coins.length) { box.innerHTML = '<tr><td colspan="7" class="t3">Today\'s ladder is being opened. Check back in a few minutes.</td></tr>'; if (at) at.textContent = ''; return; }
      if (at) { const e = new Date(j.endAt); at.textContent = 'closes ' + e.getUTCDate() + ' ' + e.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' }) + ' 16:00 UTC'; }
      box.innerHTML = j.coins.map(c => {
        const pick = s => c.rungs.find(r => (s < 0 ? r.dir === 'below' : r.dir === 'above') && Math.abs(r.distance - s) < 0.01);
        return `<tr><td><b>${esc(c.symbol)}</b> <span class="t3 num">${fmtPx(c.price)}</span></td>${STEPS.map(s => cell(pick(s))).join('')}</tr>`;
      }).join('');
      box.querySelectorAll('td[data-pda]').forEach(t => { t.onclick = () => open(t.dataset.pda); t.onkeydown = e => { if (e.key === 'Enter') open(t.dataset.pda); }; });
    } catch (e) { box.innerHTML = '<tr><td colspan="7" class="t3">The ladder is not available right now.</td></tr>'; }
  }
  load();
  setInterval(() => { if (!document.hidden && box.offsetParent) load(); }, 60e3);
})();
