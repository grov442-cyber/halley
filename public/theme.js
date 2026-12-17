// shared by the side pages (/mcp, /judge): the theme the visitor picked on the site, and the switch
(function () {
  var d = document.documentElement, q = new URLSearchParams(location.search).get('theme');
  d.dataset.theme = q || localStorage.getItem('halley-theme') || 'dark';
  document.addEventListener('DOMContentLoaded', function () {
    var b = document.getElementById('theme'); if (!b) return;
    b.addEventListener('click', function () {
      var t = d.dataset.theme === 'dark' ? 'light' : 'dark';
      d.dataset.theme = t; localStorage.setItem('halley-theme', t);
      var m = document.querySelector('meta[name=theme-color]'); if (m) m.content = t === 'dark' ? '#111114' : '#F2F2EF';
    });
  });
})();
