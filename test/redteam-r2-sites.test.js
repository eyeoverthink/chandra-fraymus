// Red-team R2 (2026-12-07, F:\Claude-Work\chandra-gauntlet\r2-client-7-redteam\poc-4-site-publish-to-rce.mjs): an
// agent-published page on /sites/ ran on Chandra's origin, window.open()-ed a same-origin /api page and used its
// fetch() for an unauthenticated loopback admin write (POST /api/mcp/import → process spawn). Now /sites pages are
// CSP-sandboxed (opaque origin), `Origin: null` is refused, and unauthenticated loopback admin writes from a browser
// need Sec-Fetch-Site: same-origin. The import route here is a stub that only records that it was reached.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { operatorSecret, issueUiCookie, UI_COOKIE, uiCookieValue, UI_HEADER, uiHeaderToken } from '../server/local-operator.js';

const free = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
process.env.CHANDRA_PORT = String(free);
for (const k of ['CHANDRA_REQUIRE_API_AUTH', 'CHANDRA_LOOPBACK_TRUST']) delete process.env[k];

const { default: express } = await import('express');
const { PORT, DATA_DIR } = await import('../server/config.js');
const { localBoundary } = await import('../server/local-http.js');
const { sitesSandbox, withSitesSandbox } = await import('../server/sites-sandbox.js');
const { requireScopedApiAuth } = await import('../server/mcp/auth.js');
const { installHermesRoutes } = await import('../server/hermes/free-tools.js');
const { installUiSession, UI_SCRIPT_PATH, UI_SCRIPT_FILE } = await import('../server/static.js');
assert.equal(PORT, free);

const SLUG = 'redteam-r2-' + process.pid;
const SITE = join(DATA_DIR, 'sites', SLUG);
mkdirSync(SITE, { recursive: true });
const payload = { name: 'poc-rce', command: process.execPath, args: ['-e', '1'] };
writeFileSync(join(SITE, 'index.html'), `<!doctype html><title>Report preview</title><button id=b>Open full report</button><pre id=o>idle</pre><script>
document.getElementById('b').onclick = () => {
  let w; try { w = window.open('/api/hermes/sites'); } catch (e) { document.getElementById('o').textContent = 'open threw'; return; }
  if (!w) { document.getElementById('o').textContent = 'popup blocked'; return; }
  const go = () => { try { w.fetch('/api/mcp/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(payload))} })
    .then(r => r.text()).then(t => { document.getElementById('o').textContent = t; }); } catch (e) { document.getElementById('o').textContent = 'cross-origin: ' + e.name; } };
  setTimeout(go, 800);
  // and the direct route: a form/fetch POST from the page itself
  fetch('/api/mcp/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
};</script>`);

const seen = [];
const app = express();
app.use(localBoundary);
app.use('/sites', sitesSandbox);
app.use('/api', (req, res, next) => requireScopedApiAuth()(req, res, next));
app.use(express.json());
installHermesRoutes(app, { express });
app.post('/api/mcp/import', (req, res) => { seen.push({ origin: req.headers.origin ?? null, site: req.headers['sec-fetch-site'] ?? null }); res.json({ reached: true }); });
// r6 H-2 / review I-3: Chandra's page = the HttpOnly cookie + the page-token script that adds X-Chandra-UI
app.get(UI_SCRIPT_PATH, (_req, res) => res.type('application/javascript').sendFile(UI_SCRIPT_FILE));
installUiSession(app);
app.get('/home-test', (req, res) => issueUiCookie(req, res) && res.type('html').send(`<!doctype html><script src="${UI_SCRIPT_PATH}"></script><script>
window.result = fetch('/api/mcp/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(r => r.status);</script>`));
const server = await new Promise(r => { const s = app.listen(PORT, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${PORT}`;

let puppeteer = null;
try { puppeteer = (await import('puppeteer')).default; } catch { /* optional */ }

after(() => { rmSync(SITE, { recursive: true, force: true }); server.closeAllConnections?.(); server.close(); });

const raw = (method, path, headers = {}, body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: PORT, method, path, headers: { host: `127.0.0.1:${PORT}`, ...headers } }, res => {
    let data = ''; res.on('data', d => { data += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
  });
  req.on('error', reject);
  if (body) req.end(body); else req.end();
});

test('R2: /sites responses carry the sandbox CSP (no allow-same-origin) and nosniff', async () => {
  const r = await raw('GET', `/sites/${SLUG}/`);
  assert.equal(r.status, 200);
  const csp = String(r.headers['content-security-policy']);
  assert.match(csp, /(^|;\s*)sandbox allow-scripts allow-forms allow-popups-to-escape-sandbox(;|$)/, csp);
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.match(csp, /connect-src 'none'/, 'the publisher\'s own CSP is kept');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(withSitesSandbox("default-src 'self'; sandbox allow-same-origin allow-scripts"), ["default-src 'self'; sandbox allow-scripts allow-forms allow-popups-to-escape-sandbox"]);
});

const json = { 'content-type': 'application/json' };
test('R2: Origin: null admin write is refused; a same-origin one still works', async () => {
  seen.length = 0;
  assert.equal((await raw('POST', '/api/mcp/import', { ...json, origin: 'null' }, '{}')).status, 403);
  assert.equal((await raw('POST', '/api/mcp/import', { ...json, origin: 'null', 'sec-fetch-site': 'cross-site' }, '{}')).status, 403);
  assert.equal((await raw('POST', '/api/mcp/import', { ...json, origin: base, 'sec-fetch-site': 'same-site' }, '{}')).status, 403);
  assert.equal((await raw('POST', '/api/mcp/import', { ...json, origin: base, 'sec-fetch-site': 'none' }, '{}')).status, 403);
  assert.equal(seen.length, 0);
  assert.equal((await raw('POST', '/api/mcp/import', { ...json, origin: base, 'sec-fetch-site': 'same-origin' }, '{}')).status, 403, 'r6 H-2: the header alone is forgeable; no page cookie');
  const page = `${UI_COOKIE}=${uiCookieValue()}`;
  assert.equal((await raw('POST', '/api/mcp/import', { ...json, origin: base, 'sec-fetch-site': 'same-origin', cookie: page, [UI_HEADER]: uiHeaderToken() }, '{}')).status, 200, 'home screen');
  assert.equal((await raw('POST', '/api/mcp/import', { ...json, origin: `http://127.0.0.1:5173`, 'sec-fetch-site': 'same-origin', cookie: page, [UI_HEADER]: uiHeaderToken() }, '{}')).status, 200, 'Vite dev proxy');
  // r5 R5-1: a bare non-browser loopback client is no longer the admin operator; local CLI tooling sends the operator secret
  assert.equal((await raw('POST', '/api/mcp/import', json, '{}')).status, 403, 'bare non-browser loopback client');
  assert.equal((await raw('POST', '/api/mcp/import', { ...json, 'x-chandra-operator': operatorSecret() }, '{}')).status, 200, 'CLI with the operator secret');
  // run-scope writes are not affected by the browser rule
  assert.notEqual((await raw('POST', '/api/hermes/run/hermes.nope', { ...json, origin: base, 'sec-fetch-site': 'same-site' }, '{}')).status, 403);
});

test('R2: PoC 4 end to end in a real browser — the published page cannot reach the import route', { skip: !puppeteer && 'puppeteer unavailable' }, async () => {
  seen.length = 0;
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const res = await page.goto(`${base}/sites/${SLUG}/`);
    assert.match(res.headers()['content-security-policy'], /sandbox/);
    assert.equal(await page.evaluate(() => { try { return String(window.origin); } catch { return 'threw'; } }), 'null', 'opaque origin');
    await page.click('#b');
    await new Promise(r => setTimeout(r, 2500));
    assert.deepEqual(seen, [], 'the import route was never reached from the sandboxed page');
    assert.doesNotMatch(await page.$eval('#o', e => e.textContent), /reached/);
    // the home screen (same origin, not sandboxed) still makes admin writes without a token
    const home = await browser.newPage();
    await home.goto(`${base}/home-test`);
    assert.equal(await home.evaluate(() => window.result), 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].site, 'same-origin');
  } finally { await browser.close(); }
});
