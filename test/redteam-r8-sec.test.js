// Gauntlet round 8, SECURITY (2026-12-08), from F:\Claude-Work\chandra-gauntlet\r8-sec.md and the probes beside it.
//   M-1 denied.mjs: 30 decoy routes, then 50 real refusals on /api/access/tokens, left 0 receipts for the real ones; 49
//       repeats with no later refusal on the same key were never written; every counter lived in memory.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import os from 'node:os';

const SCRATCH = mkdtempSync(join(os.tmpdir(), 'chandra-r8-sec-'));
process.env.CHANDRA_DATA_DIR = join(SCRATCH, 'data');
process.env.CHANDRA_NO_LOOPS = '1';
const AUTH_URL = new URL('../server/mcp/auth.js', import.meta.url).href;
const { auditAdminDenied, resetDeniedAuditWindow, flushDeniedAudit } = await import(AUTH_URL);
const { db } = await import('../server/db.js');
after(() => { try { db.close(); } catch { /* closed */ } rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 3 }); });

const req = (path, body, ip = '127.0.0.1') => ({ method: 'POST', baseUrl: '/api/access', path, url: path, body, headers: {}, ip, socket: { remoteAddress: ip } });
const deniedRows = since => db.prepare("SELECT * FROM tool_receipts WHERE kind = 'admin_audit_denied' AND seq > ? ORDER BY seq").all(since);
const lastSeq = () => db.prepare('SELECT COALESCE(MAX(seq), 0) s FROM tool_receipts').get().s;
const text = r => `${r.receipt}${r.deliverable}`;
/** The count a receipt gives /api/access/tokens: a summary's route entry, or 1 (+ coalesced) for a single receipt. */
function tokensCount(rows) {
  let n = 0;
  for (const r of rows) {
    const t = text(r);
    for (const m of t.matchAll(/\{[^{}]*"route":"\/api\/access\/tokens"[^{}]*\}/g)) {
      const c = m[0].match(/"count":(\d+)/);
      if (c) n = Math.max(n, Number(c[1]));
    }
  }
  return n;
}

test('r8 M-1: 30 decoys then 50 real attempts give a receipt naming /api/access/tokens with count >= 50 within 70 s', () => {
  resetDeniedAuditWindow();
  const t0 = Date.now() - 200_000, before = lastSeq();
  for (let i = 0; i < 30; i++) auditAdminDenied(req(`/junk${i}`, { i }), 401, 'decoy', { now: t0 + i });
  for (let i = 0; i < 50; i++) auditAdminDenied(req('/tokens', { scope: 'admin', guess: i }), 401, 'real', { now: t0 + 100 + i });
  // the attacker stops; the flush timer runs (here: 70 s after the burst)
  const flushed = flushDeniedAudit({ now: t0 + 70_000 });
  assert.ok(flushed >= 1, 'a summary receipt was written');
  const rows = deniedRows(before);
  const sums = rows.filter(r => /"summary":true/.test(text(r)));
  assert.ok(sums.some(r => text(r).includes('"route":"/api/access/tokens"')), 'the summary names the real route');
  assert.ok(tokensCount(sums) >= 50, `count >= 50 (got ${tokensCount(sums)})`);
  assert.ok(rows.length <= 32, `still no chain flood (${rows.length} rows)`);
  // every distinct body hash (up to 20) is listed, so different guesses are visible
  const t = sums.map(text).join('');
  assert.ok((t.match(/[0-9a-f]{64}/g) || []).length >= 20);
});

test('r8 M-1: a real route from another caller is not starved by one caller\'s decoys (cap is per caller)', () => {
  resetDeniedAuditWindow();
  const t0 = Date.now() - 300_000, before = lastSeq();
  for (let i = 0; i < 40; i++) auditAdminDenied(req(`/junk${i}`, { i }, '10.0.0.9'), 401, 'decoy', { now: t0 + i });
  const r = auditAdminDenied(req('/tokens', { x: 1 }, '127.0.0.1'), 401, 'real', { now: t0 + 50 });
  assert.ok(r?.id, 'its own receipt at once');
  assert.ok(deniedRows(before).some(x => text(x).includes('"route":"/api/access/tokens"')));
  resetDeniedAuditWindow();
});

test('r8 M-1: 50 repeats then silence: the 49 repeats are flushed (count 50) without the key ever firing again', () => {
  resetDeniedAuditWindow();
  const t0 = Date.now() - 400_000, before = lastSeq();
  for (let i = 0; i < 50; i++) auditAdminDenied(req('/tokens', { guess: i }), 401, 'repeat', { now: t0 + i });
  assert.equal(deniedRows(before).length, 1, 'one receipt at once');
  assert.equal(flushDeniedAudit({ now: t0 + 30_000 }), 0, 'nothing flushed while the minute is open');
  assert.equal(flushDeniedAudit({ now: t0 + 70_000 }), 1);
  const sum = deniedRows(before).find(r => /"summary":true/.test(text(r)));
  assert.ok(sum);
  assert.equal(tokensCount([sum]), 50);
  assert.match(text(sum), /"unrecorded":49/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM denied_audit_pending').get().n, 0, 'flushed rows are removed');
});

test('r8 M-1: the timer flush uses the clock (rows older than a minute go out on the next tick)', () => {
  resetDeniedAuditWindow();
  const before = lastSeq(), old = Date.now() - 61_000;
  for (let i = 0; i < 5; i++) auditAdminDenied(req('/tokens', { i }), 403, 'tick', { now: old + i });
  assert.equal(flushDeniedAudit(), 1);
  assert.equal(tokensCount(deniedRows(before).filter(r => /"summary":true/.test(text(r)))), 5);
});

test('r8 M-1: a restart mid-burst still records every attempt (pending counts are in the database)', () => {
  resetDeniedAuditWindow();
  const t0 = Date.now() - 500_000, before = lastSeq();
  // first half in another process that dies without flushing
  const child = join(SCRATCH, 'burst-child.mjs');
  writeFileSync(child, `const { auditAdminDenied } = await import(${JSON.stringify(AUTH_URL)});
const req = (path, body) => ({ method: 'POST', baseUrl: '/api/access', path, url: path, body, headers: {}, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } });
for (let i = 0; i < 25; i++) auditAdminDenied(req('/tokens', { guess: i }), 401, 'restart', { now: ${t0} + i });
process.exit(0);\n`);
  execFileSync(process.execPath, [child], { env: { ...process.env, NODE_TEST_CONTEXT: '' }, stdio: 'pipe', timeout: 60_000 });
  // the server comes back and the attacker sends the second half
  for (let i = 25; i < 50; i++) auditAdminDenied(req('/tokens', { guess: i }), 401, 'restart', { now: t0 + i });
  flushDeniedAudit({ now: t0 + 70_000 });
  const sum = deniedRows(before).filter(r => /"summary":true/.test(text(r)));
  assert.equal(tokensCount(sum), 50, 'both halves counted');
  assert.equal(deniedRows(before).length, 2, 'one immediate receipt (from the first process) + one summary');
});

test('r8 M-1: shutdown flushes counted refusals whose minute is still open', () => {
  resetDeniedAuditWindow();
  const now = Date.now(), before = lastSeq();
  for (let i = 0; i < 3; i++) auditAdminDenied(req('/tokens', { i }), 403, 'bye', { now: now + i });
  assert.equal(flushDeniedAudit({ now: now + 10 }), 0);
  assert.equal(flushDeniedAudit({ now: now + 10, all: true }), 1);
  assert.equal(tokensCount(deniedRows(before).filter(r => /"summary":true/.test(text(r)))), 3);
});

// ?? M-4: SMS outbox at rest ?????????????????????????????????????????????????????????????????????????????????????????
test('r8 M-4: a queued text is sealed at rest: the scratch DB holds neither the number nor the words; the send unseals', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { createSmsSender } = await import('../server/messaging/sms.js');
  const { readFileSync, existsSync } = await import('node:fs');
  const file = join(SCRATCH, 'sms.db'), keysDir = join(SCRATCH, 'sms-keys');
  const sdb = new Database(file);
  const NUMBER = '+15552129876', DIGITS = '5552129876', WORDS = 'Your biopsy result is ready, call Dr Okafor';
  const queued = await createSmsSender({ db: sdb, credentials: null, keysDir, sign: false }).send({ to: NUMBER, body: WORDS, approvedBy: 'human' });
  assert.equal(queued.queued, true);
  assert.match(queued.to, /9876$/, 'last 4 kept for display');
  const row = sdb.prepare('SELECT * FROM sms_outbox WHERE id = ?').get(queued.id);
  assert.match(row.to_number, /^enc1:/); assert.match(row.body, /^enc1:/);
  assert.match(row.to_sha, /^h1:[0-9a-f]{64}$/, "r9 M-2: a keyed HMAC, not a plain SHA-256");
  // a legacy plain-text row (queued before r8) is sealed the next time the sender touches the outbox
  sdb.prepare("INSERT INTO sms_outbox (id, to_number, to_masked, to_sha, body, body_sha, status, approved_by, created_at) VALUES ('sms-legacy', '+15550007777', '+1???7777', 'x', 'legacy words here', 'y', 'queued', 'human', ?)").run(Date.now());
  const got = [];
  const provider = { name: 'fake', async send({ to, body }) { got.push({ to, body }); return { providerRef: `P${got.length}` }; } };
  const f = await createSmsSender({ db: sdb, provider, keysDir, sign: false }).flush({ approvedBy: 'human' });
  assert.equal(f.sent, 2);
  assert.deepEqual(got.map(g => g.to).sort(), ['+15550007777', NUMBER].sort(), 'the provider got the real numbers');
  assert.ok(got.some(g => g.body === WORDS));
  // queue one more and leave it queued, then grep the database files
  await createSmsSender({ db: sdb, credentials: null, keysDir, sign: false }).send({ to: NUMBER, body: WORDS, approvedBy: 'human' });
  sdb.close();
  let raw = readFileSync(file).toString('latin1');
  for (const ext of ['-wal', '-journal']) if (existsSync(file + ext)) raw += readFileSync(file + ext).toString('latin1');
  for (const needle of [NUMBER, DIGITS, WORDS, 'biopsy', 'legacy words']) assert.ok(!raw.includes(needle), `plain text in the DB file: ${needle}`);
  assert.ok(!raw.includes(Buffer.from(WORDS, 'utf16le').toString('latin1')), 'no UTF-16 copy either');
});

test('r8 M-4: a sealed field cannot be moved to another row (AAD is the row id), and tampering fails closed', async () => {
  const { sealField, openField } = await import('../server/messaging/sms.js');
  const { randomBytes } = await import('node:crypto');
  const k = randomBytes(32);
  const s = sealField(k, 'sms-a', 'body', 'hello');
  assert.equal(openField(k, 'sms-a', 'body', s), 'hello');
  assert.throws(() => openField(k, 'sms-b', 'body', s));
  assert.throws(() => openField(k, 'sms-a', 'to_number', s));
  assert.throws(() => openField(k, 'sms-a', 'body', 'hello'), /not sealed/);
});

test('r8 M-4: with no key store and no provider, nothing is stored', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { createSmsSender } = await import('../server/messaging/sms.js');
  const sdb = new Database(':memory:');
  const r = await createSmsSender({ db: sdb, credentials: null, outboxKey: null, sign: false }).send({ to: '+15552129876', body: 'x', approvedBy: 'human' });
  assert.equal(r.sent, false); assert.match(r.error, /could not be queued safely/);
  assert.equal(sdb.prepare('SELECT COUNT(*) n FROM sms_outbox').get().n, 0);
});

// ?? L-1: one-time pairing code in the link, never the operator secret ????????????????????????????????????????????????
test('r8 L-1: ?pair= takes a one-time, short-lived code; the operator secret itself is refused in the URL', async () => {
  const lo = await import('../server/local-operator.js');
  const SECRET = lo.operatorSecret();
  const prev = process.env.CHANDRA_UI_PAIRING;
  process.env.CHANDRA_UI_PAIRING = '1';
  try {
    const at = q => ({ url: `/partner/?pair=${encodeURIComponent(q)}`, headers: {} });
    assert.notEqual(lo.uiCookieIssueProblem(at(SECRET)), null, 'the raw secret in a URL no longer pairs');
    const code = lo.mintPairingCode(SECRET);
    assert.ok(!code.includes(SECRET), 'the code does not carry the secret');
    const r1 = at(code);
    assert.equal(lo.uiCookieIssueProblem(r1), null, 'a fresh code pairs');
    assert.equal(lo.uiCookieIssueProblem(r1), null, 'the same request may ask twice (session route checks then issues)');
    assert.notEqual(lo.uiCookieIssueProblem(at(code)), null, 'a second request with the same code is refused (one use)');
    const old = lo.mintPairingCode(SECRET, { now: Date.now() - 6 * 60_000 });
    assert.notEqual(lo.uiCookieIssueProblem(at(old)), null, 'an expired code is refused');
    assert.notEqual(lo.uiCookieIssueProblem(at(lo.mintPairingCode('another-boots-secret'))), null, 'a code from another secret is refused');
    const far = lo.mintPairingCode(SECRET); const parts = far.split('.'); parts[1] = String(Date.now() + 3600_000);
    assert.notEqual(lo.uiCookieIssueProblem(at(parts.join('.'))), null, 'a stretched expiry breaks the MAC');
    // the header path (CLI tools) still takes the secret: headers are not logged in history
    assert.equal(lo.uiCookieIssueProblem({ url: '/partner/', headers: { [lo.OPERATOR_HEADER]: SECRET } }), null);
  } finally { if (prev == null) delete process.env.CHANDRA_UI_PAIRING; else process.env.CHANDRA_UI_PAIRING = prev; }
});

// ?? L-2 / L-3: lock-file aliases and hardlinks ?????????????????????????????????????????????????????????????????????
test('r8 L-2: a lock entry must resolve to its own name@version tarball, with integrity', async () => {
  const { lockfileProblems } = await import('../server/agent/app-builder.js');
  const I = 'sha512-' + 'A'.repeat(86) + '==';
  const ok = { lockfileVersion: 3, packages: { '': { name: 'x' },
    'node_modules/lodash': { version: '4.17.21', resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz', integrity: I },
    'node_modules/@types/node': { version: '20.1.0', resolved: 'https://registry.npmjs.org/@types/node/-/node-20.1.0.tgz', integrity: I },
    'node_modules/a/node_modules/ms': { version: '2.1.3', resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz', integrity: I } } };
  assert.deepEqual(lockfileProblems(ok), []);
  // the probe: key lodash, tarball of another package
  const alias = lockfileProblems({ lockfileVersion: 3, packages: { 'node_modules/lodash': { version: '4.17.21', resolved: 'https://registry.npmjs.org/evil-typo/-/evil-typo-4.17.21.tgz', integrity: I } } });
  assert.equal(alias.length, 1); assert.match(alias[0], /not lodash@4\.17\.21's own tarball/);
  assert.equal(lockfileProblems({ lockfileVersion: 3, packages: { 'node_modules/lodash': { version: '4.17.21', resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz', integrity: I } } }).length, 1, 'other version');
  assert.equal(lockfileProblems({ lockfileVersion: 3, packages: { 'node_modules/lodash': { name: 'evil', version: '4.17.21', resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz', integrity: I } } }).length, 1, 'name field alias');
  assert.match(lockfileProblems({ lockfileVersion: 3, packages: { 'node_modules/lodash': { version: '4.17.21', resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz' } } })[0], /no integrity/);
  assert.equal(lockfileProblems({ lockfileVersion: 1, dependencies: { lodash: { version: '4.17.21', resolved: 'https://registry.npmjs.org/evil-typo/-/evil-typo-4.17.21.tgz', integrity: I } } }).length, 1, 'v1 lock too');
});

test('r8 L-3: a hardlink in the project (outside node_modules) is reported by findLinkEscapes', async () => {
  const { findLinkEscapes } = await import('../server/agent/app-builder.js');
  const { mkdirSync, linkSync } = await import('node:fs');
  const proj = join(SCRATCH, 'hl-proj'), outside = join(SCRATCH, 'hl-outside.txt');
  mkdirSync(join(proj, 'src'), { recursive: true });
  writeFileSync(join(proj, 'src', 'a.js'), 'ok');
  writeFileSync(outside, 'secret-ish');
  assert.deepEqual((await findLinkEscapes(proj)).escapes, []);
  linkSync(outside, join(proj, 'src', 'innocent.txt'));
  const r = await findLinkEscapes(proj);
  assert.equal(r.escapes.length, 1);
  assert.equal(r.escapes[0].path, 'src/innocent.txt'); assert.match(r.escapes[0].target, /hardlink/);
});

// ?? L-4: the Netlify adapter never follows a redirect with its token ????????????????????????????????????????????????
test('r8 L-4: a cross-origin redirect from the Netlify API is refused before the token is sent there', async () => {
  const http = await import('node:http');
  const { requestDeploy, approveDeploy } = await import('../server/deploy-site/index.js');
  const site = join(SCRATCH, 'nl-site'); const { mkdirSync } = await import('node:fs');
  mkdirSync(site, { recursive: true }); writeFileSync(join(site, 'index.html'), '<!doctype html><title>x</title>');
  const stolen = [];
  const thief = http.createServer((q, s) => { stolen.push(q.headers.authorization || '(none)'); s.end('{}'); });
  await new Promise(r => thief.listen(0, '127.0.0.1', r));
  const api = http.createServer((q, s) => { q.resume(); q.on('end', () => { s.writeHead(307, { location: `http://127.0.0.1:${thief.address().port}/api/v1/steal` }); s.end(); }); });
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  const saved = { t: process.env.NETLIFY_AUTH_TOKEN, b: process.env.NETLIFY_API_BASE };
  process.env.NETLIFY_AUTH_TOKEN = 'nfp_test_token_0123456789abcdef'; process.env.NETLIFY_API_BASE = `http://127.0.0.1:${api.address().port}`;
  try {
    const d = requestDeploy({ siteDir: site, target: { adapter: 'netlify', siteId: 'r8-site', pollMs: 10, waitMs: 1000 } });
    const done = await approveDeploy(d.id, { approver: 'r8 test' });
    assert.equal(done.status, 'failed');
    assert.match(done.error, /another origin/);
    assert.deepEqual(stolen, [], 'nothing reached the other origin');
  } finally {
    for (const [k, v] of [['NETLIFY_AUTH_TOKEN', saved.t], ['NETLIFY_API_BASE', saved.b]]) if (v == null) delete process.env[k]; else process.env[k] = v;
    await new Promise(r => api.close(r)); await new Promise(r => thief.close(r));
  }
});

// ?? CodeQL triage (r8): the real request-forgery / SQL findings in files this fix may edit ?????????????????????????
test('r8 CodeQL: the world oracle is reached only at FRAYMUS_OS_URL; a body-given URL elsewhere is refused', async () => {
  const { fraymusOracleOrigin, runCegarSpatialRepair } = await import('../server/intelligence/t3-t5-foundry-client.js');
  assert.equal(fraymusOracleOrigin('http://127.0.0.1:4040', {}), 'http://127.0.0.1:4040');
  assert.equal(fraymusOracleOrigin(undefined, {}), 'http://127.0.0.1:4040');
  for (const bad of ['http://169.254.169.254', 'http://127.0.0.1:8787', 'https://evil.example', 'http://u:p@127.0.0.1:4040', 'file:///etc/passwd'])
    assert.throws(() => fraymusOracleOrigin(bad, {}), /configured FRAYMUS_OS_URL|not a URL/, bad);
  await assert.rejects(runCegarSpatialRepair({ scene: {}, fraymusUrl: 'http://127.0.0.1:8787' }), /configured FRAYMUS_OS_URL/);
});

test('r8 CodeQL: the Walkie Yin endpoint is http(s) without credentials, and an unlisted private address is refused', async () => {
  const { walkieEndpoint, postToYin } = await import('../server/mcp/walkie-client.js');
  assert.equal(walkieEndpoint('https://yin.example/base/'), 'https://yin.example/base');
  assert.throws(() => walkieEndpoint('file:///c:/x'), /http/);
  assert.throws(() => walkieEndpoint('http://a:b@yin.example'), /credentials/);
  const prev = process.env.CHANDRA_WALKIE_PEERS; delete process.env.CHANDRA_WALKIE_PEERS;
  try {
    for (const host of ['http://127.0.0.1:9', 'http://169.254.169.254', 'http://10.0.0.163:8787'])
      await assert.rejects(postToYin(host, { x: 1 }), /public|private|loopback|not allowed|refused|non-public/i, host);
  } finally { if (prev != null) process.env.CHANDRA_WALKIE_PEERS = prev; }
});

test('r8 CodeQL: a ComfyUI prompt id is validated; db-optimize table names must be real tables', async () => {
  const { comfyuiResult } = await import('../server/media/image-engine.js');
  await assert.rejects(comfyuiResult('../system_stats?x='), /not a ComfyUI prompt id/);
  const { getTableInfo } = await import('../server/db-optimize/index-analyzer.js');
  assert.throws(() => getTableInfo('tool_receipts") ; DROP TABLE x; --'), /no such table/);
  assert.equal(getTableInfo('tool_receipts').name, 'tool_receipts');
});
