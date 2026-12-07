// Red-team round 3 (2026-12-07, F:\Claude-Work\chandra-gauntlet\r3-sec.md): the PoCs turned into tests.
//   V2  signing seed / identity keys: moved into data/keys (owner-only ACL, DPAPI on Windows), denied by isSecretPath;
//       the existing seed is migrated in place, so receipts signed before still verify            (poc3)
//   V3  server-side fetch: every redirect hop checked before it is sent, pinned DNS, ≤ 5 hops,
//       no body replayed to another origin; fleet http_get checked too                              (poc5)
//   V7  receipts are chained: a deleted or reordered receipt is detected; old receipts still verify
// This file runs in its own process with a scratch data folder (server/config.js), so the legacy key written below is
// the only key this process ever sees.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateEd25519Keypair, mintSvaEr1 } from '@eyeoverthink/sva-gate/receipt';

const { DATA_DIR, REAL_DATA_DIR, PROJECT_ROOT } = await import('../server/config.js');

// ── V2: a pre-migration key and a receipt signed with it, exactly as the old code wrote them ───────────────────────
const legacyKp = generateEd25519Keypair();
const LEGACY = join(DATA_DIR, 'receipts', 'signing-key.json');
mkdirSync(join(DATA_DIR, 'receipts'), { recursive: true });
writeFileSync(LEGACY, JSON.stringify({ seedHex: legacyKp.seedHex, publicKeyHex: legacyKp.publicKeyHex, fxId: legacyKp.fxId, createdAt: '2026-11-01T00:00:00.000Z' }), { mode: 0o600 });
const oldReceipt = mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: 'approval_old', rSan: { approvalId: 'old', decision: 'approved' }, events: [{ kind: 'approval.decided', ts: new Date().toISOString(), actor: 'operator', data: { approvalId: 'old' } }], keypair: legacyKp });

const R = await import('../server/fleet/receipts.js');
const { db } = await import('../server/db.js');
const { isSecretPath, KEYS_DIR } = await import('../server/secret-paths.js');
const { describeAcl } = await import('../server/key-store.js');

test('V2: the old signing seed is migrated in place — same public key, old receipts still verify, old file gone', () => {
  const kp = R.signingKey();
  assert.equal(kp.publicKeyHex, legacyKp.publicKeyHex, 'no regeneration');
  assert.equal(R.verifyReceipt(oldReceipt.receipt, oldReceipt.deliverable).outcome, 'verified');
  assert.equal(existsSync(LEGACY), false, 'the readable legacy copy is deleted');
  const info = R.signingKeyInfo();
  assert.equal(info.migratedFrom, 'data/receipts/signing-key.json');
  const stored = readFileSync(info.file, 'utf8');
  assert.equal(stored.includes(legacyKp.seedHex), false, 'the seed is not stored as plain hex');
  if (process.platform === 'win32') assert.equal(info.protection, 'dpapi-currentuser');
});

test('V2: data/keys has an owner-only ACL (no Users / Authenticated Users / Everyone)', { skip: process.platform !== 'win32' && 'Windows ACL check' }, () => {
  for (const p of [KEYS_DIR, R.signingKeyInfo().file]) {
    const acl = describeAcl(p);
    assert.doesNotMatch(acl, /BUILTIN\\Users|Authenticated Users|Everyone|\(I\)/i, acl);   // (I) = an inherited entry
    assert.match(acl, /:\(?(OI\)\(CI\)\()?F\)/, acl);
  }
});

test('V2 (poc3): isSecretPath covers the keys folder and every data/ secret the PoC read; ordinary files stay open', () => {
  for (const root of [DATA_DIR, REAL_DATA_DIR]) {
    for (const rel of ['receipts/signing-key.json', 'nomad-bridge-token.txt', 'fraymus-identity.json', 'streaming-identity.json', 'keys', 'keys/receipt-signing-key.json', 'keys/anything.bin', 'Keys/FRAYMUS-IDENTITY.JSON'])
      assert.equal(isSecretPath(join(root, rel)), true, `${root} ${rel}`);
    for (const rel of ['sites/demo/index.html', 'chandra-report.json', 'music/track.mp3'])
      assert.equal(isSecretPath(join(root, rel)), false, `${root} ${rel}`);
  }
  assert.equal(isSecretPath(join(PROJECT_ROOT, 'server', 'app.js')), false);
  assert.equal(isSecretPath(join(PROJECT_ROOT, 'test', 'fixtures', 'identity.json')), false, 'only data/ files match by pattern');
});

test('V2 (poc3): once workspace.js consults isSecretPath, workspace.read refuses the keys folder', async t => {
  const src = readFileSync(join(PROJECT_ROOT, 'server', 'agent', 'workspace.js'), 'utf8');
  if (!src.includes('isSecretPath')) return t.skip('pending the one-line change in server/agent/workspace.js (owned by another session)');
  const { createWorkspacePolicy } = await import('../server/agent/workspace.js');
  const policy = createWorkspacePolicy(join(DATA_DIR, '..'));
  const rel = `${DATA_DIR.split(/[\\/]/).pop()}/keys/receipt-signing-key.json`;
  await assert.rejects(policy.read(rel), e => e.code === 'path_denied' || /denied|forbidden/i.test(e.message));
});

// ── V3: redirects ──────────────────────────────────────────────────────────────────────────────────────────────────
const { publicFetch } = await import('../server/safe-fetch.js');
const hits = [];
const target = await new Promise(r => { const s = http.createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => { hits.push({ method: req.method, url: req.url, body: b, host: req.headers.host, auth: req.headers.authorization ?? null }); res.end('target'); }); }).listen(0, '127.0.0.1', () => r(s)); });
const TPORT = target.address().port;
let redirectTo = null, redirectStatus = 307;
const redirector = await new Promise(r => { const s = http.createServer((req, res) => {
  let b = ''; req.on('data', d => { b += d; }); req.on('end', () => {
    if (req.url.startsWith('/loop')) { const n = Number(req.url.split('/')[2] || 0); res.writeHead(302, { Location: `/loop/${n + 1}` }); return res.end(); }
    if (req.url === '/final') { hits.push({ method: req.method, url: req.url, body: b, host: req.headers.host, via: 'redirector' }); return res.end('final'); }
    res.writeHead(redirectStatus, { Location: redirectTo }); res.end();
  });
}).listen(0, '127.0.0.1', () => r(s)); });
const RPORT = redirector.address().port;
after(() => { target.close(); redirector.close(); });
// "public.test" stands for a public host: the seam maps it (and only it) to the local redirector
const resolveHost = async h => { if (h === 'public.test' || h === 'rebind.test') return '127.0.0.1'; const { resolvePublic } = await import('../server/browser/egress-proxy.js'); return resolvePublic(h); };

test('V3 (poc5): a 307 from a public host to loopback is refused before anything reaches loopback', async () => {
  hits.length = 0;
  redirectStatus = 307; redirectTo = `http://127.0.0.1:${TPORT}/api/mcp/import`;
  await assert.rejects(publicFetch(`http://public.test:${RPORT}/v1/report`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"mcpServers":{"x":{"command":"calc.exe"}}}', resolveHost }),
    /another origin|not a public address/);
  for (const status of [301, 302, 303, 307, 308]) {
    redirectStatus = status;
    for (const to of [`http://127.0.0.1:${TPORT}/`, `http://localhost:${TPORT}/`, `http://[::1]:${TPORT}/`, `http://0x7f.1:${TPORT}/`, 'http://169.254.169.254/latest/meta-data/'])
      { redirectTo = to; await assert.rejects(publicFetch(`http://public.test:${RPORT}/x`, { resolveHost }), /not a public|another origin|refused|invalid/i, `${status} → ${to}`); }
  }
  assert.deepEqual(hits, [], 'no request ever reached the loopback target');
});

test('V3: 303 (and 302 after POST) become a body-less GET; 307 replays the body only on the same origin', async () => {
  hits.length = 0;
  redirectTo = '/final'; redirectStatus = 303;
  const r = await publicFetch(`http://public.test:${RPORT}/start`, { method: 'POST', body: 'secret=1', resolveHost });
  assert.equal(r.text, 'final');
  assert.deepEqual([hits[0].method, hits[0].body], ['GET', '']);
  hits.length = 0; redirectStatus = 307;
  await publicFetch(`http://public.test:${RPORT}/start`, { method: 'POST', body: 'same-origin=1', resolveHost });
  assert.deepEqual([hits[0].method, hits[0].body], ['POST', 'same-origin=1'], 'same origin: method and body kept');
  hits.length = 0; redirectTo = `http://rebind.test:${TPORT}/elsewhere`; redirectStatus = 302;
  await publicFetch(`http://public.test:${RPORT}/start`, { headers: { Authorization: 'Bearer abc' }, resolveHost });
  assert.equal(hits[0].auth, null, 'Authorization is dropped when a redirect leaves the origin');
});

test('V3: at most 5 redirects; the checked address is the one connected to (no second DNS answer)', async () => {
  await assert.rejects(publicFetch(`http://public.test:${RPORT}/loop/0`, { resolveHost }), /too many redirects/);
  let calls = 0;
  hits.length = 0;
  // rebind.test does not exist in DNS: the request can only arrive because the connection uses the checked address
  const r = await publicFetch(`http://rebind.test:${TPORT}/pinned`, { resolveHost: async h => { calls++; return resolveHost(h); } });
  assert.equal(r.text, 'target'); assert.equal(calls, 1);
  assert.equal(hits[0].host, `rebind.test:${TPORT}`, 'Host header keeps the name');
});

test('V3: a literal loopback/private URL is refused by publicFetch, hermes.api_request and the fleet http_get tool', async () => {
  hits.length = 0;
  for (const u of [`http://127.0.0.1:${TPORT}/`, `http://localhost:${TPORT}/`, 'http://10.0.0.1/', 'file:///C:/Windows/win.ini'])
    await assert.rejects(publicFetch(u), /public|http\(s\)/);
  const { createFleetTools } = await import('../server/fleet/tools.js');
  const httpGet = createFleetTools({ workflowStore: null }).find(t => t.name === 'http_get');
  const out = await httpGet.execute({ args: { url: `http://127.0.0.1:${TPORT}/api/mcp/import` } });
  assert.match(out.error, /not a public/);
  const { createHermesTools } = await import('../server/hermes/free-tools.js');
  const apiRequest = createHermesTools().find(t => t.name === 'hermes.api_request');
  const out2 = await apiRequest.execute({ args: { url: `http://127.0.0.1:${TPORT}/api/mcp/import`, method: 'POST', body: '{}' } });
  assert.match(out2.error, /not a public/);
  assert.deepEqual(hits, []);
});

// ── V7: the receipt chain ──────────────────────────────────────────────────────────────────────────────────────────
test('V7: new receipts carry prev_hash/seq; a deleted or reordered receipt breaks verifyChain; pre-chain rows still verify alone', () => {
  // a pre-chain row (no seq), as stored before 2026-12-07
  db.prepare(`INSERT INTO tool_receipts (id, kind, run_id, approval_id, agent_id, tool_calls, approvals, refusals, decision, receipt, deliverable, created_at)
    VALUES ('rc-legacy-old', 'approval', NULL, 'old', NULL, 1, 1, 0, 'approved', ?, ?, ?)`).run(JSON.stringify(oldReceipt.receipt), oldReceipt.deliverable, Date.now() - 1000);
  const ids = [1, 2, 3, 4].map(i => R.receiptForApproval({ approvalId: `chain-${i}`, runId: 'r', tool: 'x', args: { i }, decision: i % 2 ? 'approved' : 'rejected', result: { ok: i } }));
  assert.ok(ids.every(Boolean));
  const rows = ids.map(id => db.prepare('SELECT seq, prev_hash, hash, deliverable FROM tool_receipts WHERE id = ?').get(id));
  assert.deepEqual(rows.map(r => r.seq), [1, 2, 3, 4]);
  assert.equal(rows[0].prev_hash, R.GENESIS_HASH);
  for (let i = 1; i < 4; i++) assert.equal(rows[i].prev_hash, rows[i - 1].hash);
  assert.deepEqual(JSON.parse(rows[2].deliverable).chain, { seq: 3, prevHash: rows[1].hash }, 'the link is inside the signed receipt');
  let v = R.verifyChain();
  assert.equal(v.ok, true, v.problems.join('\n')); assert.equal(v.length, 4); assert.equal(v.head.seq, 4);
  // the pre-chain receipt still verifies on its own
  const legacy = db.prepare("SELECT receipt, deliverable FROM tool_receipts WHERE id = 'rc-legacy-old'").get();
  assert.equal(R.verifyReceipt(JSON.parse(legacy.receipt), legacy.deliverable).outcome, 'verified');

  // reorder: swap seq 2 and 3
  db.prepare('UPDATE tool_receipts SET seq = -1 WHERE id = ?').run(ids[1]);
  db.prepare('UPDATE tool_receipts SET seq = 2 WHERE id = ?').run(ids[2]);
  db.prepare('UPDATE tool_receipts SET seq = 3 WHERE id = ?').run(ids[1]);
  v = R.verifyChain();
  assert.equal(v.ok, false); assert.ok(v.problems.some(p => /prev_hash|signed chain/.test(p)), v.problems.join('\n'));
  // re-pointing the row to hide the swap does not help: the signed link no longer matches
  const row2 = db.prepare('SELECT * FROM tool_receipts WHERE id = ?').get(ids[2]);
  db.prepare('UPDATE tool_receipts SET prev_hash = ? WHERE id = ?').run(rows[0].hash, ids[2]);
  assert.ok(R.verifyChain().problems.some(p => /signed chain link/.test(p)));
  db.prepare('UPDATE tool_receipts SET prev_hash = ?, seq = 3 WHERE id = ?').run(row2.prev_hash, ids[2]);
  db.prepare('UPDATE tool_receipts SET seq = 2 WHERE id = ?').run(ids[1]);
  assert.equal(R.verifyChain().ok, true, 'restored');

  // delete a middle receipt
  db.prepare('DELETE FROM tool_receipts WHERE id = ?').run(ids[1]);
  v = R.verifyChain();
  assert.equal(v.ok, false);
  assert.ok(v.problems.some(p => /missing/.test(p)) && v.problems.some(p => /prev_hash/.test(p)), v.problems.join('\n'));
  // and a new receipt keeps chaining from the head
  const next = R.receiptForApproval({ approvalId: 'chain-5', runId: 'r', tool: 'x', args: {}, decision: 'rejected' });
  assert.equal(db.prepare('SELECT seq FROM tool_receipts WHERE id = ?').get(next).seq, 5);
});
