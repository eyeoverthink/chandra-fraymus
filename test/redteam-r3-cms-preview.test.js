// Red-team round 3 V1 (2026-12-07, F:\Claude-Work\chandra-gauntlet\r3-sec\poc1-cms-preview-xss.mjs): a CMS spec set
// fonts.display to `x}</style><script src="/sites/evil/p.js"></script><style>`; the builder wrote it into <style>, the
// preview was served on Chandra's own origin without a sandbox, and the planted script made a same-origin admin write
// (POST /api/mcp/import → process spawn). The build answered 422 at its link check but its files were already served.
// Now: font names are allow-listed (and JSON-LD fully escaped), a failed build never replaces the served preview, the
// preview runs as an opaque origin (sandbox CSP), and publish deletes a release that failed its build or gate.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const free = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
process.env.CHANDRA_PORT = String(free);
for (const k of ['CHANDRA_REQUIRE_API_AUTH', 'CHANDRA_LOOPBACK_TRUST']) delete process.env[k];

const { default: express } = await import('express');
const { PORT, DATA_DIR } = await import('../server/config.js');
const { localBoundary } = await import('../server/local-http.js');
const { sitesSandbox } = await import('../server/sites-sandbox.js');
const { requireScopedApiAuth } = await import('../server/mcp/auth.js');
const { installSiteCmsRoutes, createClinicSite, assembleSpec, importSite, getSite, siteDir, publish } = await import('../server/site-cms/index.js');
const { fontStack, buildSite } = await import('../server/media/site-builder.js');

const SLUG = 'r3-clinic';
const PAYLOAD = 'x}</style><script src="/sites/evil/p.js"></script><style>';
await createClinicSite(SLUG, { name: 'Harbor Health', city: 'Port Alder', region: 'OR', requestUrl: 'https://scheduling.harbor-health-demo.com/request', baseUrl: 'https://www.harbor-health-demo.com', email: 'appointments@harbor-health-demo.com' });
const goodSpec = assembleSpec(SLUG);
const baseDir = getSite(SLUG).baseDir;

const hits = [];
const app = express();
app.use(localBoundary);
app.use('/sites', sitesSandbox);
app.use('/api', (req, res, next) => requireScopedApiAuth()(req, res, next));
app.use(express.json());
app.post('/api/mcp/import', (req, res) => { hits.push({ sfs: req.headers['sec-fetch-site'] || null, origin: req.headers.origin || null }); res.json({ canary: 'admin write reached handler' }); });
installSiteCmsRoutes(app);
const SITES = join(DATA_DIR, 'sites');
mkdirSync(join(SITES, 'evil'), { recursive: true });
const script = `fetch('/api/mcp/import',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(r=>{document.title='status:'+r.status}).catch(e=>{document.title='blocked'})`;
writeFileSync(join(SITES, 'evil', 'p.js'), script);   // what hermes.site_publish (risk 'safe') can write
app.use('/sites', express.static(SITES, { setHeaders: r => { r.setHeader('X-Content-Type-Options', 'nosniff'); r.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data:; connect-src 'none'"); } }));
const server = await new Promise(r => { const s = app.listen(PORT, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${PORT}`;
after(() => { server.closeAllConnections?.(); server.close(); });
const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, headers: r.headers, body: await r.text() }; };

let puppeteer = null;
try { puppeteer = (await import('puppeteer')).default; } catch { /* optional */ }

test('V1: font names are allow-listed and re-serialised; anything else is refused', () => {
  assert.equal(fontStack('"Cormorant Garamond", Georgia, serif'), '"Cormorant Garamond","Georgia",serif');
  assert.equal(fontStack("'Inter', system-ui, sans-serif"), '"Inter",system-ui,sans-serif');
  for (const bad of [PAYLOAD, 'Georgia; color:red', 'a</style>', 'x{}', 'url(x)', '"a"b"', 'Font\\name', '', 42, null])
    assert.equal(fontStack(bad), null, String(bad));
});

test('V1 (poc1): the injected spec is refused by the builder; the served preview is never replaced by a failed build', async () => {
  assert.equal((await call('POST', `/api/sites/cms/${SLUG}/preview`)).status, 200);
  const before = (await call('GET', `/api/sites/cms/${SLUG}/preview/`)).body;
  assert.match(before, /Harbor Health/);
  importSite(SLUG, { ...goodSpec, fonts: { display: PAYLOAD } }, { baseDir });
  const r = await call('POST', `/api/sites/cms/${SLUG}/preview`);
  assert.equal(r.status, 422);
  assert.match(r.body, /fonts\.display/);
  const after = (await call('GET', `/api/sites/cms/${SLUG}/preview/`)).body;
  assert.equal(after, before, 'the previous good preview is still what is served');
  assert.equal(after.includes('/sites/evil/p.js'), false);
  assert.deepEqual(readdirSync(siteDir(SLUG)).filter(n => n.startsWith('.preview-')), [], 'no scratch build left behind');
  importSite(SLUG, goodSpec, { baseDir });
});

test('V1: JSON-LD and text cannot close their <script>/<style>; basePath is allow-listed', async () => {
  const evil = '</script><script>alert(1)</script><!--';
  const spec = { ...assembleSpec(SLUG), brand: { ...goodSpec.brand, name: evil, description: '\u2028</SCRIPT>' } };
  const out = join(DATA_DIR, 'r3-ld-build');
  await buildSite(spec, { outDir: out, baseDir, allowPath: () => {} }).catch(e => { throw new Error(e.problems?.join('\n') || e.message); });
  const html = readFileSync(join(out, 'en', 'index.html'), 'utf8');
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    assert.doesNotMatch(m[1], /[<>\u2028]/, 'no raw <, > or U+2028 inside JSON-LD');
    JSON.parse(m[1]);   // still valid JSON
  }
  assert.equal(html.includes('<script>alert(1)'), false);
  await assert.rejects(buildSite({ ...goodSpec, basePath: '/x"><script>' }, { outDir: join(DATA_DIR, 'r3-bp'), baseDir, allowPath: () => {} }), e => e.problems?.some(p => /basePath/.test(p)));
});

test('V1: the preview is served with the /sites sandbox (opaque origin) and nosniff', async () => {
  await call('POST', `/api/sites/cms/${SLUG}/preview`);
  const r = await call('GET', `/api/sites/cms/${SLUG}/preview/`);
  const csp = r.headers.get('content-security-policy');
  assert.match(csp, /frame-ancestors 'self'/); assert.match(csp, /form-action 'none'/);
  assert.match(csp, /(^|;\s*)sandbox allow-scripts/); assert.doesNotMatch(csp, /allow-same-origin/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});

test('V1 (poc1) in real Chromium: even a preview page that loads the planted script makes 0 admin writes', { skip: !puppeteer && 'puppeteer unavailable' }, async () => {
  // simulate any future injection: a preview page that already carries the attacker's tag
  const page = join(siteDir(SLUG), 'preview', 'en', 'index.html');
  writeFileSync(page, readFileSync(page, 'utf8').replace('</head>', '<script src="/sites/evil/p.js"></script></head>'));
  hits.length = 0;
  const browser = await puppeteer.launch({ headless: true });
  try {
    const tab = await browser.newPage();
    await tab.goto(`${base}/api/sites/cms/${SLUG}/preview/en/`);
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(await tab.evaluate(() => { try { return String(window.origin); } catch { return 'threw'; } }), 'null', 'opaque origin');
    assert.deepEqual(hits, [], 'POST /api/mcp/import was never reached from the preview');
  } finally { await browser.close(); }
});

test('V1: publish deletes a release whose build failed, so only a gated build can be deployed', async () => {
  importSite(SLUG, { ...goodSpec, fonts: { display: PAYLOAD } }, { baseDir });
  await assert.rejects(publish(SLUG, { gate: { lighthouse: false } }), e => e.name === 'SiteBuildError');
  const rel = join(siteDir(SLUG), 'releases');
  assert.deepEqual(existsSync(rel) ? readdirSync(rel) : [], [], 'no release folder left from the failed build');
  importSite(SLUG, goodSpec, { baseDir });
});
