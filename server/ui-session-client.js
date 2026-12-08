// Served to the browser at /partner/__chandra-ui.js (server/static.js) — NOT imported by the server.
// Gauntlet r6 review I-3: Chandra's page holds the X-Chandra-UI token and sends it on its own /api requests. The
// HttpOnly chandra_ui cookie is sent to every port on 127.0.0.1, so it alone does not identify Chandra's page; this token
// lives in origin-scoped storage (localStorage is per scheme+host+PORT) and is only ever handed out in a JSON body read
// by same-origin script (/api/ui/session) or in the pairing redirect's URL fragment (never sent to a server).
// A classic script, loaded before the app's module bundle, so the wrapper is in place before the app's first fetch.
(function () {
  'use strict';
  var KEY = 'chandra-ui-token';
  var HEADER = 'X-Chandra-UI';
  var token = null;
  try {
    var m = /(?:^#|&)chandra-ui=([^&]+)/.exec(location.hash || '');
    if (m) {
      token = decodeURIComponent(m[1]);
      try { localStorage.setItem(KEY, token); } catch (e) { /* storage blocked: keep it in memory */ }
      history.replaceState(null, '', location.pathname + location.search);
    }
  } catch (e) { /* no fragment */ }
  if (!token) { try { token = localStorage.getItem(KEY); } catch (e) { token = null; } }
  var origFetch = window.fetch.bind(window);
  // a fresh token each page load (it changes when the server restarts); with pairing on this is refused and the paired
  // token from the fragment / storage is kept
  var ready = origFetch('/api/ui/session', { credentials: 'same-origin', cache: 'no-store' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (j) { if (j && j.uiToken) { token = j.uiToken; try { localStorage.setItem(KEY, token); } catch (e) { /* memory only */ } } })
    .catch(function () { /* offline or refused: keep what we have */ });
  window.fetch = function (input, init) {
    var url;
    try { url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url, location.href); }
    catch (e) { return origFetch(input, init); }
    if (url.origin !== location.origin || url.pathname.indexOf('/api/') !== 0) return origFetch(input, init);
    return ready.then(function () {
      if (!token) return origFetch(input, init);
      var headers = new Headers((init && init.headers) || (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined));
      if (!headers.has(HEADER)) headers.set(HEADER, token);
      return origFetch(input, Object.assign({}, init || {}, { headers: headers }));
    });
  };
})();
