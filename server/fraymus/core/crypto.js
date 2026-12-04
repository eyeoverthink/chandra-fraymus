// Unified cryptographic primitives — merged from v13.js (async) + fraymusComms.js (sync)
import { FNV_OFFSET, FNV_PRIME } from './constants.js';

// ── Hex conversion ──
export function hex(u8) {
  return Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function unhex(h) {
  return new Uint8Array((h.match(/../g) || []).map((x) => parseInt(x, 16)));
}

export function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
}

// ── SHA-256: async (Web Crypto, hardware-accelerated) ──
export async function sha256(data) {
  const buf = data instanceof ArrayBuffer ? data : data.buffer
    ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
    : new TextEncoder().encode(data);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
}

export async function sha256hex(data) {
  return hex(await sha256(data));
}

// ── SHA-256: sync (pure JS, zero dependencies) ──
const SHA_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// K[45] was 0xd6990623 until 2026-12-03 (it is 0xd6990624: the cube root of the 46th prime), so
// sha256Sync never produced SHA-256. Records written before the fix (carbon checkpoints, plasmid
// payload hashes) carry the old value; sha256HexSyncLegacy() exists only so their verifiers can
// recognise them. Never use it to make a new hash.
const SHA_K_LEGACY = SHA_K.slice(); SHA_K_LEGACY[45] = 0xd6990623;

const rotr = (x, n) => (x >>> n) | (x << (32 - n));

export function sha256Sync(bytes) { return sha256Rounds(bytes, SHA_K); }

export function sha256HexSyncLegacy(bytes) { return hex(sha256Rounds(bytes, SHA_K_LEGACY)); }

function sha256Rounds(bytes, K) {
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const rem = (bytes.length + 1 + 8) % 64;
  const zeros = rem ? 64 - rem : 0;
  const msg = new Uint8Array(bytes.length + 1 + zeros + 8);
  msg.set(bytes, 0);
  msg[bytes.length] = 0x80;
  const dv = new DataView(msg.buffer);
  dv.setBigUint64(msg.length - 8, BigInt(bytes.length) * 8n, false);
  for (let i = 0; i < msg.length; i += 64) {
    const w = new Uint32Array(64);
    for (let j = 0; j < 16; j++) w[j] = dv.getUint32(i + j * 4, false);
    for (let j = 16; j < 64; j++) {
      const s0 = rotr(w[j - 15], 7) ^ rotr(w[j - 15], 18) ^ (w[j - 15] >>> 3);
      const s1 = rotr(w[j - 2], 17) ^ rotr(w[j - 2], 19) ^ (w[j - 2] >>> 10);
      w[j] = (w[j - 16] + s0 + w[j - 7] + s1) | 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let j = 0; j < 64; j++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[j] + w[j]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0;
    H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0;
    H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, H[i], false);
  return out;
}

export function sha256HexSync(bytes) {
  return hex(sha256Sync(bytes));
}

// ── FNV-1a 64-bit ──
export function fnv1a(bytes) {
  let h = FNV_OFFSET;
  for (const b of bytes) {
    h ^= BigInt(b);
    h = (h * FNV_PRIME) & 0xFFFFFFFFFFFFFFFFn;
  }
  return h;
}

// FNV-1a for strings (used in hive DNA matrix)
export function fnv1aStr(str) {
  const enc = new TextEncoder().encode(str);
  return fnv1a(enc);
}

// ── CRC32 (ZIP polynomial 0xEDB88320) ──
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xEDB88320 ^ (c >>> 1)) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// ── Canonical JSON (deterministic key order for signing) ──
export function canonical(obj) {
  return JSON.stringify(obj, Object.keys(obj).sort());
}

// ── Byte utilities ──
export function concat(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

export function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
