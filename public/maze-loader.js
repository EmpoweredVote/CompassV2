// Maze usability-survey loader. Kept in a file, not inline in index.html, so the compass's
// Content-Security-Policy can forbid inline scripts (security audit 2026-12, F6-03).
(function (m, a, z, e) {
  var s, t, u, v;
  try {
    t = m.sessionStorage.getItem('maze-us');
  } catch { /* storage unavailable: carry on without it */ }

  if (!t) {
    t = new Date().getTime();
    try {
      m.sessionStorage.setItem('maze-us', t);
    } catch { /* storage unavailable: carry on without it */ }
  }

  u = document.currentScript || (function () {
    var w = document.getElementsByTagName('script');
    return w[w.length - 1];
  })();
  v = u && u.nonce;

  s = a.createElement('script');
  s.src = z + '?apiKey=' + e;
  s.async = true;
  if (v) s.setAttribute('nonce', v);
  a.getElementsByTagName('head')[0].appendChild(s);
  m.mazeUniversalSnippetApiKey = e;
})(window, document, 'https://snippet.maze.co/maze-universal-loader.js', '9e51b4ab-973b-464c-9b7d-fc9bf7153d90');
