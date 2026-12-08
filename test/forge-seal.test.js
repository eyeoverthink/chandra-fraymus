// Hidden-suite seal (forge-seal/1): Merkle root over every file, shape checks, tamper detection.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { sealSuite, checkSeal, suiteShape } = await import('../server/forge/seal.js');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, '..', 'scripts', 'forge', 'seal-suite.mjs');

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
