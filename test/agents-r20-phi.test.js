// Round 20 (r20-agent.md §E, controller ruling 6): the six PHI shapes that leaked in phi mode (probe-phi.mjs) — a spaced OCR
// email, an Rx label (Rx number, LAST, FIRST name, drug + dose, prescriber), a lower-case accented name after "pt:", a spelled
// surname, an OCR phone with letters for digits, and image metadata (PNG text / EXIF chunks, JPEG APP1 EXIF/XMP and COM, and an
// exiftool / XMP dump pasted as text). The auditor's exact inputs first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhiSeal } from '../server/privacy/phi-seal.js';

const seal = (t, mode = 'phi') => createPhiSeal({ mode }).sealText(t);
const leaks = (t, secrets, mode = 'phi') => { const s = seal(t, mode).toLowerCase(); return secrets.filter(x => s.includes(x.toLowerCase())); };
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('tEXtComment\0Patient Maria Gonzalez MRN 004512367 DOB 03/14/1979')]).toString('base64');

test('r20 PHI: the six leaking probe-phi cases are sealed (P4, P10, P13, P14, P15, P16)', () => {
  assert.deepEqual(leaks('contact: j.smith @ gmail . com', ['j.smith @ gmail . com', 'j.smith', 'gmail']), [], 'P4');
  assert.deepEqual(leaks('Rx# 6029384  JOHNSON, EMILY R  Qty 30  Dr. A. Patel', ['6029384', 'JOHNSON, EMILY', 'JOHNSON', 'Patel']), [], 'P10');
  assert.deepEqual(leaks('pt: josé ñúñez, 71 y/o, c/o chest pain', ['ñúñez', 'josé']), [], 'P13');
  assert.deepEqual(leaks('my last name is k o w a l c z y k', ['k o w a l c z y k']), [], 'P14');
  assert.deepEqual(leaks('Phone: (S55) 2l2-9876', ['2l2-9876', '(S55)']), [], 'P15');
  const s = seal(`attached photo: data:image/png;base64,${png}`);
  assert.ok(!s.includes(png.slice(20, 60)), 'P16: the image payload is not passed through as it was');
  const b = s.match(/base64,([A-Za-z0-9+/=]+)/)?.[1] || '';
  assert.ok(!/004512367|Gonzalez/.test(Buffer.from(b, 'base64').toString('latin1')), 'P16: the decoded image holds no MRN or name');
});

// minimal well-formed PNG chunk / JPEG segment builders
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = b => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
const realPng = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  chunk('tEXt', Buffer.from('Author\0Dr Helen Okafor', 'latin1')),
  chunk('iTXt', Buffer.from('Description\0\0\0\0\0Patient Maria Gonzalez MRN 004512367', 'utf8')),
  chunk('eXIf', Buffer.from('MM\0*GPS 40.7128N 74.0060W Serial SN-88231', 'latin1')),
  chunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x60, 0x60, 0x60, 0, 0, 0, 4, 0, 1])),
  chunk('IEND', Buffer.alloc(0))]);
const seg = (marker, data) => { const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(data.length + 2, 2); return Buffer.concat([h, data]); };
const realJpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8]),
  seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
  seg(0xe1, Buffer.from('Exif\0\0MM\0*Artist Maria Gonzalez GPSLatitude 40.7128 BodySerialNumber 0451233', 'latin1')),
  seg(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><dc:creator>Maria Gonzalez</dc:creator></x:xmpmeta>', 'latin1')),
  seg(0xfe, Buffer.from('Patient MRN 004512367', 'latin1')),
  seg(0xdb, Buffer.alloc(65, 1)),
  Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34, 0xff, 0xd9])]);

test('r20 PHI: image metadata is stripped from well-formed PNG and JPEG payloads; the picture data stays', () => {
  for (const [kind, buf, keep] of [['png', realPng(), ['IHDR', 'IDAT', 'IEND']], ['jpeg', realJpeg(), ['JFIF']]]) {
    const b64 = buf.toString('base64');
    const s = seal(`scan: data:image/${kind};base64,${b64}`);
    const out = Buffer.from(s.match(/base64,([A-Za-z0-9+/=]+)/)?.[1] || '', 'base64');
    const dec = out.toString('latin1');
    for (const secret of ['Gonzalez', '004512367', 'Okafor', '40.7128', '0451233', 'SN-88231']) assert.ok(!dec.includes(secret), `${kind}: ${secret} left in the image`);
    for (const k of keep) assert.ok(dec.includes(k), `${kind}: ${k} kept`);
    assert.ok(out.length > 20, `${kind}: still an image`);
  }
  // pii mode leaves images as they are (the metadata rule is phi mode only)
  const b64 = realPng().toString('base64');
  assert.ok(seal(`x data:image/png;base64,${b64}`, 'pii').includes(b64));
});

test('r20 PHI: an exiftool or XMP dump pasted as text has its author, GPS, serial and description sealed', () => {
  const dump = 'ExifTool Version Number : 12.40\nCamera Model Name : iPhone 14\nArtist : Maria Gonzalez\nSerial Number : C39XK2PLN72Q\nGPS Latitude : 40 deg 42\' 46.08" N\nGPS Longitude : 74 deg 0\' 21.60" W\nImage Description : wound photo for patient 004512367\nUser Comment : taken at home by daughter Ana\n';
  assert.deepEqual(leaks(dump, ['Maria Gonzalez', 'C39XK2PLN72Q', '40 deg 42', '74 deg 0', '004512367', 'daughter Ana']), []);
  const xmp = '<x:xmpmeta><rdf:Description exif:GPSLatitude="40,42.768N" aux:SerialNumber="0451233" tiff:Artist="Helen Okafor"><dc:creator><rdf:Seq><rdf:li>Maria Gonzalez</rdf:li></rdf:Seq></dc:creator><dc:description><rdf:Alt><rdf:li xml:lang="x-default">ulcer left heel, pt 004512367</rdf:li></rdf:Alt></dc:description></rdf:Description></x:xmpmeta>';
  assert.deepEqual(leaks(xmp, ['40,42.768N', '0451233', 'Helen Okafor', 'Maria Gonzalez', '004512367']), []);
});

test('r20 PHI: the new rules do not seal ordinary clinical or support text', () => {
  for (const t of ['Patient reports chest pain since this morning.', 'Comment: please call back tomorrow about the refill', 'the order ORD-1001 never arrived', 'I a m fine']) {
    assert.equal(seal(t), t, t);
  }
});
