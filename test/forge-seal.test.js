// Hidden-suite seal (forge-seal/1): Merkle root over every file, shape checks, tamper detection.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { sealSuite, checkSeal, suiteShape } = await import('../server/forge/seal.js');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, '..', 'scripts', 'forge', 'seal-suite.mjs');
// forge-seal/1 root of the 3-file vector below, cross-checked with an independent Python hashlib implementation
const THREE_FILE_ROOT = 'b1c83bd7537ed80e4a69d792ef4c98a42a0fed77d02e2bc481a69dc60f4d00ba';

const BASE = [
  ['specs/alpha.json', '\ufeff{"spec":"do alpha"}'],
  ['acceptance/alpha.test.mjs', 'export default 1;\n'],
  ['acceptance/_lib.mjs', 'export const x = 1;\n'],
  ['reference/alpha/index.js', 'module.exports = 1;\n'],
  ['specs/beta.json', '{"spec":"do beta"}'],
  ['acceptance/beta.test.mjs', 'export default 2;\n'],
  ['reference/beta/index.js', 'module.exports = 2;\n'],
];

function build(files = BASE, reverse = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-seal-'));
  const list = reverse ? [...files].reverse() : files;
  for (const [rel, body] of list) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  return dir;
}

test('same bytes, same root; one byte changes it', () => {
  const a = build(), b = build();
  const sa = sealSuite(a);
  assert.match(sa.root, /^[0-9a-f]{64}$/);
  assert.equal(sealSuite(b).root, sa.root);
  assert.deepEqual(sa.count, { specs: 2, acceptance: 3, reference: 2 });
  fs.appendFileSync(path.join(b, 'reference/beta/index.js'), ' ');
  assert.notEqual(sealSuite(b).root, sa.root);
});

test('CRLF versus LF is a change', () => {
  const lf = build([['specs/a.json', '{"spec":"x"}\n']]);
  const crlf = build([['specs/a.json', '{"spec":"x"}\r\n']]);
  assert.notEqual(sealSuite(lf).root, sealSuite(crlf).root);
});

test('an added stray file shows as added', () => {
  const d = build();
  const seal = sealSuite(d);
  fs.writeFileSync(path.join(d, 'notes.txt'), 'hi');
  const r = checkSeal(d, seal);
  assert.equal(r.ok, false);
  assert.deepEqual(r.added, ['notes.txt']);
  assert.deepEqual(r.changed, []);
  fs.unlinkSync(path.join(d, 'notes.txt'));
  fs.unlinkSync(path.join(d, 'specs/beta.json'));
  fs.appendFileSync(path.join(d, 'specs/alpha.json'), 'x');
  const r2 = checkSeal(d, seal);
  assert.deepEqual(r2.removed, ['specs/beta.json']);
  assert.deepEqual(r2.changed, ['specs/alpha.json']);
  assert.equal(checkSeal(build(), seal).ok, true);
});

test('shape problems name the missing partner', () => {
  const d = build(BASE.filter(([p]) => p !== 'acceptance/beta.test.mjs'));
  const s = suiteShape(d);
  assert.ok(s.problems.some(p => p.includes('beta')));
  assert.deepEqual(s.names, ['alpha', 'beta']);
  assert.equal(suiteShape(build()).problems.length, 0);
  const bad = build([...BASE, ['specs/gamma.json', '{"nospec":1}'], ['acceptance/gamma.test.mjs', ''], ['reference/gamma/a', 'x']]);
  assert.ok(suiteShape(bad).problems.some(p => p.includes('gamma')));
  const orphan = build([...BASE, ['reference/delta/a', 'x']]);
  assert.ok(suiteShape(orphan).problems.some(p => p.includes('delta')));
});

test('leaf order does not depend on directory listing order', () => {
  const a = sealSuite(build(BASE, false)), b = sealSuite(build(BASE, true));
  assert.equal(a.root, b.root);
  const paths = a.leaves.map(l => l.path);
  assert.deepEqual(paths, [...paths].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))));
});

test('empty suite throws; odd node is promoted', () => {
  assert.throws(() => sealSuite(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-seal-'))), /empty/);
  assert.equal(sealSuite(build([['specs/a.json', '{}']])).leaves.length, 1);
});

test('seal-suite refuses small suites; --allow-small --dry-run writes seal.json', () => {
  const d = build();
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-seal-out-')), 'suite', 'seal.json');
  const refuse = spawnSync(process.execPath, [SCRIPT, '--root', d, '--out', out, '--dry-run'], { encoding: 'utf8' });
  assert.notEqual(refuse.status, 0);
  assert.match(refuse.stderr, /40/);
  const ok = spawnSync(process.execPath, [SCRIPT, '--root', d, '--out', out, '--allow-small', '--dry-run'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const seal = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(seal.format, 'forge-seal/1');
  assert.equal(seal.root, sealSuite(d).root);
  assert.ok(seal.sealedAt);
  assert.equal(checkSeal(d, seal).ok, true);
});

test('receipt export checks the receipt and key shape', async () => {
  const { exportShape } = await import('../scripts/forge/forge-client.mjs');
  const key = { publicKeyHex: 'ab'.repeat(32), fxId: 'x' };
  const got = { receipt: { a: 1 }, deliverable: 'd', check: {} };
  assert.deepEqual(exportShape(got, key), { receipt: { a: 1 }, deliverable: 'd', publicKeyHex: key.publicKeyHex });
  assert.throws(() => exportShape(got, { publicKey: key.publicKeyHex }), /publicKeyHex/);
  assert.throws(() => exportShape(got, { publicKeyHex: 'zz' }), /publicKeyHex/);
  assert.throws(() => exportShape({ deliverable: 'd' }, key), /receipt/);
  assert.throws(() => exportShape({ receipt: {} }, key), /deliverable/);
});

// ---- known-answer vectors, assembled by hand from the forge-seal/1 layout (not by calling sealSuite) ----
const H = (...parts) => { const h = crypto.createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };
const leafOf = (p, body) => H(Buffer.from([0x00]), Buffer.from(p, 'utf8'), Buffer.from([0x00]), H(Buffer.from(body, 'utf8')));
const nodeOf = (l, r) => H(Buffer.from([0x01]), l, r);

test('known-answer roots for 1-, 2- and 3-file suites', () => {
  const f1 = ['specs/a.json', '{"spec":"a"}'], f2 = ['specs/b.json', '{"spec":"b"}'], f3 = ['acceptance/a.test.mjs', 'export default 1;\n'];
  // 1 file: the root is the leaf
  assert.equal(sealSuite(build([f1])).root, leafOf(...f1).toString('hex'));
  // 2 files: one node over both leaves, in UTF-8 byte order
  assert.equal(sealSuite(build([f2, f1])).root, nodeOf(leafOf(...f1), leafOf(...f2)).toString('hex'));
  // 3 files: sorted acceptance/a.test.mjs, specs/a.json, specs/b.json; the third leaf is promoted unchanged
  const l = [f3, f1, f2].map(([p, b]) => leafOf(p, b));
  const want = nodeOf(nodeOf(l[0], l[1]), l[2]).toString('hex');
  assert.equal(sealSuite(build([f1, f2, f3])).root, want);
  // pinned literal: a change to the leaf or node layout must break this line, not slip through
  assert.equal(want, THREE_FILE_ROOT);
});

test('non-ASCII paths sort by UTF-8 bytes, not by UTF-16 code units', () => {
  // U+FF5E (UTF-8 EF BD 9E) sorts before U+1F600 (UTF-8 F0 9F 98 80) by bytes, but after it by UTF-16 (FF5E > D83D)
  const wide = ['specs/～.json', '{"spec":"wide"}'], emoji = ['specs/\u{1F600}.json', '{"spec":"emoji"}'];
  const s = sealSuite(build([emoji, wide]));
  assert.deepEqual(s.leaves.map(x => x.path), [wide[0], emoji[0]]);
  assert.equal(s.root, nodeOf(leafOf(...wide), leafOf(...emoji)).toString('hex'));
  assert.notEqual(s.root, nodeOf(leafOf(...emoji), leafOf(...wide)).toString('hex'));
});

test('a symlink or junction under the root is refused, by name', (t) => {
  const d = build();
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-seal-target-'));
  fs.writeFileSync(path.join(target, 'outside.txt'), 'outside the suite');
  // 'junction' needs no privilege on Windows; elsewhere the type is ignored and a plain directory symlink is made
  try { fs.symlinkSync(target, path.join(d, 'reference', 'linked'), 'junction'); }
  catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') return t.skip(`cannot create a link here (${e.code})`); throw e; }
  assert.throws(() => sealSuite(d), /reference\/linked/);
  assert.throws(() => checkSeal(d, { leaves: [] }), /reference\/linked/);
});

test('seal-suite refuses --out inside --root, a missing or flag-like value, and a nonexistent root', () => {
  const d = build();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-seal-out-'));
  const go = (...a) => spawnSync(process.execPath, [SCRIPT, ...a, '--allow-small', '--dry-run'], { encoding: 'utf8' });
  const inside = go('--root', d, '--out', path.join(d, 'specs', '..', 'seal.json'));
  assert.equal(inside.status, 1); assert.match(inside.stderr, /inside --root/);
  assert.ok(!fs.existsSync(path.join(d, 'seal.json')));
  const same = go('--root', d, '--out', d);
  assert.equal(same.status, 1); assert.match(same.stderr, /inside --root/);
  const flagLike = go('--root', '--out', path.join(outDir, 'seal.json'));
  assert.equal(flagLike.status, 1); assert.match(flagLike.stderr, /--root needs a value/);
  const trailing = spawnSync(process.execPath, [SCRIPT, '--root', d, '--out'], { encoding: 'utf8' });
  assert.equal(trailing.status, 1); assert.match(trailing.stderr, /--out needs a value/);
  const missing = go('--root', path.join(outDir, 'no-such-suite'), '--out', path.join(outDir, 'seal.json'));
  assert.equal(missing.status, 1); assert.match(missing.stderr, /does not exist/);
  assert.ok(!fs.existsSync(path.join(outDir, 'seal.json')));
  // a sibling whose name merely starts with the root's name is outside it
  const ok = go('--root', d, '--out', `${d}-seal.json`);
  assert.equal(ok.status, 0, ok.stderr);
  fs.rmSync(`${d}-seal.json`, { force: true });
});

test('forge-client only talks to a loopback CHANDRA_SERVER', async () => {
  const { serverUrl, postForgeReceipt, fetchReceipt } = await import('../scripts/forge/forge-client.mjs');
  assert.equal(serverUrl(undefined), 'http://127.0.0.1:8787');
  assert.equal(serverUrl('http://127.0.0.1:9000/x'), 'http://127.0.0.1:9000');
  assert.equal(serverUrl('http://localhost:8787'), 'http://localhost:8787');
  assert.equal(serverUrl('http://[::1]:8787'), 'http://[::1]:8787');
  for (const bad of ['http://100.99.98.101:8787', 'http://localhost.evil.com', 'http://127.0.0.1@evil.com', 'http://user:pw@127.0.0.1:8787',
    'https://srv1944678.hstgr.cloud', 'ftp://127.0.0.1', 'http://10.0.0.5', 'not a url']) {
    assert.throws(() => serverUrl(bad), /CHANDRA_SERVER/, bad);
  }
  // refused before the operator secret is read: no ENOENT from a missing live root, no request made
  const saved = { s: process.env.CHANDRA_SERVER, r: process.env.CHANDRA_LIVE_ROOT };
  process.env.CHANDRA_SERVER = 'http://192.168.1.50:8787';
  process.env.CHANDRA_LIVE_ROOT = path.join(os.tmpdir(), 'no-such-live-root');
  try {
    await assert.rejects(postForgeReceipt({}), /not loopback/);
    await assert.rejects(fetchReceipt('rc-x'), /not loopback/);
  } finally {
    if (saved.s === undefined) delete process.env.CHANDRA_SERVER; else process.env.CHANDRA_SERVER = saved.s;
    if (saved.r === undefined) delete process.env.CHANDRA_LIVE_ROOT; else process.env.CHANDRA_LIVE_ROOT = saved.r;
  }
});
