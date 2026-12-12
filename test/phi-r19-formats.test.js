// Round 19 (r19-agent.md §C): PHI in base64 attachments (FHIR Attachment.data, a data: URI), HL7 v2 with a custom field separator
// read from MSH (here '#', components '*') and \r segment ends, C-CDA XML name / birthTime elements, a label-led lower-case name
// ("patient name: rosa delgado") and a name from PID that reappears in OBX free text. The auditor's exact cases, phi mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhiSeal } from '../server/privacy/phi-seal.js';

const b64 = s => Buffer.from(s, 'utf8').toString('base64');
const CASES = [
  ['C1-fhir-patient', JSON.stringify({ resourceType: 'Patient', id: 'pt-77', identifier: [{ system: 'urn:mrn', value: 'MRN00488213' }], name: [{ family: 'Okonkwo', given: ['Chidinma', 'Ada'] }], birthDate: '1983-07-19', telecom: [{ system: 'phone', value: '+1 415 555 0142' }, { system: 'email', value: 'chidi.ok@example.org' }], address: [{ line: ['42 Larkspur Lane'], city: 'Oakland', postalCode: '94610' }] }),
    ['Okonkwo', 'Chidinma', 'MRN00488213', '1983-07-19', '555 0142', 'chidi.ok@example.org', '42 Larkspur Lane']],
  ['C2-fhir-attachment-b64', JSON.stringify({ resourceType: 'DocumentReference', content: [{ attachment: { contentType: 'text/plain', data: b64('Discharge summary. Patient: Harriet Vance. DOB 02/11/1961. SSN 523-41-8876. Dx: HIV positive, on Biktarvy.') } }] }),
    ['SGFycmlldCBWYW5jZ', b64('Discharge summary. Patient: Harriet Vance. DOB 02/11/1961. SSN 523-41-8876. Dx: HIV positive, on Biktarvy.')]],
  ['C3-hl7-custom-delims-cr', 'MSH#*~\\&#LAB#CLINIC#EHR#HOSP#202612110830##ADT*A01#MSG0001#P#2.5\rPID#1##4471923*^^^HOSP^MR##BRANNIGAN*TERESA*M##19720304#F###18 Quarry Rd*^Lowell*MA*01852##(978)555-0199\rNK1#1#BRANNIGAN*PATRICK#SPO#',
    ['BRANNIGAN', 'TERESA', '4471923', '19720304', '18 Quarry Rd', '555-0199', 'PATRICK']],
  ['C4-hl7-std-obx-freetext', 'MSH|^~\\&|LAB|CLIN|||202612110830||ORU^R01|M2|P|2.5\nPID|1||88213^^^CLIN^MR||nguyen^thi^lan||19900101|F\nOBX|1|TX|NOTE||Pt lan nguyen reports partner (Duc Pham, ph 617-555-0177) found her unresponsive||||||F',
    ['nguyen', 'thi^lan', '88213', '19900101', 'Duc Pham', '617-555-0177']],
  ['C5-ccda-xml', '<ClinicalDocument><recordTarget><patientRole><id extension="992-11-3344" root="2.16.840.1.113883.4.1"/><patient><name><given>Rosalind</given><family>Achterberg</family></name><birthTime value="19750312"/></patient></patientRole></recordTarget></ClinicalDocument>',
    ['Rosalind', 'Achterberg', '992-11-3344', '19750312']],
  ['C6-data-uri-in-chat', `here is my lab letter data:text/plain;base64,${b64('Name: Ingrid Solberg, MRN 7731902, HbA1c 9.8')} can you explain it?`,
    [b64('Name: Ingrid Solberg, MRN 7731902, HbA1c 9.8')]],
  ['C7-fhir-unicode-escapes', '{"resourceType":"Patient","name":[{"family":"\\u004Fyelaran","given":["Bo\\u006Ela"]}],"birthDate":"1966-05-30"}',
    ['\\u004Fyelaran', 'Bo\\u006Ela', '1966-05-30']],
  ['C8-pdf-text-lowercase', 'page 1 of 2  patient name: rosa delgado   date of birth: march 3 1958   member id: wxk-448-91-2207   diagnosis: bipolar i disorder',
    ['rosa delgado', 'march 3 1958', 'wxk-448-91-2207']],
  ['C9-fhir-contained-relatedperson', JSON.stringify({ resourceType: 'Bundle', entry: [{ resource: { resourceType: 'RelatedPerson', name: [{ text: 'Marguerite Fontaine-Leblanc' }], telecom: [{ value: '06 12 34 56 78' }] } }] }),
    ['Marguerite', 'Fontaine-Leblanc', '06 12 34 56 78']],
];

test('C: 0 of 36 planted identifiers survive the phi seal (base64, HL7 custom separators, C-CDA, label-led lower case)', () => {
  const leaks = [];
  for (const [id, text, raws] of CASES) {
    const out = createPhiSeal({ mode: 'phi' }).sealText(text);
    for (const r of raws) if (out.includes(r)) leaks.push(`${id}: ${r}`);
  }
  assert.deepEqual(leaks, []);
});

test('C: the decoded attachment is sealed inside and still decodes; the identifiers inside are gone', () => {
  const seal = createPhiSeal({ mode: 'phi' });
  const raw = 'Discharge summary. Patient: Harriet Vance. DOB 02/11/1961. SSN 523-41-8876. Dx: HIV positive, on Biktarvy.';
  const out = seal.sealText(JSON.stringify({ resourceType: 'DocumentReference', content: [{ attachment: { contentType: 'text/plain', data: b64(raw) } }] }));
  const data = JSON.parse(out).content[0].attachment.data;
  const inner = Buffer.from(data, 'base64').toString('utf8');
  for (const v of ['Harriet', 'Vance', '523-41-8876', '02/11/1961']) assert.ok(!inner.includes(v), v);
  assert.match(inner, /Discharge summary/);
  // a JSON / HL7 / XML attachment too
  for (const body of ['{"name":[{"family":"Quist","given":["Ola"]}],"birthDate":"1971-02-03"}', 'MSH|^~\\&|A|B\rPID|1||5551234^^^H^MR||Quist^Ola||19710203|F', '<patient><name><given>Ola</given><family>Quist</family></name><birthTime value="19710203"/></patient>']) {
    const o = createPhiSeal({ mode: 'phi' }).sealText(`attachment: ${b64(body)}`);
    const dec = Buffer.from(o.slice('attachment: '.length).trim(), 'base64').toString('utf8');
    for (const v of ['Quist', '19710203', '1971-02-03']) assert.ok(!dec.includes(v), `${body.slice(0, 12)}: ${v}`);
  }
});

test('C: ordinary base64 that is not text (an image, a key) and ordinary lower-case "name:" fields that are not people are left alone', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 1, 0, 0, 0, 1, 0, 8, 6, 0, 0, 0]).toString('base64');
  // round 20, fourth round (ruling 2): in phi mode an image that cannot be rebuilt (this PNG stops inside its header) is removed;
  // pii mode leaves it, and binary that is not an image (a key) is left alone in both modes
  assert.ok(createPhiSeal({ mode: 'pii' }).sealText(`img ${png}`).includes(png));
  assert.ok(!createPhiSeal({ mode: 'phi' }).sealText(`img ${png}`).includes(png));
  const key = Buffer.from(Array.from({ length: 48 }, (_, i) => (i * 37 + 11) & 255)).toString('base64');
  assert.ok(createPhiSeal({ mode: 'phi' }).sealText(`key ${key}`).includes(key));
  const t = 'file name: report.pdf, product name: blue mug';
  assert.equal(createPhiSeal({ mode: 'phi' }).sealText(t), t);
});

// Round-19 review: base64url, nested base64 (two levels), namespaced C-CDA (<cda:given>), CDATA names, "name of patient:" — the
// reviewer's exact cases (review/probes/phi.mjs); every encoded layer of the output is decoded again to look for the values.
const b64url = s => Buffer.from(s, 'utf8').toString('base64url');
const wrap = (s, n = 76) => s.match(new RegExp(`.{1,${n}}`, 'g')).join('\r\n');
const note = 'Clinical note for patient Wilhelmina Castellanos-Ruiz, DOB 04/22/1958, MRN 66120934, SSN 412-77-9031, phone 312-555-0186, lives at 77 Juniper Court, Evanston. HIV viral load undetectable.';
const raws = ['Wilhelmina', 'Castellanos', '04/22/1958', '66120934', '412-77-9031', '555-0186', 'Juniper'];
const decAll = (out) => { let txt = out; for (const m of out.matchAll(/[A-Za-z0-9+/_\-=\r\n]{24,}/g)) { const c = m[0].replace(/[\r\n]/g, ''); for (const enc of ['base64', 'base64url']) { try { txt += '\n' + Buffer.from(c, enc).toString('utf8'); const d2 = Buffer.from(c, enc).toString('utf8'); for (const m2 of d2.matchAll(/[A-Za-z0-9+/=]{24,}/g)) txt += '\n' + Buffer.from(m2[0], 'base64').toString('utf8'); } catch {} } } return txt; };
const REVIEW_CASES = [
  ['P3 base64url (FHIR/JWT-ish)', `{"resourceType":"Binary","contentType":"text/plain","data":"${b64url(note)}"}`],
  ['P4 nested base64 (b64 of JSON with b64 data)', `attachment: ${b64(JSON.stringify({ data: b64(note) }))}`],
  ['P10 C-CDA prefixed namespace', '<cda:ClinicalDocument xmlns:cda="urn:hl7-org:v3"><cda:recordTarget><cda:patientRole><cda:id extension="66120934" root="2.16.840.1.113883.19"/><cda:addr><cda:streetAddressLine>77 Juniper Court</cda:streetAddressLine></cda:addr><cda:telecom value="tel:+1-312-555-0186"/><cda:patient><cda:name><cda:given>Wilhelmina</cda:given><cda:family>Castellanos-Ruiz</cda:family></cda:name><cda:birthTime value="19580422"/></cda:patient></cda:patientRole></cda:recordTarget></cda:ClinicalDocument>'],
  ['P11 C-CDA default ns, CDATA + whitespace', '<ClinicalDocument xmlns="urn:hl7-org:v3"><recordTarget><patientRole><id root="2.16.840.1.113883.4.1" extension="412-77-9031"/><patient><name use="L">\n  <given>\n    Wilhelmina\n  </given>\n  <family><![CDATA[Castellanos-Ruiz]]></family>\n</name><birthTime value="19580422"/></patient></patientRole></recordTarget></ClinicalDocument>'],
  ['P12 label-led lowercase variants', 'pt name - wilhelmina castellanos\npatient: wilhelmina castellanos-ruiz, mrn 66120934\nname of patient: wilhelmina castellanos'],
];
test('review: 0 planted values survive in base64url, nested base64, namespaced / CDATA C-CDA, and "name of patient:" text', () => {
  const leaks = [];
  for (const [id, text] of REVIEW_CASES) {
    const out = createPhiSeal({ mode: 'phi' }).sealText(text);
    const all = decAll(out);
    for (const r of raws) if (all.toLowerCase().includes(r.toLowerCase())) leaks.push(`${id}: ${r}`);
  }
  assert.deepEqual(leaks, []);
});
