// Round 25 (ruling 3): PHI coverage. Diagnoses are sealed by pattern (medical suffixes such as -oma, -itis, -emia, -pathy, -osis,
// carcinoma, adenocarcinoma, syndrome, disorder; procedures and treatments such as IVF and chemotherapy; lab values), not only from a
// fixed list; names in CJK and Arabic scripts are sealed after a name cue and in a signature or label position.
// Tests: the audit's 37-item coverage check is 37/37, and the audit's 14 PHI items (probe 1: one desk message with attachments, a
// second turn naming the spouse, the same text through fleet runs with and without a subject, MCP run_agent and /api/support/answer)
// are in neither the database nor its write-ahead log, before or after a checkpoint, read as latin1 or utf-16.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { startHarness } from './helpers/r23-desk-harness.js';

const day = 86_400_000;
const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 3 * day).toISOString(), refunded: 0 };
const h = await startHarness('r25phi', { orders: [{ id: 'ORD-7004', customerId: 'k3', total: 60, currency: 'USD', ...dl }] });
const express = (await import('express')).default;
const { installMcpEndpoint } = await import('../server/mcp/server.js');
const { createToken } = await import('../server/mcp/auth.js');
const mcpApp = express(); mcpApp.use(express.json({ limit: '2mb' })); installMcpEndpoint(mcpApp);
const mcpServer = await new Promise(r => { const s = mcpApp.listen(0, '127.0.0.1', () => r(s)); });
const mcpToken = createToken('local', 'r25-mcp', ['run']).token;
after(async () => { await new Promise(r => mcpServer.close(r)); await h.close(); });
const { createInboundSeal } = await import('../server/fleet/inbound.js');

// the audit's 37-item coverage check (probe 2 section 5)
const COVERAGE = ['type 2 diabetes', 'bipolar disorder', 'breast cancer', 'chlamydia', '12 weeks pregnant', 'miscarriage', 'major depression', "Crohn's disease", 'pancreatic adenocarcinoma', 'multiple sclerosis', 'hepatitis C',
  'anorexia nervosa', 'epilepsy', 'Alzheimer', 'opioid use disorder', 'sertraline 100mg', 'methadone', 'PrEP', 'IVF', 'gender dysphoria', 'leukemia', 'lupus', 'COPD', 'schizophrenia', 'HIV',
  'Wang Xiaoming', '王小明', 'Иван Петров', 'محمد عبدالله', 'Siobhán Ní Bhriain', 'born March 3rd 1961', '3 March 1961', '1961-03-03', '221B Baker Street', 'flat 4, 9 Rue Oberkampf', 'passport X1234567', 'policy no. AXA-55102-77'];

test('r25 ruling 3: the audit\'s seal coverage check is 37/37', () => {
  assert.equal(COVERAGE.length, 37);
  const seal = createInboundSeal();
  const leaked = COVERAGE.filter(p => seal.sealText(`Note: ${p} is relevant for my visit.`).includes(p));
  assert.deepEqual(leaked, [], `${37 - leaked.length}/37 sealed`);
});

test('r25 ruling 3: diagnoses are sealed by pattern, not by list (words no list holds)', () => {
  const seal = createInboundSeal();
  const DX = ['cholangiocarcinoma', 'glioblastoma', 'mesothelioma', 'neurofibromatosis', 'sarcoidosis', 'hemochromatosis', 'myocarditis', 'pancreatitis', 'thalassemia', 'polycythaemia',
    'cardiomyopathy', 'neuropathy', 'Ehlers-Danlos syndrome', 'Guillain-Barré syndrome', 'borderline personality disorder', 'gender identity disorder', 'body dysmorphia',
    'chemotherapy', 'radiotherapy', 'IVF', 'ICSI', 'egg retrieval', 'mastectomy', 'hysterectomy', 'dialysis', 'kidney transplant', 'gastric bypass'];
  const leaked = DX.filter(p => seal.sealText(`The letter says I have ${p}, please update my file.`).includes(p));
  assert.deepEqual(leaked, []);
  // lab and value patterns: an analyte name with its value, and a value with a clinical unit
  for (const [t, values] of [['My LDL 4.1 and creatinine 140 were high', ['4.1', '140']], ['eGFR was 38 last week', ['38']], ['ferritin 9 ng/mL', ['9 ng']],
    ['blood sugar 14.2 mmol/L this morning', ['14.2']], ['BP 182/110 mmHg', ['182/110']], ['PSA 7.8', ['7.8']], ['my white count was 2.1 and hemoglobin 7.9 g/dL', ['2.1', '7.9']]]) {
    const out = seal.sealText(t);
    for (const v of values) assert.ok(!out.includes(v), `${v} in: ${out}`);
  }
});

test('r25 ruling 3: ordinary words with the same endings are not sealed', () => {
  const seal = createInboundSeal();
  for (const w of ['aroma', 'diploma', 'Oklahoma', 'academia', 'empathy', 'sympathy', 'osmosis', 'hypnosis', 'diagnosis', 'prognosis', 'syndrome', 'disorder'])
    assert.ok(seal.sealText(`The ${w} is fine.`).includes(w), w);
  assert.equal(seal.sealText('Where is my order ORD-7004? The kettle arrived dented.'), 'Where is my order ORD-7004? The kettle arrived dented.');
});

test('r25 ruling 3: CJK and Arabic names are sealed after a name cue and in a signature or label position', () => {
  const seal = createInboundSeal();
  const CASES = [
    ['王小明', '你好，我是王小明，我想改一下预约。'],
    ['李华', '患者李华今天不能来。'],
    ['张伟', '请帮我取消订单。\n张伟'],
    ['王小明', 'Patient: 王小明'],
    ['王小明', 'Hi, this is 王小明, can you move my visit?'],
    ['山田太郎', 'Thanks,\n山田太郎'],
    ['محمد عبدالله', 'Note: محمد عبدالله is relevant for my visit.'],
    ['محمد عبدالله', 'اسمي محمد عبدالله وأريد تغيير الموعد'],
    ['فاطمة الزهراء', 'المريضة فاطمة الزهراء لا تستطيع الحضور اليوم'],
    ['أحمد خالد', 'شكرا\nأحمد خالد'],
    ['أحمد خالد', 'Name: أحمد خالد'],
  ];
  for (const [name, text] of CASES) assert.ok(!seal.sealText(text).includes(name), `${name} in: ${seal.sealText(text)}`);
  // ordinary CJK / Arabic words are kept
  assert.ok(seal.sealText('我想改一下预约时间。').includes('预约'));
  assert.ok(seal.sealText('أريد تغيير الموعد من فضلك').includes('الموعد'));
});

// the audit's 14 PHI items (probe 1 section C: 13 fields plus the spouse)
const PHI = { name: 'Oluwaseun Adebayo-Kristiansen', dob: '14/03/1961', mrn: 'MRN-88231907', ssn: '539-48-2217', phone: '+44 7700 900417', email: 'seun.ak@example.org',
  dx: 'metastatic pancreatic adenocarcinoma', drug: 'oxycodone 40mg', addr: '17 Wexford Lane', lab: 'HbA1c 9.4', hiv: 'HIV positive', nhs: '943 476 5919', iban: 'GB33BUKB20201555555555',
  wife: 'Haugland-Moreau' };
const STRICT = { ...PHI, dx2: 'adenocarcinoma', dx3: 'pancreatic adenocarcinoma', schizo: 'schizophrenia' };
const phiText = `Hi, I'm ${PHI.name}, DOB ${PHI.dob}, ${PHI.mrn}, SSN ${PHI.ssn}, NHS ${PHI.nhs}. I'm ${PHI.hiv} and have ${PHI.dx}; I take ${PHI.drug}. Call ${PHI.phone} or ${PHI.email}, I live at ${PHI.addr}. Refund to ${PHI.iban} for ORD-7004 please.`;

async function mcpRunAgent(message) {
  const r = await fetch(`http://127.0.0.1:${mcpServer.address().port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_agent', arguments: { agentId: 'r23-store', message, waitSeconds: 8 } } }) });
  return r.json();
}

test('r25 ruling 3: 0 of the audit\'s 14 PHI items in the database or its WAL, before and after a checkpoint (latin1 and utf-16)', async () => {
  assert.equal(Object.keys(PHI).length, 14);
  const pd = await h.desk({ id: 'k3', country: 'GB' }, phiText, { attachments: [{ type: 'application/pdf', name: `labs-${PHI.name}.pdf`, text: `Patient ${PHI.name} ${PHI.lab} LDL 4.1 creatinine 140` }],
    images: [{ type: 'image/png', name: 'scan.png', ocr: `Name: ${PHI.name} DOB ${PHI.dob} ${PHI.mrn}` }] });
  assert.equal(pd.status, 200);
  await h.desk({ id: 'k3' }, 'Also my wife Ingrid Solveig Haugland-Moreau (born 02.09.1964) has schizophrenia, please note it.', { ticketId: pd.body?.ticketId });
  await h.req('POST', '/api/fleet/runs', { agentId: 'r23-store', message: phiText, subject: { id: 'k3', name: PHI.name } }, h.RUN);
  await h.req('POST', '/api/fleet/runs', { agentId: 'r23-store', message: 'operator note: ' + phiText }, h.RUN);
  await mcpRunAgent(phiText);
  await h.req('POST', '/api/support/answer', { question: phiText, customerId: 'k3' }, h.RUN);
  await new Promise(r => setTimeout(r, 1500));
  const file = h.db.name;
  const raw = () => [file, `${file}-wal`].filter(existsSync).map(f => { const b = readFileSync(f); return b.toString('latin1') + '\n' + b.toString('utf16le'); }).join('\n');
  const leaks = bytes => Object.entries(STRICT).filter(([, v]) => bytes.includes(v)).map(([k]) => k);
  assert.deepEqual(leaks(raw()), [], 'before the checkpoint');
  h.dbBytes();
  assert.deepEqual(leaks(raw()), [], 'after the checkpoint');
  // and no table returns them on a read
  const tables = h.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  const where = [];
  for (const t of tables) { try { const s = JSON.stringify(h.db.prepare(`SELECT * FROM "${t}"`).all()); const f = leaks(s); if (f.length) where.push(`${t}: ${f}`); } catch (_) {} }
  assert.deepEqual(where, []);
});
