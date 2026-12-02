// Chandra Library sync: builds and places only on change, checks every step, never reports success it did not see.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  createLibrarySync, decide, parsePlaceOutput, servedSignature, PLACE_SCRIPT, BOOK_NAME,
} from '../server/media/chandra-library-sync.js';
import { bookSignature } from '../scripts/build-chandra-zim.mjs';

const SIG_A = 'a'.repeat(64), SIG_B = 'b'.repeat(64), HASH = 'c'.repeat(64);
const page = sig => `<!doctype html><html><head><meta name="chandra-signature" content="${sig}"><title>x</title></head></html>`;

function world({ signature = SIG_A, sha = HASH, served = signature, placeOut, rescanFails = false } = {}) {
  const calls = [];
  const deps = {
    collect: async () => { calls.push('collect'); return { name: 'chandra_en_library_2026-12', pages: 88, signature }; },
    build: async () => { calls.push('build'); return { name: 'chandra_en_library_2026-12', zim: 'x.zim', bytes: 5e6, sha256: HASH, signature, pages: 88, counts: { films: 42 } }; },
    stage: async () => { calls.push('stage'); },
    place: async () => { calls.push('place'); return placeOut ?? `RETIRED chandra_en_library_2026-11.zim\nPLACED ${sha} 5000000\n`; },
    rescan: async () => { calls.push('rescan'); if (rescanFails) throw new Error('NOMAD answered 500 to the rescan'); return { before: 42, after: 42 }; },
    served: async () => { calls.push('served'); return page(served); },
  };
  const d = new Database(':memory:');
  return { calls, d, sync: createLibrarySync({ d, ...deps, log: {} }) };
}

test('places a changed book through every step, then skips until it changes again', async () => {
  const w = world();
  const first = await w.sync.sync();
  assert.equal(first.status, 'placed');
  assert.equal(first.reason, 'never placed by this sync');
  assert.deepEqual(first.retired, ['chandra_en_library_2026-11.zim']);
  assert.deepEqual(w.calls, ['collect', 'build', 'stage', 'place', 'rescan', 'served']);

  w.calls.length = 0;
  const second = await w.sync.sync();
  assert.equal(second.status, 'skipped');
  assert.deepEqual(w.calls, ['collect'], 'an unchanged book is not even built');
  assert.equal((await w.sync.sync({ force: true })).status, 'placed', 'force places anyway');
});

test('a copy whose hash differs is not placed and the run says so', async () => {
  const w = world({ placeOut: `HASH MISMATCH ${'d'.repeat(64)}\n` });
  const r = await w.sync.sync();
  assert.equal(r.status, 'failed');
  assert.equal(r.step, 'place');
  assert.match(r.reason, /different SHA-256/);
  assert.ok(!w.calls.includes('rescan'));
  assert.equal(w.sync.lastPlaced(), null, 'a failed run never counts as placed, so the next one tries again');
});

test('Kiwix still serving an older build is a failure, not a success', async () => {
  const w = world({ served: SIG_B });
  const r = await w.sync.sync();
  assert.equal(r.status, 'failed');
  assert.equal(r.step, 'verify');
  assert.match(r.reason, /older build/);
  const failedRescan = await world({ rescanFails: true }).sync.sync();
  assert.equal(failedRescan.step, 'rescan');
});

test('one run at a time; history records each step', async () => {
  const w = world();
  const [a, b] = await Promise.all([w.sync.sync(), w.sync.sync()]);
  assert.equal(a.id, b.id, 'a second call while running joins the running one');
  const h = w.sync.history();
  assert.equal(h.length, 1);
  assert.equal(h[0].status, 'placed');
  assert.deepEqual(h[0].detail.counts, { films: 42 });
});

test('pure parts: decisions, script output, served page, signature, script safety', () => {
  assert.equal(decide({ signature: SIG_A, lastPlaced: SIG_A }).build, false);
  assert.equal(decide({ signature: SIG_A, lastPlaced: SIG_B }).reason, 'the book changed');
  const out = parsePlaceOutput(`RETIRED a.zim\nRETIRED b.zim\nPLACED ${HASH} 123\n`);
  assert.deepEqual(out, { placed: true, sha256: HASH, bytes: 123, mismatch: null, retired: ['a.zim', 'b.zim'] });
  assert.equal(servedSignature(page(SIG_B)), SIG_B);
  assert.equal(servedSignature('<html>no stamp</html>'), null);
  assert.ok(BOOK_NAME.test('chandra_en_library_2026-12') && !BOOK_NAME.test('chandra_en_library_2026-12; rm -rf /'));
  // the signature follows content, not order, and changes when any page changes
  const p1 = [{ path: 'b', title: 'B', html: 'two' }, { path: 'a', title: 'A', html: 'one' }];
  assert.equal(bookSignature(p1), bookSignature([...p1].reverse()));
  assert.notEqual(bookSignature(p1), bookSignature([{ ...p1[0], html: 'changed' }, p1[1]]));
  // older editions are moved aside, never deleted; the hash is checked before anything is copied
  assert.ok(PLACE_SCRIPT.indexOf('HASH MISMATCH') < PLACE_SCRIPT.indexOf('cp "$SRC"'));
  assert.match(PLACE_SCRIPT, /mv -f "\$f" \/root\/chandra-library-retired\//);
  assert.doesNotMatch(PLACE_SCRIPT, /rm -f? ?"\$f"|rm -rf "\$ZIMDIR/);
});
