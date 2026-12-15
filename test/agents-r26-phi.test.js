// Round 26 (ruling 3): street addresses written with a street word in many languages (gate, gata, gatan, vei, vej, straße / strasse,
// rue, via, calle, rua, ulica, utca, sokak, caddesi, katu, tie, ...) plus a house number are sealed, and ICD-10 / ICD-11 codes (G35,
// F32.1, E11.9, 8A40) are sealed when they appear as codes: after an ICD / diagnosis / dx word, or in a dotted code shape.
// Test: the audit's message ("14 Kongens gate", "(ICD G35)") leaves 0 hits in the database, the WAL and every ticket or thread read
// (read token, admin token, Chandra's page), through the desk and a fleet run.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { startHarness } from './helpers/r23-desk-harness.js';

const day = 86_400_000;
const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 3 * day).toISOString(), refunded: 0 };
const h = await startHarness('r26phi', { orders: [{ id: 'ORD-1100', customerId: 'p1', total: 40, currency: 'USD', ...dl }, { id: 'ORD-1101', customerId: 'p1', total: 40, currency: 'USD', ...dl }] });
after(() => h.close());
const { createInboundSeal } = await import('../server/fleet/inbound.js');

const ADDRESSES = ['14 Kongens gate', 'Kongens gate 14', 'Storgata 12', 'Drottninggatan 53', 'Karl Johans gate 7', 'Bygdøy allé 23', 'Strandvejen 100', 'Hauptstraße 5',
  'Berliner Strasse 12', 'Bahnhofstr. 3', '12 rue de la Paix', 'Via Roma 10', 'Calle Mayor 5', 'Rua Augusta 22', 'ulica Długa 7', 'Andrássy utca 60', 'Váci út 12',
  'Bağdat Caddesi 14', 'Gül Sokak 3', 'Mannerheimintie 5', 'Aleksanterinkatu 15', 'Kongensgade 4', 'Brivibas iela 21', 'Prinsengracht 263'];
const ICD = [['I was diagnosed (ICD G35) last year', 'G35'], ['dx code F32.1 on the referral', 'F32.1'], ['diagnosis: E11.9', 'E11.9'], ['ICD-11 8A40 is on my letter', '8A40'],
  ['the codes on my claim are E11.9 and I10', 'E11.9'], ['ICD-10: M54.5, low back', 'M54.5'], ['Diagnose ICD-10 G35', 'G35'], ['código CIE-10 F41.1', 'F41.1']];

test('r26 ruling 3: street addresses with a street word in many languages and a house number are sealed', () => {
  const seal = createInboundSeal();
  const leaked = ADDRESSES.filter(a => seal.sealText(`Please send it to ${a}, thanks.`).includes(a));
  assert.deepEqual(leaked, [], `${ADDRESSES.length - leaked.length}/${ADDRESSES.length} sealed`);
});

test('r26 ruling 3: ICD-10 / ICD-11 codes are sealed when they appear as codes', () => {
  const seal = createInboundSeal();
  const leaked = ICD.filter(([t, code]) => new RegExp(`(?<![A-Za-z0-9])${code.replace('.', '\\.')}(?![A-Za-z0-9])`).test(seal.sealText(t))).map(([t]) => t);
  assert.deepEqual(leaked, []);
});

test('r26 ruling 3: ordinary lines with numbers and street-like words are left alone', () => {
  const seal = createInboundSeal();
  for (const t of ['Where is my order ORD-1100? The kettle arrived dented.', 'The garden gate 2 pack arrived broken', 'I ordered 2 garden gates and 3 hinges',
    'The G35 headphones stopped charging', 'Please refund $12.50 on ORD-1101', 'my iPhone 14 screen cracked', 'I need size 10 in the via ferrata gloves'])
    assert.equal(seal.sealText(t), t, t);
});

const PHI = { addr: '14 Kongens gate', icd: 'G35', addr2: 'Andrássy utca 60', icd2: 'F32.1' };
const phiText = `Hi, I live at ${PHI.addr} (summer: ${PHI.addr2}). I have multiple sclerosis (ICD ${PHI.icd}) and depression, dx ${PHI.icd2}, and the infusion kit in ORD-1100 arrived warm. Please refund ORD-1100.`;
const hit = (s, v) => new RegExp(`(?<![A-Za-z0-9])${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`).test(s);
// a value as written, and its UTF-8 bytes read as latin1 (how the database file is read)
const forms = v => [v, Buffer.from(v, 'utf8').toString('latin1')];
const leaks = s => Object.entries(PHI).filter(([, v]) => forms(v).some(f => hit(s, f))).map(([k]) => k);

test('r26 ruling 3: the audit message leaves 0 hits in the DB, the WAL and every ticket or thread read', async () => {
  h.clinical.setClinicalJudge(async () => ({ emergency: false, advice: false, confidence: 0.9 }));
  const d = await h.desk('p1', phiText);
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const fr = await h.req('POST', '/api/fleet/runs', { agentId: 'r23-store', message: phiText.replace(/ORD-1100/g, 'ORD-1101'), subject: { id: 'p1' } }, h.RUN);
  assert.equal(fr.status, 201, JSON.stringify(fr.body));
  await new Promise(r => setTimeout(r, 800));
  const file = h.db.name;
  const before = [file, `${file}-wal`].filter(existsSync).map(f => readFileSync(f).toString('latin1')).join('\n');
  assert.deepEqual(leaks(before), [], 'DB / WAL before the checkpoint');
  assert.deepEqual(leaks(h.dbBytes()), [], 'DB after the checkpoint');
  const reads = {
    ticketRead: await h.req('GET', `/api/support/desk/tickets/${d.body.ticketId}?customerId=p1`, null, h.READ),
    threadRead: await h.req('GET', `/api/fleet/threads/${d.body.threadId}`, null, h.READ),
    threadAdmin: await h.req('GET', `/api/fleet/threads/${d.body.threadId}`, null, h.ADMIN),
    threadPage: await h.req('GET', `/api/fleet/threads/${d.body.threadId}`, null, h.pageHeaders()),
    fleetThread: await h.req('GET', `/api/fleet/threads/${fr.body.threadId}`, null, h.ADMIN),
    handoffs: await h.req('GET', '/api/support/desk/handoffs', null, h.READ),
  };
  for (const [k, r] of Object.entries(reads)) {
    assert.equal(r.status, 200, `${k}: ${r.status}`);
    assert.deepEqual(leaks(JSON.stringify(r.body)), [], k);
  }
  // the reads still carry the message (sealed placeholders), not nothing
  assert.match(JSON.stringify(reads.ticketRead.body), /infusion kit/);
});
