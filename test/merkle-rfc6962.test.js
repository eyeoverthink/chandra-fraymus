// The SHA-256 Merkle tree follows RFC 6962, and the encoding tools that use it work.
// Until 2026-12-03 an odd node was paired with itself and no leaf/node prefixes were used, so a
// payload and the same payload with its last 32-byte chunk repeated had the same root.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { merkleRoot, merkleTreeHash } from '../server/fraymus/encoding/merkle.js';

const hex = u => Buffer.from(u).toString('hex');
const sha = (...parts) => createHash('sha256').update(Buffer.concat(parts.map(p => Buffer.from(p)))).digest();

// Independent reference: RFC 6962 section 2.1, written recursively from the definition.
function mth(leaves) {
  if (leaves.length === 0) return sha(Buffer.alloc(0));
  if (leaves.length === 1) return sha(Buffer.from([0]), leaves[0]);
  let k = 1; while (k * 2 < leaves.length) k *= 2;
  return sha(Buffer.from([1]), mth(leaves.slice(0, k)), mth(leaves.slice(k)));
}

test('matches the RFC 6962 definition for every size from 0 to 40', () => {
  for (let n = 0; n <= 40; n++) {
    const leaves = Array.from({ length: n }, (_, i) => Buffer.from(`leaf-${i}-${'x'.repeat(i % 7)}`));
    assert.equal(hex(merkleTreeHash(leaves.map(l => new Uint8Array(l)))), hex(mth(leaves)), `n=${n}`);
  }
});

test('matches the Certificate Transparency test tree (8 leaves)', () => {
  const leaves = ['', '00', '10', '2021', '3031', '40414243', '5051525354555657', '606162636465666768696a6b6c6d6e6f']
    .map(h => new Uint8Array(Buffer.from(h, 'hex')));
  assert.equal(hex(merkleTreeHash(leaves)), '5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328');
});

test('repeating the last chunk no longer gives the same root', () => {
  const a = new Uint8Array(32).fill(1), b = new Uint8Array(32).fill(2), c = new Uint8Array(32).fill(3);
  const three = new Uint8Array([...a, ...b, ...c]), four = new Uint8Array([...a, ...b, ...c, ...c]);
  assert.notEqual(hex(merkleRoot(three)), hex(merkleRoot(four)));
});

test('a leaf cannot stand in for an inner node', () => {
  const l0 = new Uint8Array(32).fill(7), l1 = new Uint8Array(32).fill(9);
  const node = merkleTreeHash([l0, l1]);
  // The two leaf hashes concatenated, offered as one 64-byte leaf.
  const fake = new Uint8Array([...sha(Buffer.from([0]), l0), ...sha(Buffer.from([0]), l1)]);
  assert.notEqual(hex(merkleTreeHash([fake])), hex(node));
});

test('merkleRoot chunks bytes into 32-byte leaves and refuses other input', () => {
  const data = new Uint8Array(70).map((_, i) => i);
  assert.equal(hex(merkleRoot(data)), hex(mth([data.subarray(0, 32), data.subarray(32, 64), data.subarray(64)].map(x => Buffer.from(x)))));
  assert.equal(hex(merkleRoot(new Uint8Array(0))), hex(sha(Buffer.alloc(0))));
  assert.throws(() => merkleRoot([new Uint8Array(1)]), TypeError);
});

test('the encoding tools work', async () => {
  const { createFraymusTools } = await import('../server/fraymus-tools.js');
  const tools = createFraymusTools();
  const run = (name, args) => tools.find(t => t.name === name).execute({ args }, {});
  const m = await run('fraymus.encode.merkle', { items: ['alpha', 'beta', 'gamma'] });
  assert.equal(m.sha256Root, hex(mth(['alpha', 'beta', 'gamma'].map(s => Buffer.from(s)))));
  assert.match(m.fnvRoot, /^[0-9a-f]+$/);
  const { allForms } = await import('../server/fraymus/encoding/forms.js');
  assert.equal((await allForms('hi')).input, 'hi');
  const all = await run('fraymus.encode.all', { data: 'hi' });
  assert.ok(all.formats.includes('merkleRoot'));
});

// sha256Sync had K[45] = 0xd6990623 (should be 0xd6990624) from the first commit until 2026-12-03.
test('sha256Sync is SHA-256, and the legacy hash is only accepted for old records', async () => {
  const { sha256HexSync, sha256HexSyncLegacy } = await import('../server/fraymus/core/crypto.js');
  for (const s of ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'x'.repeat(1000)]) {
    const u = new TextEncoder().encode(s);
    assert.equal(sha256HexSync(u), createHash('sha256').update(u).digest('hex'), `len ${s.length}`);
    assert.notEqual(sha256HexSyncLegacy(u), sha256HexSync(u));
  }
  const { forgePlasmid, digestPlasmid } = await import('../server/fraymus/encoding/plasmid.js');
  const fresh = digestPlasmid(forgePlasmid('hello plasmid', { name: 't', type: 'gene' }).dna);
  assert.equal(fresh.verified, true);
  assert.equal(fresh.legacyHash, false);
});
