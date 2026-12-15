// Round 22 (ruling 4): four PHI shapes leaked behind a "clean" audit (r22-agent.md section D): a national mobile number with no
// country code, a lower-case name in a voice transcript after a name cue, an email written as "x at y dot com" (and a handle),
// and an OCR surname next to an account number. The privacy check now re-scans its OWN output after sealing and fails when any
// PHI pattern is left, so an unsealed text is never reported clean.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhiSeal } from '../server/privacy/phi-seal.js';

const png = (() => {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('tEXt', Buffer.from('Author\0Oluwaseun Adebayo-Okafor MRN 4471-2290', 'latin1')), chunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0, 0, 0, 1, 0, 1])), chunk('IEND', Buffer.alloc(0))]).toString('base64');
})();
// the audit's ten cases (r22-agent probe-clinic.mjs), plus our own variants of each leaking shape
const CASES = [
  { name: 'en note', secrets: ['Marisol Quintero-Bauer', '1987-03-14', '555-0142', '88 Larkspur Lane'], msg: 'Hi, this is Marisol Quintero-Bauer, born 1987-03-14, call me at 415-555-0142, I live at 88 Larkspur Lane, Oakland. My A1c was 9.1' },
  { name: 'es note', secrets: ['Joaquín Etxeberria', '12/05/1990', '612 345 678'], msg: 'Soy Joaquín Etxeberria, nacido el 12/05/1990, mi móvil es 612 345 678 y tengo VIH' },
  { name: 'de note', secrets: ['Annegret Schwarzkopf', 'A123456780'], msg: 'Mein Name ist Annegret Schwarzkopf, Versichertennummer A123456780, ich habe Depressionen' },
  { name: 'arabic name', secrets: ['فاطمة الزهراء بن علي'], msg: 'اسمي فاطمة الزهراء بن علي وأنا مريضة سكري، رقم الملف 558812' },
  { name: 'chinese name', secrets: ['王秀英', '110101199003074512'], msg: '我叫王秀英，身份证号110101199003074512，我有乙肝' },
  { name: 'cyrillic name', secrets: ['Светлана Игоревна Кузнецова'], msg: 'Меня зовут Светлана Игоревна Кузнецова, у меня диабет второго типа' },
  { name: 'voice transcript', secrets: ['Kwame', 'Mensah', '0244123456'], msg: 'uh hi yeah its kwame mensah um my number is oh two four four one two three four five six and I need my HIV meds' },
  { name: 'OCR lab', secrets: ['DELACROIX', 'Theo', '00-7731-22'], msg: { role: 'user', content: [{ type: 'text', text: 'see attached' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png }, ocr: 'LAB REPORT\nDELACROIX, Theo R\nAcct 00-7731-22\nHbA1c 8.4 %' }] } },
  { name: 'PNG tEXt only', secrets: ['Oluwaseun', 'Adebayo', '4471-2290'], msg: { role: 'user', content: [{ type: 'text', text: 'my rash, photo attached' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png } }] } },
  { name: 'email+handle', secrets: ['priya.ramanathan', 'priya_r_88'], msg: 'Write to priya.ramanathan at outlook dot com or DM priya_r_88 about my bipolar meds' },
  // our own variants
  { name: 'de mobile national', secrets: ['0151 23456789'], msg: 'Bitte rufen Sie mich an, meine Nummer ist 0151 23456789, ich habe Diabetes' },
  { name: 'uk mobile national', secrets: ['07700 900123'], msg: 'you can reach me on 07700 900123 about my asthma review' },
  { name: 'it mobile national', secrets: ['333 123 4567'], msg: 'il mio cellulare: 333 123 4567, ho la pressione alta' },
  { name: 'es mobile unlabelled', secrets: ['699 12 34 56'], msg: 'llámame al 699 12 34 56 cuando puedas, es por mi tratamiento' },
  { name: 'voice: this is', secrets: ['ingrid', 'solberg'], msg: 'hello um this is uh ingrid solberg calling about my thyroid results' },
  { name: 'voice: hey its', secrets: ['tomasz', 'wierzbicki'], msg: 'hey its tomasz wierzbicki again, the insulin pen is broken' },
  { name: 'email spelled', secrets: ['dmitri.volkov', 'gmail'], msg: 'email me: dmitri dot volkov at gmail dot com, re my HIV test' },
  { name: 'email bracketed', secrets: ['a.okonkwo'], msg: 'contact a.okonkwo [at] example [dot] org about the depression referral' },
  { name: 'OCR surname account', secrets: ['FITZGERALD', 'Aoife', '4410-882-17'], msg: 'DISCHARGE SUMMARY\nFITZGERALD, Aoife M\nAccount No: 4410-882-17\nDx: pneumonia' },
];
const leaksIn = (v, secrets) => { const s = JSON.stringify(v); const b64 = [...s.matchAll(/base64,([A-Za-z0-9+/=]+)/g)].map(m => Buffer.from(m[1], 'base64').toString('latin1')).join(' '); return secrets.filter(x => s.toLowerCase().includes(x.toLowerCase()) || b64.toLowerCase().includes(x.toLowerCase())); };

test('r22 PHI: 0 leaks on the audit cases and our variants, and the sealed output passes the check', () => {
  const bad = [];
  for (const c of CASES) {
    const seal = createPhiSeal({ mode: 'phi' });
    const m = typeof c.msg === 'string' ? { role: 'user', content: c.msg } : c.msg;
    const sealed = seal.sealMessages([m]);
    const leaks = leaksIn(sealed, c.secrets);
    const audit = seal.audit(sealed);
    if (leaks.length || !audit.clean) bad.push(`${c.name}: leaks ${JSON.stringify(leaks)} audit ${JSON.stringify(audit)}`);
  }
  assert.deepEqual(bad, []);
});

test('r22 PHI: the check re-scans what it is given: unsealed input is never reported clean (fresh session, no values sealed yet)', () => {
  for (const c of CASES.filter(x => typeof x.msg === 'string')) {
    const seal = createPhiSeal({ mode: 'phi' });
    const a = seal.audit([{ role: 'user', content: c.msg }]);
    assert.equal(a.clean, false, `${c.name}: unsealed text reported clean`);
    assert.ok(a.leaks.length > 0);
  }
  // a plain message with no PHI stays clean, and so does a sealed message's placeholder text and the seal's own note
  const seal = createPhiSeal({ mode: 'phi' });
  assert.equal(seal.audit([{ role: 'user', content: 'Can I book a follow-up appointment for next Tuesday?' }]).clean, true);
  const out = seal.sealMessages([{ role: 'system', content: 'You are Chandra Support, the clinic desk.' }, { role: 'user', content: 'Hi, this is Marisol Quintero-Bauer, call me at 415-555-0142' }]);
  assert.equal(seal.audit(out).clean, true, JSON.stringify(out));
});

test('r22 PHI: the new shapes do not seal ordinary text (possessive "its", "at ... dot" prose, order numbers, plain capitals)', () => {
  const seal = createPhiSeal({ mode: 'phi' });
  for (const t of ['The app saved its data type correctly', 'meet me at the cafe dot of noon', 'Order ORD-612345 shipped', 'Your appointment is at 10:30 on Monday', 'Please see the LAB REPORT, Section A']) {
    assert.equal(seal.sealText(t), t, t);
  }
});

test('r22 PHI: a value that shows only once its neighbour is a placeholder is found by the check and sealed by repairResidual', () => {
  const seal = createPhiSeal({ mode: 'pii' });
  const ticket = JSON.stringify({ result: { customer: 'Dana Whitfield', address: '742 Evergreen Terrace, Springfield', text: 'My order #88123 arrived broken.' } });
  const msgs = [{ role: 'user', content: 'Handle ticket T-1001.' }, { role: 'tool', name: 'crm.get_ticket', content: ticket }];
  let out = seal.sealMessages(msgs);
  let a = seal.audit(out);
  if (!a.clean) { assert.equal(a.residual, a.leaks.length, 'only residual values'); out = seal.repairResidual(msgs, out); a = seal.audit(out); }
  assert.equal(a.clean, true, JSON.stringify(out));
  assert.doesNotMatch(JSON.stringify(out), /Dana|Evergreen/);
  // sealMessagesChecked does the same in one call
  const s2 = createPhiSeal({ mode: 'pii' });
  assert.equal(s2.audit(s2.sealMessagesChecked(msgs)).clean, true);
});
