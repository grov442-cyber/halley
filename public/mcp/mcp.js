// tabs for the connection examples (no inline scripts: the page may run under a strict CSP)
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
  document.querySelectorAll('pre[data-p]').forEach(p => { p.hidden = p.dataset.p !== b.dataset.t; });
}));
