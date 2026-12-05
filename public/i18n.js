/* Halley in other languages. The page is written in English; this layer rewrites what the reader sees, sentence by
   sentence, from a dictionary (window.I18N, served by /i18n/<lang>.js). A sentence keeps its inline markup: in a key,
   <0>, <1>… stand for the inline elements of the sentence in order (their own text is translated on its own), and {0},
   {1}… for any run of text (numbers, names), which the translation can move. Everything the app renders later is
   caught by a MutationObserver before it is painted. Nothing here changes what the page does, only what it says. */
(function () {
  var D = window.I18N, H = document.documentElement;
  if (!D) { H.classList.remove('i18n-wait'); return; }
  var INLINE = { B: 1, I: 1, EM: 1, STRONG: 1, A: 1, SPAN: 1, SMALL: 1, CODE: 1, BR: 1, SUP: 1, SUB: 1, ABBR: 1, TIME: 1, U: 1, MARK: 1, KBD: 1 };
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEXTAREA: 1, svg: 1 };
  var ATTRS = ['placeholder', 'title', 'aria-label', 'alt', 'data-tip'];
  var exact = new Map(), pats = [], cache = new Map(), miss = window.__i18nMiss = new Set();
  var collect = (function () { try { return localStorage.getItem('i18nCollect') === '1'; } catch (e) { return false; } })();
  var norm = function (s) { return s.replace(/\s+/g, ' ').trim(); };
  var esc = function (s) { return s.replace(/[.*+?^$()|[\]\\]/g, '\\$&'); };
  for (var k in D) {
    if (!Object.prototype.hasOwnProperty.call(D, k)) continue;
    var key = norm(k);
    if (/\{\d+\}/.test(key)) {
      var order = [], src = '^' + key.split(/(\{\d+\})/).map(function (part) {
        var m = /^\{(\d+)\}$/.exec(part);
        if (m) { order.push(+m[1]); return '(.+?)'; }
        return esc(part).replace(/<(\d+)>/g, '<$1>').replace(/\{/g, '\\{').replace(/\}/g, '\\}');
      }).join('') + '$';
      pats.push({ re: new RegExp(src), order: order, to: D[k], lit: key.replace(/\{\d+\}/g, '').length });
    } else exact.set(key, D[k]);
  }
  pats.sort(function (a, b) { return b.lit - a.lit; });   // the most specific pattern wins
  var letters = /[A-Za-z]{2}/;
  // dates the app writes in English ("7 Dec 07:43", "12 Dec 2026"): the month names come from the dictionary
  var MON = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' '), mon = (D.__months || '').split('|');
  var dateRe = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),? )?\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(?: \d{4})?(?:,? \d{2}:\d{2}(?::\d{2})?)?(?: UTC)?$/;
  function plural(v, f) {
    var n = Math.abs(parseFloat(String(v).replace(/[^\d.-]/g, '')));
    if (!isFinite(n) || f.length < 3) return f[f.length - 1] || '';
    if (n % 1) return f[1];                                   // 1.5 дня: fractions take the "few" form
    var a = n % 10, b = n % 100;
    return a === 1 && b !== 11 ? f[0] : a >= 2 && a <= 4 && (b < 12 || b > 14) ? f[1] : f[2];
  }
  function tr(s, d) {
    d = d || 0;
    var n = norm(s);
    if (!n || !/[A-Za-z]/.test(n)) return null;   // "4h" has one letter and still needs a translation
    if (cache.has(n)) return cache.get(n);
    var out = exact.has(n) ? exact.get(n) : null;
    if (out == null) for (var i = 0; i < pats.length; i++) {
      var m = pats[i].re.exec(n);
      if (!m) continue;
      // a captured run may itself be a phrase ("next results 5 Dec"): translate it too, a few levels deep at most
      var vals = {}; pats[i].order.forEach(function (idx, j) { var v = m[j + 1], t = d < 3 ? tr(v, d + 1) : null; vals[idx] = t != null ? (/^\s/.test(v) ? ' ' : '') + t + (/\s$/.test(v) ? ' ' : '') : v; });
      // {0:день|дні|днів}: the word for the number in capture 0 (one, few, many)
      out = pats[i].to.replace(/\{(\d+):([^}]*)\}/g, function (_, d, f) { return plural(m[pats[i].order.indexOf(+d) + 1], f.split('|')); })
        .replace(/\{(\d+)\}/g, function (_, d) { return vals[d] != null ? vals[d] : ''; });
      break;
    }
    if (out == null && mon.length === 12 && dateRe.test(n)) out = n.replace(/^(?:\w{3},? )/, '').replace(/ (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/, function (_, m) { return ' ' + mon[MON.indexOf(m)]; });
    if (out == null && collect && !/^[\w.@:/-]+$/.test(n) && !/[\u0400-\u04ff]/.test(n)) miss.add(n);   // already in the reader's language
    cache.set(n, out);
    return out;
  }
  function textNode(t) {
    var v = t.nodeValue, o = tr(v);
    if (o == null || o === norm(v)) return;
    var lead = /^\s*/.exec(v)[0], tail = /\s*$/.exec(v)[0];
    t.nodeValue = (lead ? ' ' : '') + o + (tail && v.trim() ? ' ' : '');
  }
  function attrs(el) {
    for (var i = 0; i < ATTRS.length; i++) {
      var a = el.getAttribute && el.getAttribute(ATTRS[i]);
      if (a) { var o = tr(a); if (o != null) el.setAttribute(ATTRS[i], o); }
    }
  }
  // a sentence made of text and inline elements is translated whole, so the words can move around the markup
  function sentence(el) {
    var kids = el.childNodes, parts = [], els = [], hasText = false;
    for (var i = 0; i < kids.length; i++) {
      var c = kids[i];
      if (c.nodeType === 3) { parts.push(c.nodeValue); if (letters.test(c.nodeValue)) hasText = true; }
      else if (c.nodeType === 1 && INLINE[c.tagName]) { parts.push('<' + els.length + '>'); els.push(c); }
      else if (c.nodeType === 8) continue;
      else return false;
    }
    if (!els.length || !hasText) return false;
    var o = tr(parts.join(''));
    if (o == null) return false;
    var frag = document.createDocumentFragment(), bits = o.split(/<(\d+)>/), used = {};
    for (var j = 0; j < bits.length; j++) {
      if (j % 2) { var e = els[+bits[j]]; if (e && !used[bits[j]]) { frag.appendChild(e); used[bits[j]] = 1; } }
      else if (bits[j]) frag.appendChild(document.createTextNode(bits[j]));
    }
    while (el.firstChild) el.removeChild(el.firstChild);
    el.appendChild(frag);
    for (var x = 0; x < els.length; x++) walk(els[x]);
    return true;
  }
  function walk(n) {
    if (n.nodeType === 3) { if (n.parentNode && !SKIP[n.parentNode.nodeName]) textNode(n); return; }
    if (n.nodeType !== 1 || SKIP[n.nodeName] || n.getAttribute('translate') === 'no') return;
    attrs(n);
    if (sentence(n)) return;
    var c = n.firstChild;
    while (c) { var next = c.nextSibling; walk(c); c = next; }
  }
  var busy = false;
  var mo = new MutationObserver(function (list) {
    if (busy) return; busy = true;
    try {
      for (var i = 0; i < list.length; i++) {
        var m = list[i];
        if (m.type === 'childList') {
          if (!m.addedNodes.length) continue;
          // new children may complete a sentence with their siblings: try the parent as a whole first
          var p = m.target;
          if (p.nodeType === 1 && !SKIP[p.nodeName] && p.isConnected && sentence(p)) continue;
          for (var j = 0; j < m.addedNodes.length; j++) walk(m.addedNodes[j]);
        } else if (m.type === 'characterData') { if (m.target.parentNode && !SKIP[m.target.parentNode.nodeName]) textNode(m.target); }
        else if (m.type === 'attributes') { var o = tr(m.target.getAttribute(m.attributeName) || ''); if (o != null) m.target.setAttribute(m.attributeName, o); }
      }
    } finally { mo.takeRecords(); busy = false; }
  });
  function start() {
    walk(document.head.querySelector('title') || document.head);
    walk(document.body);
    mo.observe(H, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    H.classList.remove('i18n-wait');
  }
  window.t = function (s) { var o = tr(s); return o == null ? s : o; };   // for strings the app shows outside the DOM
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
  setTimeout(function () { H.classList.remove('i18n-wait'); }, 2500);   // never leave the page hidden
})();
