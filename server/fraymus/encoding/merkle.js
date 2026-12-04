// Two Merkle tree variants:
// 1. Binary SHA-256 tree (forms.js) — standard content-addressable
// 2. FNV-1a 41-hash tree (fraymusComms.js) — lightweight, 32 blocks + 8 intermediate + 1 root
import { sha256Sync, fnv1a } from '../core/crypto.js';

// ═══ Binary SHA-256 Merkle (32-byte chunk tree), RFC 6962 shape ═══
// Leaf = SHA-256(0x00 || chunk), node = SHA-256(0x01 || left || right), and an odd node at the end of a
// level is carried up unchanged (the RFC 6962 split at the largest power of two below n). Until
// 2026-12-03 the tree used no prefixes and paired an odd node with itself, so a payload and the same
// payload with its last 32-byte chunk repeated had the same root (CVE-2012-2459 style), and a 64-byte
// chunk equal to two concatenated leaf hashes could stand in for an inner node. Roots made before that
// date differ from today's for the same data.
const LEAF = 0x00, NODE = 0x01;

function prefixed(tag, ...parts) {
  const out = new Uint8Array(1 + parts.reduce((n, x) => n + x.length, 0));
  out[0] = tag;
  let at = 1;
  for (const x of parts) { out.set(x, at); at += x.length; }
  return out;
}

// Tree hash over arbitrary leaves (each a Uint8Array). Empty list = SHA-256 of the empty string.
export function merkleTreeHash(leaves) {
  if (!Array.isArray(leaves)) throw new TypeError('merkleTreeHash expects an array of Uint8Array leaves');
  if (leaves.length === 0) return sha256Sync(new Uint8Array(0));
  let layer = leaves.map(l => sha256Sync(prefixed(LEAF, l)));
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i + 1 < layer.length; i += 2) next.push(sha256Sync(prefixed(NODE, layer[i], layer[i + 1])));
    if (layer.length % 2) next.push(layer[layer.length - 1]);
    layer = next;
  }
  return layer[0];
}

// Root of a byte string split into 32-byte chunks (the last may be shorter).
export function merkleRoot(u8) {
  if (!(u8 instanceof Uint8Array)) throw new TypeError('merkleRoot expects a Uint8Array');
  const leaves = [];
  for (let i = 0; i < u8.length; i += 32) leaves.push(u8.subarray(i, Math.min(i + 32, u8.length)));
  return merkleTreeHash(leaves);
}

// ═══ FNV-1a Merkle 41 (32 leaves → 8 intermediate → 1 root) ═══

export function merkle41(bytes) {
  const blocks = [];
  for (let i = 0; i < 32; i++) {
    const blk = new Uint8Array(32);
    const start = i * 32;
    const chunk = bytes.subarray ? bytes.subarray(start, start + 32) : bytes.slice(start, start + 32);
    if (chunk && chunk.length) blk.set(chunk, 0);
    blocks.push(fnv1a(blk));
  }
  const inter = [];
  for (let i = 0; i < 8; i++) {
    let acc = 0n;
    for (let j = 0; j < 4; j++) acc ^= blocks[i * 4 + j];
    inter.push(acc);
  }
  let root = 0n;
  for (const x of inter) root ^= x;
  const hashes = [
    ...blocks.map((h) => h.toString(16)),
    ...inter.map((h) => h.toString(16)),
    root.toString(16),
  ];
  return { hashes, root: root.toString(16), count: hashes.length };
}

export function merkleDivergence(a, b) {
  const ma = merkle41(a).hashes, mb = merkle41(b).hashes;
  const diff = [];
  for (let i = 0; i < Math.min(ma.length, mb.length); i++) {
    if (ma[i] !== mb[i]) diff.push(i);
  }
  return diff;
}
