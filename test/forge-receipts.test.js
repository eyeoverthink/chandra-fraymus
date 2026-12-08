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
  // never the repo's data/ folder: config.js gives every test process a scratch CHANDRA_DATA_DIR, so unset means something is wrong
  if (!process.env.CHANDRA_DATA_DIR) throw new Error('CHANDRA_DATA_DIR is not set: refusing to export into the repo data folder');
  const dir = join(process.env.CHANDRA_DATA_DIR, 'forge-export-test');
  const file = R.exportForgeReceipt(id, dir);
  assert.ok(existsSync(file));
  const out = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(out.publicKeyHex, signingKey().publicKeyHex);
  assert.equal(out.deliverable, getReceipt(id).deliverable);
  assert.ok(out.receipt && out.howToVerify);
});

test('hardware over 100 characters and detail over 16 KB are validation refusals that write nothing', () => {
  const before = count(), runs = listRuns({ limit: 1000 }).length;
  const refusals = [
    () => mint({ timing: { ...timing, hardware: 'x'.repeat(R.MAX_HARDWARE_CHARS + 1) } }),
    () => mint({ detail: { blob: 'y'.repeat(R.MAX_DETAIL_BYTES) } }),
    () => mint({ timing: { ...timing, host: 'laptop' } }),
    () => mint({ step: 'nope' }),
  ];
  for (const f of refusals) {
    assert.throws(f, e => e instanceof R.ForgeValidationError && e.validation === true);
  }
  assert.equal(count(), before);
  assert.equal(listRuns({ limit: 1000 }).length, runs);
  // exactly at the caps is fine
  assert.ok(mint({ timing: { ...timing, hardware: 'h'.repeat(R.MAX_HARDWARE_CHARS) } }).id);
});

test('a forge_runs failure after minting returns runRecordError, and the receipt stands', () => {
  const runs = listRuns({ limit: 1000 }).length;
  const out = R.mintForgeReceipt({ step: 'seal', subject: 'run-row-fails', artifactSha256: 'ef'.repeat(32), timing },
    { recordRun: () => { throw new Error('disk full (forced)'); } });
  assert.match(out.id, /\S/);
  assert.equal(out.forgeRunId, null);
  assert.match(out.runRecordError, /disk full/);
  const r = getReceipt(out.id);
  assert.equal(r.kind, 'forge');
  assert.equal(verifyReceipt(r.receipt, r.deliverable).ok, true);
  assert.equal(listRuns({ limit: 1000 }).length, runs);
});
