// Model Forge receipts: every forge step is a signed, chained SVA-ER/1 receipt carrying its timing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const R = await import('../server/forge/receipts.js');
const { getReceipt, verifyReceipt, verifyChain, signingKey } = await import('../server/fleet/receipts.js');
const { listRuns } = await import('../server/forge/store.js');
const { db } = await import('../server/db.js');

const timing = { host: 'this-pc', hardware: 'cpu', wallSeconds: 2, tokensIn: 0, tokensOut: 0 };
const mint = (extra = {}) => R.mintForgeReceipt({ step: 'seal', subject: 'hidden-v1', artifactSha256: 'ab'.repeat(32), timing, ...extra });
const count = () => db.prepare('SELECT COUNT(*) n FROM tool_receipts').get().n;

test('a forge receipt verifies and joins the chain', () => {
  const { id } = mint();
  const r = getReceipt(id);
  assert.equal(r.kind, 'forge');
  assert.equal(verifyReceipt(r.receipt, r.deliverable).ok, true);
  assert.equal(verifyChain().ok, true);
});

test('timing lands in the receipt and in forge_runs', () => {
  const { id } = mint();
  assert.equal(JSON.parse(getReceipt(id).deliverable).timing.host, 'this-pc');
  assert.equal(listRuns({ step: 'seal' })[0].receiptId, id);
});

test('zero tokens give null tokens per second', () => {
  assert.equal(R.normalizeTiming(timing).tokensPerSecond, null);
  assert.equal(R.normalizeTiming({ ...timing, tokensOut: 100, wallSeconds: 0 }).tokensPerSecond, null);
  assert.equal(R.normalizeTiming({ ...timing, tokensOut: 100, wallSeconds: 4 }).tokensPerSecond, 25);
});

test('infinite or bad token counts never make an infinite rate', () => {
  const t = R.normalizeTiming({ ...timing, tokensOut: Infinity, tokensIn: NaN });
  assert.equal(t.tokensPerSecond, null);
  assert.equal(t.tokensOut, null);
  assert.equal(t.tokensIn, null);
  assert.equal(R.normalizeTiming({ ...timing, tokensOut: -5 }).tokensOut, null);
  assert.equal(R.normalizeTiming({ host: 'this-pc', wallSeconds: 1 }).tokensIn, null);
});

test('bad host or wall time is refused before anything is written', () => {
  const before = count(), runs = listRuns({ limit: 1000 }).length;
  for (const bad of [{ host: 'laptop' }, { wallSeconds: Infinity }, { wallSeconds: NaN }, { wallSeconds: -1 }, { wallSeconds: undefined }]) {
    assert.throws(() => mint({ timing: { ...timing, ...bad } }));
  }
  assert.equal(count(), before);
  assert.equal(listRuns({ limit: 1000 }).length, runs);
});

test('exported receipt holds the public key', () => {
  const { id } = mint();
  const dir = join(process.env.CHANDRA_DATA_DIR || 'data', 'forge-export-test');
  const file = R.exportForgeReceipt(id, dir);
  assert.ok(existsSync(file));
  const out = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(out.publicKeyHex, signingKey().publicKeyHex);
  assert.equal(out.deliverable, getReceipt(id).deliverable);
  assert.ok(out.receipt && out.howToVerify);
});
