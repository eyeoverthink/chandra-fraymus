// Round 20, fourth fix round (ruling 2): images are stripped by KEEPING known-good parts, not by deleting known-bad ones.
// PNG keeps IHDR, PLTE, tRNS, IDAT, IEND (+ gAMA, sRGB, cHRM) and nothing after IEND; JPEG keeps SOI, DQT, DHT, SOFn, DRI, SOS with
// its entropy data and RSTn, and EOI, and nothing after EOI; GIF and WebP use keep-lists too; a format that cannot be rebuilt is
// removed in phi mode. base64 is normalised (whitespace, URL-safe alphabet, missing padding) before decoding; a blob that claims
// to be an image and cannot be read is removed. Our own images (no reviewer case reused).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhiSeal } from '../server/privacy/phi-seal.js';

const seal = (t, mode = 'phi') => createPhiSeal({ mode }).sealText(t);
const SECRET = 'Lena Ortiz MRN 7734521';
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = b => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = () => Buffer.concat([SIG, chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])), chunk('sRGB', Buffer.from([0])),
  chunk('prVt', Buffer.from('Patient ' + SECRET, 'latin1')), chunk('tEXt', Buffer.from('Author\0' + SECRET, 'latin1')), chunk('iCCP', Buffer.from('Lena Ortiz profile\0\0x', 'latin1')),
  chunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x60, 0x60, 0x60, 0, 0, 0, 4, 0, 1])), chunk('IEND', Buffer.alloc(0)), Buffer.from('trailer ' + SECRET, 'latin1')]);
const seg = (marker, data) => { const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(data.length + 2, 2); return Buffer.concat([h, data]); };
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
  seg(0xe1, Buffer.from('Exif\0\0MM\0*Artist ' + SECRET, 'latin1')), seg(0xe2, Buffer.from('MPF\0' + SECRET, 'latin1')), seg(0xfe, Buffer.from(SECRET, 'latin1')),
  seg(0xdb, Buffer.alloc(65, 1)), seg(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0])), seg(0xc4, Buffer.from([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
  seg(0xdd, Buffer.from([0, 4])),
  Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0xff, 0xd9]),
  Buffer.from('MPF trailer Patient ' + SECRET, 'latin1')]);
const gif = () => Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0x80, 0, 0]), Buffer.from([0, 0, 0, 255, 255, 255]),
  Buffer.from([0x21, 0xfe, 22]), Buffer.from(SECRET, 'latin1'), Buffer.from([0]),
  Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0', 'latin1'), Buffer.from([3, 1, 0, 0, 0]),
  Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0', 'latin1'), Buffer.from([22]), Buffer.from(SECRET, 'latin1'), Buffer.from([0]),
  Buffer.from([0x21, 0xf9, 4, 0, 0, 0, 0, 0]), Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0]), Buffer.from([2, 2, 0x4c, 0x01, 0]), Buffer.from([0x3b]), Buffer.from('after ' + SECRET, 'latin1')]);
const riffChunk = (type, data) => { const h = Buffer.alloc(8); h.write(type, 0, 'latin1'); h.writeUInt32LE(data.length, 4); return Buffer.concat([h, data, data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]); };
const webp = () => { const body = Buffer.concat([riffChunk('VP8X', Buffer.from([0x2c, 0, 0, 0, 0, 0, 0, 0, 0, 0])), riffChunk('ICCP', Buffer.from('profile ' + SECRET, 'latin1')),
  riffChunk('VP8 ', Buffer.from([0x30, 0x01, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0])), riffChunk('EXIF', Buffer.from('MM\0*' + SECRET, 'latin1')), riffChunk('pRiV', Buffer.from(SECRET, 'latin1'))]);
  const h = Buffer.from('RIFF0000WEBP', 'latin1'); h.writeUInt32LE(body.length + 4, 4); return Buffer.concat([h, body]); };
const out = (s, re = /base64,([A-Za-z0-9+/=_-]+)/) => Buffer.from((s.match(re)?.[1] || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const pngChunks = b => { const t = []; let p = 8; while (p + 12 <= b.length) { const n = b.readUInt32BE(p); t.push(b.toString('latin1', p + 4, p + 8)); p += 12 + n; } return { types: t, end: p }; };
const noSecret = (b, what) => { for (const x of ['Ortiz', '7734521']) assert.ok(!b.toString('latin1').includes(x), `${what}: ${x} left`); };

test('r20 image: PNG keeps only IHDR, sRGB/gAMA/cHRM, PLTE, tRNS, IDAT, IEND and nothing after IEND', () => {
  const b = out(seal(`photo data:image/png;base64,${png().toString('base64')}`));
  noSecret(b, 'png');
  const { types, end } = pngChunks(b);
  assert.deepEqual(types, ['IHDR', 'sRGB', 'IDAT', 'IEND']);
  assert.equal(end, b.length, 'nothing after IEND');
});

test('r20 image: JPEG keeps SOI, DQT, SOF, DHT, DRI, SOS + entropy data (RSTn, stuffed bytes) and EOI; no APPn, COM or trailer', () => {
  const b = out(seal(`photo data:image/jpeg;base64,${jpeg().toString('base64')}`));
  noSecret(b, 'jpeg');
  assert.equal(b[0], 0xff); assert.equal(b[1], 0xd8);
  assert.equal(b[b.length - 2], 0xff); assert.equal(b[b.length - 1], 0xd9, 'ends at EOI');
  const markers = []; for (let i = 0; i < b.length - 1; i++) if (b[i] === 0xff && b[i + 1] !== 0 && b[i + 1] !== 0xff) markers.push(b[i + 1]);
  for (const m of [0xdb, 0xc0, 0xc4, 0xdd, 0xda, 0xd0]) assert.ok(markers.includes(m), `marker ${m.toString(16)} kept`);
  for (const m of [0xe0, 0xe1, 0xe2, 0xfe]) assert.ok(!markers.includes(m), `marker ${m.toString(16)} dropped`);
});

test('r20 image: GIF and WebP are rebuilt from keep-lists; TIFF and unreadable images are removed in phi mode', () => {
  const g = out(seal(`anim data:image/gif;base64,${gif().toString('base64')}`));
  noSecret(g, 'gif');
  assert.equal(g.toString('latin1', 0, 6), 'GIF89a'); assert.equal(g[g.length - 1], 0x3b, 'ends at the trailer');
  const w = out(seal(`pic data:image/webp;base64,${webp().toString('base64')}`));
  noSecret(w, 'webp');
  assert.equal(w.toString('latin1', 0, 4), 'RIFF'); assert.equal(w.toString('latin1', 8, 12), 'WEBP');
  assert.ok(w.includes(Buffer.from('VP8 ', 'latin1')), 'webp picture data kept');
  assert.equal(w[20] & 0x2c, 0, 'VP8X ICC / EXIF / XMP flags cleared');
  const tiff = Buffer.concat([Buffer.from('II*\0\x08\0\0\0', 'latin1'), Buffer.from([1, 0, 0x0e, 0x01, 2, 0, 12, 0, 0, 0, 26, 0, 0, 0, 0, 0, 0, 0]), Buffer.from('Ortiz 773452', 'latin1')]);
  const t = seal(`scan data:image/tiff;base64,${tiff.toString('base64')}`);
  assert.ok(!t.includes(tiff.toString('base64')) && /image removed/i.test(t), 'tiff removed');
  // a blob that says it is an image but is not one we can rebuild
  const junk = Buffer.from('not really an image, Patient ' + SECRET + ' padding padding', 'latin1').toString('base64');
  const j = seal(`see data:image/png;base64,${junk}`);
  assert.ok(!j.includes(junk) && /image removed/i.test(j), 'unreadable image removed');
  // pii mode leaves images as they are
  const p = png().toString('base64');
  assert.ok(seal(`x data:image/png;base64,${p}`, 'pii').includes(p));
});

test('r20 image: base64 is normalised (URL-safe, missing padding, whitespace, non-canonical last character) before decoding', () => {
  const j = jpeg(); // length chosen so the base64 has padding and a last character with spare bits
  const std = j.toString('base64');
  const urlNoPad = std.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  noSecret(out(seal(`a data:image/jpeg;base64,${urlNoPad}`)), 'base64url, no padding');
  const spaced = std.replace(/(.{40})/g, '$1 \n ');
  noSecret(out(seal(`b data:image/jpeg;base64,${spaced}`).replace(/base64,([A-Za-z0-9+/=\s]+)/, (m, x) => 'base64,' + x.replace(/\s/g, ''))), 'whitespace');
  // set the spare bits in the last character before the padding (Buffer decodes it the same; a strict re-encode differs)
  const m = /([A-Za-z0-9+/])(=+)$/.exec(std);
  assert.ok(m, 'test image base64 has padding');
  const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const spare = m[2].length === 2 ? 15 : 3;
  const bumped = std.slice(0, m.index) + ALPHA[ALPHA.indexOf(m[1]) | spare] + m[2];
  assert.notEqual(bumped, std);
  noSecret(out(seal(`c data:image/jpeg;base64,${bumped}`)), 'non-canonical base64');
  // a bare blob (no data: prefix) that decodes to an image is rebuilt too
  noSecret(out(seal(`blob ${png().toString('base64')}`), /blob ([A-Za-z0-9+/=]+)/), 'bare png');
});
