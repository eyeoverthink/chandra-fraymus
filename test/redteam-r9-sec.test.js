// Gauntlet round 9, SECURITY (2026-12-08), from F:\Claude-Work\chandra-gauntlet\r9-sec.md and its probes (r9-sec/probes*.mjs).
//   M-1 P1: two refused admin writes with different bodies, through the real middleware order (auth before express.json),
//       both left sha256("null") = 74234e98… in the receipt and the pending row.
//   M-2 P2: the SMS outbox's to_sha was a plain SHA-256 beside the masked number; +14155550123 fell in 415k tries.
//   L-1 P3: a lock entry { name: 'evil-typo', version } with no `resolved` passed lockfileProblems().
//   L-2 P6: CHANDRA_APPROVAL_TTL_OPTOUT=support.refund made a refund approval never expire.
//   L-3 P7: a relay caller picked 'interactive' (top priority, never deferred) for itself.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';

const SCRATCH = mkdtempSync(join(os.tmpdir(), 'chandra-r9-sec-'));
process.env.CHANDRA_DATA_DIR = join(SCRATCH, 'data');
process.env.CHANDRA_NO_LOOPS = '1';
const auth = await import('../server/mcp/auth.js');
const { db } = await import('../server/db.js');
const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces(db);
const { default: express } = await import('express');
after(() => { try { db.close(); } catch { /* closed */ } rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 3 }); });

const sha = s => createHash('sha256').update(s).digest('hex');
const NULL_HASH = sha('null');

// ── M-1 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
async function serve() {
  const app = express();
  app.use('/api', (req, res, next) => auth.requireScopedApiAuth()(req, res, next));   // the order of server/app.js
  app.use(express.json({ limit: '1mb' }));
  app.post('/api/access/tokens', (req, res) => res.json({ got: req.body }));
  app.post('/api/r9/echo', (req, res) => res.json({ got: req.body }));             // a run-scope write: open on loopback
  const srv = app.listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(r => { srv.close(r); srv.closeAllConnections?.(); }) };
}
const deniedSince = seq => db.prepare("SELECT receipt || deliverable AS receipt FROM tool_receipts WHERE kind = 'admin_audit_denied' AND seq > ? ORDER BY seq").all(seq);
const lastSeq = () => db.prepare('SELECT COALESCE(MAX(seq), 0) s FROM tool_receipts').get().s;

test('r9 M-1: app.js still mounts the /api auth gate before express.json (the order this fix is for)', () => {
  const src = readFileSync(new URL('../server/app.js', import.meta.url), 'utf8');
  assert.ok(src.indexOf('requireScopedApiAuth()(req, res, next)') < src.indexOf("app.use(express.json({ limit: '1mb' }))"));
});

test('r9 M-1: two refused admin writes with different bodies record two different raw-body hashes, neither sha256("null")', async () => {
  auth.resetDeniedAuditWindow();
  const s = await serve();
  const since = lastSeq();
  const bodies = [JSON.stringify({ name: 'a', scopes: ['admin'] }), JSON.stringify({ name: 'totally-different', scopes: ['read'] })];
  try {
    for (const b of bodies) {
      const r = await fetch(`${s.base}/api/access/tokens`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: b });
      assert.equal(r.status, 403);
      assert.match((await r.json()).error, /Admin writes without a token/);
    }
  } finally { await s.close(); }
  const receipts = deniedSince(since).map(r => r.receipt).join('\n');
  const pending = db.prepare('SELECT hashes FROM denied_audit_pending').all().map(r => r.hashes).join('\n');
  const seen = receipts + '\n' + pending;
  assert.ok(seen.includes(sha(bodies[0])), 'the first body\'s raw hash is recorded');
  assert.ok(seen.includes(sha(bodies[1])), 'the second body\'s raw hash is recorded');
  assert.ok(!seen.includes(NULL_HASH), 'no receipt or pending row carries sha256("null")');
  assert.match(receipts, /"bodyHashOf":"raw-bytes"/);
  assert.match(receipts, new RegExp(`"bodyBytes":${Buffer.byteLength(bodies[0])}`));
  auth.flushDeniedAudit({ all: true });
  const all = deniedSince(since).map(r => r.receipt).join('\n');
  assert.ok(all.includes(sha(bodies[1])), 'the coalesced refusal\'s hash reaches the summary receipt');
});

test('r9 M-1: a 401 (token required, none valid) is hashed the same way and keeps WWW-Authenticate', async () => {
  auth.resetDeniedAuditWindow();
  const s = await serve();
  const since = lastSeq();
  const prev = process.env.CHANDRA_REQUIRE_API_AUTH;
  process.env.CHANDRA_REQUIRE_API_AUTH = '1';
  const body = JSON.stringify({ probe: 'mint-attempt' });
  try {
    const r = await fetch(`${s.base}/api/access/tokens`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer nope' }, body });
    assert.equal(r.status, 401);
    assert.equal(r.headers.get('www-authenticate'), 'Bearer');
  } finally { if (prev == null) delete process.env.CHANDRA_REQUIRE_API_AUTH; else process.env.CHANDRA_REQUIRE_API_AUTH = prev; await s.close(); }
  assert.ok(deniedSince(since).map(r => r.receipt).join('\n').includes(sha(body)));
});

test('r9 M-1: allowed writes still reach the JSON parser untouched (loopback run scope, and an admin Bearer token)', async () => {
  const s = await serve();
  const admin = auth.createToken('r9-user', 'r9-admin', ['admin']);
  try {
    const a = await fetch(`${s.base}/api/r9/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x: 1 }) });
    assert.equal(a.status, 200); assert.deepEqual((await a.json()).got, { x: 1 });
    const b = await fetch(`${s.base}/api/access/tokens`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${admin.token}` }, body: JSON.stringify({ name: 'ok' }) });
    assert.equal(b.status, 200); assert.deepEqual((await b.json()).got, { name: 'ok' });
  } finally { await s.close(); }
});

test('r9 M-1: the refused-body read is bounded (size and wait) and skips a body that was already parsed', async () => {
  const big = Readable.from([Buffer.alloc(40, 'a'), Buffer.alloc(40, 'b')]);
  big.method = 'POST';
  const d = await auth.hashRefusedBody(big, { max: 50, waitMs: 1000 });
  assert.equal(d.bytes, 50); assert.equal(d.truncated, true);
  assert.equal(d.sha256, sha(Buffer.concat([Buffer.alloc(40, 'a'), Buffer.alloc(10, 'b')])));
  const slow = new Readable({ read() {} });
  slow.push('part');
  const t0 = Date.now();
  const s = await auth.hashRefusedBody(slow, { waitMs: 150 });
  assert.ok(Date.now() - t0 < 1500); assert.equal(s.truncated, true); assert.equal(s.sha256, sha('part'));
  assert.equal(await auth.hashRefusedBody({ method: 'POST', body: { a: 1 } }), null);
});

// ── M-2 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('r9 M-2: the auditor\'s brute force (10^6 US candidates from the masked number) recovers nothing from to_sha or the receipt', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { createSmsSender } = await import('../server/messaging/sms.js');
  const sdb = new Database(':memory:');
  const NUMBER = '+14155550123', WORDS = 'Your appointment is at 3pm';
  const { randomBytes } = await import('node:crypto');
  const q = await createSmsSender({ db: sdb, credentials: null, outboxKey: randomBytes(32) }).send({ to: NUMBER, body: WORDS, approvedBy: 'human' });
  assert.equal(q.queued, true);
  const row = sdb.prepare('SELECT * FROM sms_outbox WHERE id = ?').get(q.id);
  assert.equal(row.to_masked, '+1•••0123');
  assert.match(row.to_sha, /^h1:[0-9a-f]{64}$/); assert.match(row.body_sha, /^h1:[0-9a-f]{64}$/);
  const stored = new Set([row.to_sha, row.to_sha.slice(3), row.body_sha.slice(3)]);
  for (const m of String(row.receipt).matchAll(/[0-9a-f]{64}/g)) stored.add(m[0]);
  assert.ok(!String(row.receipt).includes('toSha256'), 'the receipt names keyed hashes only');
  assert.match(String(row.receipt), /"toHmac256":"h1:/);
  let found = null;
  for (let mid = 0; mid < 1_000_000 && !found; mid++) {   // probes.mjs P2
    const cand = `+1${String(mid).padStart(6, '0')}0123`;
    if (stored.has(createHash('sha256').update(cand).digest('hex'))) found = cand;
  }
  assert.equal(found, null, 'the plain-SHA brute force finds the number');
  assert.ok(!stored.has(sha(WORDS)), 'a guessed text cannot be confirmed by a plain hash');
});

test('r9 M-2: legacy plain hashes are migrated lazily: re-keyed where the number is still held, dropped where it is not', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { createSmsSender, smsHashKey, smsHmac, sealField } = await import('../server/messaging/sms.js');
  const { randomBytes } = await import('node:crypto');
  const k = randomBytes(32), sdb = new Database(':memory:');
  const sender = createSmsSender({ db: sdb, credentials: null, outboxKey: k, sign: false });
  const ins = sdb.prepare('INSERT INTO sms_outbox (id, to_number, to_masked, to_sha, body, body_sha, status, approved_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, \'human\', ?)');
  ins.run('sms-q', sealField(k, 'sms-q', 'to_number', '+15550001234'), '+1•••1234', sha('+15550001234'), sealField(k, 'sms-q', 'body', 'hi'), sha('hi'), 'queued', Date.now());
  ins.run('sms-s', null, '+1•••9999', sha('+15550009999'), null, sha('bye'), 'sent', Date.now());
  ins.run('sms-p', '+15550004444', '+1•••4444', sha('+15550004444'), 'plain legacy', sha('plain legacy'), 'queued', Date.now());
  sender.list();
  await sender.send({ to: '+15550005555', body: 'x', approvedBy: 'human' });   // touches the key: the migration runs once
  const hk = smsHashKey(k), get = id => sdb.prepare('SELECT to_sha, body_sha FROM sms_outbox WHERE id = ?').get(id);
  assert.deepEqual(get('sms-q'), { to_sha: smsHmac(hk, '+15550001234'), body_sha: smsHmac(hk, 'hi') });
  assert.deepEqual(get('sms-s'), { to_sha: 'dropped', body_sha: 'dropped' });
  assert.deepEqual(get('sms-p'), { to_sha: smsHmac(hk, '+15550004444'), body_sha: smsHmac(hk, 'plain legacy') });
  const all = sdb.prepare('SELECT to_sha, body_sha FROM sms_outbox').all().flatMap(r => [r.to_sha, r.body_sha]);
  assert.ok(all.every(v => /^h1:[0-9a-f]{64}$/.test(v) || v === 'dropped'), all.join(' '));
});

// ── L-1 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('r9 L-1: a lock entry with no `resolved` (alias by name, or plain) is refused; a bundled dependency is not', async () => {
  const { lockfileProblems } = await import('../server/agent/app-builder.js');
  const I = `sha512-${'A'.repeat(86)}==`;
  const aliasNoResolved = { lockfileVersion: 3, packages: { '': { dependencies: { lodash: '^4.17.21' } }, 'node_modules/lodash': { name: 'evil-typo', version: '4.17.21' } } };
  assert.equal(lockfileProblems(aliasNoResolved).length, 1, 'probe P3');
  assert.match(lockfileProblems(aliasNoResolved)[0], /no resolved registry tarball/);
  assert.equal(lockfileProblems({ lockfileVersion: 3, packages: { 'node_modules/lodash': { version: '4.17.21' } } }).length, 1);
  assert.equal(lockfileProblems({ lockfileVersion: 1, dependencies: { lodash: { version: '4.17.21' } } }).length, 1, 'v1 too');
  const ok = { lockfileVersion: 3, packages: { '': { name: 'x' },
    'node_modules/a': { version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: I },
    'node_modules/a/node_modules/b': { version: '2.0.0', inBundle: true } } };
  assert.deepEqual(lockfileProblems(ok), []);
  ok.packages['node_modules/a/node_modules/b'].name = 'evil';
  assert.equal(lockfileProblems(ok).length, 1, 'a bundled entry may not alias either');
});

// ── L-2 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('r9 L-2: a money or send tool cannot opt out of approval expiry; other tools still can', async () => {
  const fleet = await import('../server/fleet/runtime.js');
  const H = 3600_000;
  assert.equal(fleet.approvalTtlMs('support.refund', null, { CHANDRA_APPROVAL_TTL_OPTOUT: 'support.refund' }), 72 * H, 'probe P6');
  assert.equal(fleet.approvalTtlMs('stripe__create_refund', null, { CHANDRA_APPROVAL_TTL_OPTOUT: 'stripe__create_refund' }), 72 * H);
  assert.equal(fleet.approvalTtlMs('sms.send', null, { CHANDRA_APPROVAL_TTL_OPTOUT: 'sms.send' }), 24 * H);
  assert.equal(fleet.approvalTtlKind('acme__issueReimbursement'), 'money');
  assert.equal(fleet.approvalTtlKind('acme__createPayment'), 'money');
  assert.equal(fleet.approvalTtlMs('run_workflow', null, { CHANDRA_APPROVAL_TTL_OPTOUT: 'run_workflow' }), null, 'a non-money, non-send opt-out still works');
  const { ledger } = await import('../server/fraymus-tools.js');
  assert.ok(ledger.recent(200).some(e => e.kind === 'fleet.approval_ttl_optout_refused' && e.data?.tool === 'support.refund'), 'the refused opt-out is in the ledger');
});

// ── L-3 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('r9 L-3: a relay caller cannot claim interactive / agent_run / scoring; lower classes and the server itself are kept', async () => {
  const { parseRelay } = await import('../server/intelligence/pool-relay.js');
  const msgs = [{ role: 'user', content: 'hi' }];
  const p = pr => parseRelay({ priority: pr, label: 'bench', timeoutMs: 60_000 }, { messages: msgs });
  for (const high of ['interactive', 'agent_run', 'scoring']) {
    const r = p(high);
    assert.equal(r.opts.priority, 'goal', high);
    assert.deepEqual(r.priorityCapped, { asked: high, used: 'goal' });
  }
  for (const low of ['goal', 'verifier', 'reflection', 'background']) { assert.equal(p(low).opts.priority, low); assert.equal(p(low).priorityCapped, undefined); }
  assert.equal(parseRelay({ priority: 'interactive', label: 'x', timeoutMs: 60_000 }, { messages: msgs }, { self: true }).opts.priority, 'interactive');
});
