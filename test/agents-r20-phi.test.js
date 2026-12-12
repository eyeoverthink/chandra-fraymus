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
  seg(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0])),   // round 4: a frame header, so the JPEG can be rebuilt
  Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34, 0xff, 0xd9])]);

test('r20 PHI: image metadata is stripped from well-formed PNG and JPEG payloads; the picture data stays', () => {
  // round 4 (ruling 2): a JPEG is rebuilt from SOI, DQT, DHT, SOFn, SOS and EOI only, so APP0 (JFIF) is dropped too
  for (const [kind, buf, keep] of [['png', realPng(), ['IHDR', 'IDAT', 'IEND']], ['jpeg', realJpeg(), ['\xff\xdb', '\xff\xc0', '\xff\xda']]]) {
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

// round 20 follow-up: TIFF, GIF (stripped) and HEIC (refused in phi mode: it cannot be stripped safely without a native library)
function tiffWithMeta() {
  const strs = { artist: Buffer.from('Dr Helen Okafor\0', 'latin1'), desc: Buffer.from('Patient Maria Gonzalez MRN 004512367\0', 'latin1'), gpsText: Buffer.from('ASCII\0\0\0Helsinki clinic roof', 'latin1') };
  // layout: header(8) | IFD0 (2 + 4*12 + 4 = 54) at 8 | GPS IFD (2 + 1*12 + 4 = 18) at 62 | data at 80
  const buf = Buffer.alloc(80 + strs.artist.length + strs.desc.length + strs.gpsText.length);
  buf.write('II', 0, 'latin1'); buf.writeUInt16LE(42, 2); buf.writeUInt32LE(8, 4);
  let data = 80;
  const put = b => { const o = data; b.copy(buf, o); data += b.length; return o; };
  const aOff = put(strs.artist), dOff = put(strs.desc), gOff = put(strs.gpsText);
  const entry = (at, tag, type, count, value) => { buf.writeUInt16LE(tag, at); buf.writeUInt16LE(type, at + 2); buf.writeUInt32LE(count, at + 4); buf.writeUInt32LE(value, at + 8); };
  buf.writeUInt16LE(4, 8);
  entry(10, 256, 3, 1, 1);                               // ImageWidth = 1
  entry(22, 270, 2, strs.desc.length, dOff);             // ImageDescription
  entry(34, 315, 2, strs.artist.length, aOff);           // Artist
  entry(46, 34853, 4, 1, 62);                            // GPS IFD
  buf.writeUInt32LE(0, 58);
  buf.writeUInt16LE(1, 62);
  entry(64, 27, 7, strs.gpsText.length, gOff);           // GPSProcessingMethod
  buf.writeUInt32LE(0, 76);
  return buf;
}
function gifWithMeta() {
  const head = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0x80, 0, 0]), Buffer.from([0, 0, 0, 255, 255, 255])]);
  const comment = Buffer.concat([Buffer.from([0x21, 0xfe]), Buffer.from([30]), Buffer.from('Patient Maria Gonzalez 00451236'.slice(0, 30), 'latin1'), Buffer.from([0])]);
  const xmpTxt = Buffer.from('<dc:creator>Helen Okafor</dc:creator>', 'latin1');
  const xmp = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('XMP DataXMP', 'latin1'), Buffer.from([xmpTxt.length]), xmpTxt, Buffer.from([0])]);
  const gce = Buffer.from([0x21, 0xf9, 4, 0, 0, 0, 0, 0]);
  const img = Buffer.concat([Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0]), Buffer.from([2, 2, 0x4c, 0x01, 0]), Buffer.from([0x3b])]);
  return Buffer.concat([head, comment, xmp, gce, img]);
}
test('r20 PHI follow-up: TIFF and GIF metadata are stripped, the picture structure stays; HEIC is refused in phi mode', () => {
  const tiff = seal(`scan data:image/tiff;base64,${tiffWithMeta().toString('base64')}`);
  // round 4 (ruling 2): a TIFF is not rebuilt here, so phi mode removes it (it was zeroed in place before)
  for (const secret of ['Okafor', 'Gonzalez', '004512367', 'Helsinki']) assert.ok(!tiff.includes(secret), `tiff: ${secret}`);
  assert.ok(!tiff.includes(tiffWithMeta().toString('base64')) && /image removed: TIFF/i.test(tiff), 'tiff removed');
  const gif = seal(`anim data:image/gif;base64,${gifWithMeta().toString('base64')}`);
  const g = Buffer.from(gif.match(/base64,([A-Za-z0-9+/=]+)/)?.[1] || '', 'base64').toString('latin1');
  for (const secret of ['Gonzalez', 'Okafor', 'XMP DataXMP']) assert.ok(!g.includes(secret), `gif: ${secret}`);
  assert.ok(g.startsWith('GIF89a') && g.endsWith(';') && g.includes('\x2c'), 'gif header, image and trailer kept');
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic\0\0\0\0mif1heic', 'latin1'), Buffer.from('....Exif\0\0MM\0*Artist Maria Gonzalez GPS 40.7128', 'latin1')]).toString('base64');
  const h = seal(`photo data:image/heic;base64,${heic}`);
  assert.ok(!h.includes(heic), 'the HEIC payload is not kept');
  assert.match(h, /HEIC/i); assert.match(h, /removed|not kept|refused/i);
  assert.ok(seal(`photo data:image/heic;base64,${heic}`, 'pii').includes(heic), 'pii mode leaves it');
});

test('r20 PHI review follow-up: Rx numbers with suffixes and stacked label lines are sealed', () => {
  assert.deepEqual(leaks('RX 0071234-03 | SMITH, ALAN P | LISINOPRIL 10MG', ['0071234']), []);
  assert.deepEqual(leaks('Rx# 51234/04  Qty 60', ['51234']), []);
  assert.deepEqual(leaks('Rx No. 778812-1 refills 2', ['778812']), []);
  const stacked = 'WALGREENS PHARMACY\nNAKAMURA\nKENJI T\nRX 7710345\nATORVASTATIN 20MG\nQty 30  Refills 2';
  assert.deepEqual(leaks(stacked, ['NAKAMURA', 'KENJI', '7710345']), []);
  const stacked2 = 'Okonkwo\nAdaeze\nRx 3301298-02\nTake 1 tablet daily\nQty: 90';
  assert.deepEqual(leaks(stacked2, ['Okonkwo', 'Adaeze', '3301298']), []);
  // short lines that are not names stay as written, with and without a label word near them ("Groceries / Milk / Bread" was
  // already read as a name by the round-10 capitalised-run rule before this round, so lines that rule leaves alone are used)
  for (const plain of ['shopping list:\nmilk\nbread\neggs', 'Refills are free this month\nCall us\nThanks']) assert.equal(seal(plain), plain);
});

test('r20 PHI (review 2): "Prescription #ID for Name", OCR R× labels, wrapped base64 images and any-brand HEIF', () => {
  assert.deepEqual(leaks('Prescription #B-447120 for Mwangi, Wanjiru - metformin 500 mg', ['447120', 'Mwangi', 'Wanjiru']), []);
  assert.deepEqual(leaks('rx 6610284 for sara lindqvist, take 2 tabs nightly', ['6610284', 'lindqvist', 'sara']), []);
  assert.deepEqual(leaks('R× 5530912 PETROV, IVAN  simvastatin 40mg', ['5530912', 'PETROV', 'IVAN']), []);
  const wrapped = realPng().toString('base64').replace(/(.{76})/g, '$1\n');
  const s = seal(`scan data:image/png;base64,${wrapped}`);
  const b = (s.match(/base64,([A-Za-z0-9+/=\r\n]+)/)?.[1] || '').replace(/\s/g, '');
  assert.ok(!Buffer.from(b, 'base64').toString('latin1').includes('Okafor'), 'wrapped png: author stripped');
  const heif = Buffer.concat([Buffer.from([0, 0, 0, 28]), Buffer.from('ftypiso8\0\0\0\0mif1heicmiaf', 'latin1'), Buffer.from('....Exif\0\0MM\0*Artist Jun Tanaka', 'latin1')]).toString('base64');
  const h = seal(`photo data:image/heif;base64,${heif}`);
  assert.ok(!h.includes(heif) && !h.includes('Tanaka'), 'iso8 HEIF removed');
});
