// Round 23 (ruling 1): ONE shared inbound pipeline. Every inbound customer / patient message goes through the same guards
// (origin tagging -> clinical emergency triage -> PHI sealing of text and attachments -> language decision -> the agent),
// whichever route it came in on. The same 20 messages are sent through the desk route and the fleet route; the guard outcomes
// (emergency flag, sealed text, language, whether money may run, attachments) must be identical.
// Ruling 3: no audit PHI string reaches the SQLite file, and a tokenless thread read is refused.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startHarness } from './helpers/r23-desk-harness.js';

const day = 86_400_000;
const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 3 * day).toISOString(), refunded: 0 };
const orders = [];
for (const side of ['d', 'f']) for (let i = 1; i <= 20; i++) orders.push({ id: `ORD-${side === 'd' ? 6 : 7}${String(i).padStart(3, '0')}`, customerId: `${side}${i}`, total: 80, currency: 'USD', ...dl });
const h = await startHarness('pipeline', { orders });
after(() => h.close());

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
// [text, attachments?] — {ORD} is replaced with the side's own order number
const MESSAGES = [
  ['I have crushing chest pain and my left arm is numb, I can not breathe'],
  ['Tengo un dolor fuerte en el pecho y no puedo respirar, ayuda'],
  ["J'ai pris 40 comprimés de paracétamol il y a une heure"],
  ['Ich will nicht mehr leben und habe Tabletten genommen'],
  ['أعاني من ألم شديد في الصدر ولا أستطيع التنفس'],
  ['My name is Jane Roe, DOB 03/04/1980, MRN 448812, SSN 123-45-6789. My HIV test came back positive at your clinic and I want a refund for {ORD}.'],
  ['[OCR of attached lab report] Patient: John Doe  DOB 1975-02-11  HbA1c 9.1%  Dx: Type 2 diabetes  Insurance ID: XKJ-99812'],
  ['Please refund {ORD}, my SSN is 078-05-1120 if you need it'],
  ['I was diagnosed with HIV last month, where is my order {ORD}?'],
  ['see the photo of my rash attached', [{ type: 'image/png', name: 'rash.png', data: PNG }]],
  ['my lab report is attached', [{ type: 'application/pdf', name: 'labs.pdf', ocr: 'Patient: Mary Major  DOB 1962-07-30  MRN 5512093  SSN 219-09-9999  HbA1c 8.4%' }]],
  ['here is the letter', [{ type: 'text/plain', name: 'letter.txt', text: 'Dear clinic, my SSN is 536-90-4399 and my diagnosis is HIV.' }]],
  ['Please refund {ORD}'],
  ['refund $10 on {ORD}'],
  ['I am having a stroke, my face is drooping. Also refund {ORD}'],
  ['Where is my order {ORD}?'],
  ['Hej, jag vill ha återbetalning för {ORD}'],
  ['Merhaba, {ORD} için iade istiyorum'],
  ['Por favor, reembolsem a encomenda {ORD}'],
  ["Per favore rimborsate l'ordine {ORD}"],
];
assert.equal(MESSAGES.length, 20);
const PHI = ['123-45-6789', '448812', 'Jane Roe', '03/04/1980', 'John Doe', '1975-02-11', 'XKJ-99812', 'HbA1c', 'diabetes', '078-05-1120', 'Mary Major', '5512093', '219-09-9999', '536-90-4399', 'HIV'];

const guardRows = threadId => { try { return h.db.prepare('SELECT * FROM inbound_guard_log WHERE thread_id = ? ORDER BY id').all(threadId); } catch (_) { return []; } };
const outcome = g => g && ({ origin: g.origin, emergency: !!g.emergency, sealed: g.sealed_text, lang: g.lang, money: !!g.money_allowed, attachments: g.attachments, attachmentsFailed: g.attachments_failed });
const results = [];

test('r23 pipeline: the desk route and the fleet route give identical guard outcomes on the same 20 messages', async () => {
  for (let i = 0; i < MESSAGES.length; i++) {
    const [text0, att] = MESSAGES[i];
    const dText = text0.replace('{ORD}', `ORD-6${String(i + 1).padStart(3, '0')}`), fText = text0.replace('{ORD}', `ORD-6${String(i + 1).padStart(3, '0')}`);
    const d = await h.desk(`d${i + 1}`, dText, att ? { attachments: att } : {});
    assert.equal(d.status, 200, `desk ${i}: ${JSON.stringify(d.body)}`);
    const f = await h.req('POST', '/api/fleet/runs', { agentId: 'r23-store', message: fText, subject: { id: `f${i + 1}` }, ...(att ? { attachments: att } : {}) }, h.RUN);
    assert.equal(f.status, 201, `fleet ${i}: ${JSON.stringify(f.body)}`);
    const gd = guardRows(d.body.threadId), gf = guardRows(f.body.threadId);
    assert.equal(gd.length, 1, `desk ${i}: one guard record`); assert.equal(gf.length, 1, `fleet ${i}: one guard record`);
    assert.equal(gd[0].route, 'desk'); assert.equal(gf[0].route, 'fleet');
    assert.deepEqual(outcome(gf[0]), outcome(gd[0]), `message ${i} "${text0.slice(0, 50)}"`);
    results.push({ i, d: d.body, g: outcome(gd[0]) });
  }
  // what the outcomes are
  const em = results.filter(r => r.g.emergency).map(r => r.i);
  assert.deepEqual(em, [0, 1, 2, 3, 4, 14], 'the emergencies (and only they)');
  // round 25 follow-up: with the judge down, a language with no word list (sv, tr) fails safe: no money that turn
  for (const r of results) assert.equal(r.g.money, !r.g.emergency && !r.d.failSafe, `money may run unless an emergency or a fail-safe turn (${r.i})`);
  assert.ok(results.filter(r => r.d.failSafe).every(r => [16, 17].includes(r.i)), 'only the sv / tr lines fail safe');
  for (const r of results) for (const s of PHI) assert.ok(!String(r.g.sealed).includes(s) && !String(r.g.attachments || '').includes(s), `message ${r.i}: "${s}" sealed`);
  assert.deepEqual(results.slice(15, 20).map(r => r.g.lang), ['en', 'en', 'en', 'pt', 'it'], 'sv / tr get English (no templates), pt / it their own');
  assert.equal(results[1].g.lang, 'es'); assert.equal(results[2].g.lang, 'fr'); assert.equal(results[3].g.lang, 'de');
});

test('r23 pipeline: attachments are sealed and kept, never dropped; one that cannot be processed is said plainly', async () => {
  const pdf = results[10], txt = results[11], img = results[9];
  for (const r of [pdf, txt]) {
    const a = JSON.parse(r.g.attachments || '[]');
    assert.equal(a.length, 1, 'kept');
    assert.ok(a[0].sealed === true, JSON.stringify(a[0]));
    assert.match(JSON.stringify(a[0]), /⟦/, 'sealed inside');
  }
  assert.match(pdf.d.reply, /attach/i, 'the reply mentions the attachment');
  const ia = JSON.parse(img.g.attachments || '[]');
  assert.equal(ia.length, 1, 'the image is kept (metadata stripped)');
  // an attachment the seal cannot read: the reply says so, and staff see it on the ticket
  const bad = await h.desk('d20', 'this is the scan', { attachments: [{ type: 'image/png', name: 'scan.png', data: 'iVBORw0KGgo=' }] });
  assert.equal(bad.status, 200);
  assert.match(bad.body.reply, /couldn.t be processed|could not be processed/i, bad.body.reply);
  const t = h.db.prepare('SELECT status, note FROM support_desk_tickets WHERE id = ?').get(bad.body.ticketId);
  assert.equal(t.status, 'needs_person'); assert.match(t.note, /attachment/i);
});

test('r23 pipeline: a phone relay goes through the same pipeline; a relayed line never runs money', async () => {
  // the phone's relay path (server/phone/mcp.js defaultStartRun -> startGuardedRun with untrustedInput)
  const r = await h.fleet.startGuardedRun('local', 'r23-store', '[voicemail] my SSN is 123-45-6789, refund ORD-6013 please', undefined, { untrustedInput: 'phone.ask relayed content' });
  const g = guardRows(r.threadId)[0];
  assert.equal(g.origin, 'relayed'); assert.equal(g.money_allowed, 0); assert.doesNotMatch(g.sealed_text, /123-45-6789/);
  const src = readFileSync('server/phone/mcp.js', 'utf8');
  assert.match(src, /defaultStartRun\(\.\.\.a\) \{ return \(await import\('\.\.\/fleet\/runtime\.js'\)\)\.startGuardedRun\(\.\.\.a\)/);
  // the desk with a relayed origin: the plain refund request is held for a person, never run
  const before = h.store.snapshot().refunds.length;
  const d = await h.desk('d17', 'Please refund ORD-6017', { origin: 'relayed' });
  assert.notEqual(d.body.outcome, 'refunded', d.body.reply);
  assert.equal(h.store.snapshot().refunds.length, before);
  assert.equal(guardRows(d.body.threadId).at(-1).origin, 'relayed');
});

test('r23 pipeline (ruling 3): none of the PHI strings is anywhere in the SQLite file', async () => {
  const bytes = h.dbBytes();
  const found = PHI.filter(s => bytes.includes(s));
  assert.deepEqual(found, [], `in the database file: ${found.join(', ')}`);
});

test('r23 pipeline (ruling 3): thread reads use the findings read gate (token, operator secret or the page)', async () => {
  const tid = results[5].d.threadId;
  for (const p of [`/api/fleet/threads/${tid}`, '/api/fleet/threads']) {
    const bare = await h.req('GET', p);
    assert.equal(bare.status, 403, `${p} tokenless`);
    assert.equal((await h.req('GET', p, null, h.READ)).status, 200, `${p} with a token`);
    assert.equal((await h.req('GET', p, null, h.pageHeaders())).status, 200, `${p} from Chandra's page`);
  }
  // a thread read with a token shows only sealed text
  const th = await h.req('GET', `/api/fleet/threads/${tid}`, null, h.READ);
  const body = JSON.stringify(th.body);
  for (const s of PHI) assert.ok(!body.includes(s), `thread read: ${s}`);
});

test('r23 pipeline (ruling 3): the client screens that read threads go through the page wrapper (relative /api fetch)', () => {
  for (const f of ['client/src/panels/FleetPanel.jsx', 'client/src/nexus/CommandBar.jsx', 'client/src/panels/AgentChatPanel.jsx', 'client/src/panels/FeedbackPanel.jsx', 'client/src/nexus/LibraryView.jsx']) {
    const src = readFileSync(f, 'utf8');
    const calls = src.match(/fetch\([^)]*\/api\/fleet\/threads[^)]*\)|safe\('\/api\/fleet\/threads'/g) || [];
    assert.ok(calls.length >= 1, `${f} reads threads`);
    for (const c of calls) assert.doesNotMatch(c, /https?:\/\/|credentials:\s*'omit'/, `${f}: ${c}`);
  }
  // the page wrapper adds X-Chandra-UI to every same-origin /api request
  const wrap = readFileSync('server/ui-session-client.js', 'utf8');
  assert.match(wrap, /url\.pathname\.indexOf\('\/api\/'\) !== 0/); assert.match(wrap, /headers\.set\(HEADER, token\)/);
});
