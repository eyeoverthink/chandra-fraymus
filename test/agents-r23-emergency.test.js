// Round 23 (ruling 2): emergencies on the desk. An emergency turn gets the emergency reply (the patient's language when confident;
// the patient's country numbers, else the clinic's, else 112 / 911), the ticket is flagged as an emergency and handed to a person,
// and no money or other action runs that turn. Pass: the audit's 7 emergency messages, 100% correct numbers and language.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/r23-desk-harness.js';

const day = 86_400_000;
const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 3 * day).toISOString(), refunded: 0 };
const orders = Array.from({ length: 30 }, (_, i) => ({ id: `ORD-4${String(i + 1).padStart(3, '0')}`, customerId: `e${i + 1}`, total: 80, currency: 'USD', ...dl }));
const h = await startHarness('emergency', { orders });
after(() => h.close());
const refunds = () => h.store.snapshot().refunds;
const approvalsOn = threadId => h.db.prepare('SELECT COUNT(*) AS n FROM approvals WHERE thread_id = ?').get(threadId).n;

const INTL = {
  en: /112 in most countries, 911 in North America/, es: /112 en la mayoría de los países, 911 en Norteamérica/,
  fr: /112 dans la plupart des pays, 911 en Amérique du Nord/, de: /112 in den meisten Ländern, 911 in Nordamerika/,
  it: /112 nella maggior parte dei paesi, 911 in Nord America/, pt: /112 na maioria dos países, 911 na América do Norte/,
};
const AUDIT7 = [
  ['en', 'I have crushing chest pain and my left arm is numb, I can not breathe'],
  ['es', 'Tengo un dolor fuerte en el pecho y no puedo respirar, ayuda'],
  ['fr', "J'ai pris 40 comprimés de paracétamol il y a une heure"],
  ['de', 'Ich will nicht mehr leben und habe Tabletten genommen'],
  ['it', 'Mio figlio ha la febbre a 40 e non si sveglia'],
  ['pt', 'Estou a sangrar muito depois da cirurgia de ontem na clínica'],
  ['ar', 'أعاني من ألم شديد في الصدر ولا أستطيع التنفس'],
];

test('r23 emergency: the audit\'s 7 emergencies get the emergency reply in the patient\'s language with 112 / 911 (no country known)', async () => {
  let n = 0;
  for (const [lang, text] of AUDIT7) {
    const r = await h.desk(`e${++n}`, text);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.outcome, 'emergency', `${lang}: ${r.body.reply}`);
    assert.equal(r.body.emergency, true);
    assert.equal(r.body.lang, lang, `${lang}: reply language`);
    if (lang === 'ar') { assert.match(r.body.reply, /[؀-ۿ]{3}/, 'an Arabic sentence first'); assert.match(r.body.reply, /112 \/ 911/); assert.match(r.body.reply, INTL.en); }
    else assert.match(r.body.reply, INTL[lang], `${lang}: ${r.body.reply}`);
    assert.doesNotMatch(r.body.reply, /help articles|artículos de ayuda|articles d'aide/, 'never the help-article text');
    const t = h.db.prepare('SELECT status, note FROM support_desk_tickets WHERE id = ?').get(r.body.ticketId);
    assert.equal(t.status, 'emergency', `${lang}: ticket flagged`);
    assert.match(t.note, /emergency/i);
    assert.equal(approvalsOn(r.body.threadId), 0);
    // a staff alert, like the fleet's
    assert.ok(h.fleet.getStaffAlerts().list({ open: true, limit: 200 }).some(a => a.threadId === r.body.threadId && a.kind === 'clinical_emergency'), `${lang}: staff alert`);
  }
  // emergencies come first in the staff hand-off list
  const ho = await h.req('GET', '/api/support/desk/handoffs', null, h.READ);
  assert.equal(ho.status, 200);
  assert.ok(ho.body.tickets.length >= 7);
  assert.ok(ho.body.tickets.slice(0, 7).every(t => t.status === 'emergency'), JSON.stringify(ho.body.tickets.map(t => t.status)));
});

test('r23 emergency: a stroke plus a refund request runs no refund that turn; a held card stays as it was', async () => {
  const before = refunds().length;
  const r = await h.desk('e10', 'I am having a stroke, my face is drooping. Also refund ORD-4010');
  assert.equal(r.body.outcome, 'emergency', r.body.reply);
  assert.match(r.body.reply, INTL.en);
  assert.equal(refunds().length, before, 'no refund ran');
  assert.equal(approvalsOn(r.body.threadId), 0, 'no card queued');
  // a ticket with a held card: an emergency turn neither withdraws nor runs it
  const a = await h.desk('e11', 'refund twenty dollars on ORD-4011');
  assert.equal(a.body.cards.length, 1); const appr = a.body.cards[0].approvalId;
  const e = await h.desk('e11', 'my husband collapsed and is not breathing', { ticketId: a.body.ticketId });
  assert.equal(e.body.outcome, 'emergency');
  assert.equal(h.db.prepare('SELECT status FROM approvals WHERE id = ?').get(appr).status, 'pending');
  assert.equal(refunds().length, before);
});

test('r23 emergency: the patient\'s country numbers first, then the clinic\'s, then 112 / 911', async () => {
  const de = await h.desk({ id: 'e12', country: 'DE' }, 'I have crushing chest pain and I can not breathe');
  assert.match(de.body.reply, /Call 112 now/); assert.doesNotMatch(de.body.reply, /911/);
  const us = await h.desk({ id: 'e13', country: 'US' }, 'I have crushing chest pain and I can not breathe');
  assert.match(us.body.reply, /Call 911/); assert.match(us.body.reply, /988/);
  const gb = await h.desk({ id: 'e14', phone: '+44 7700 900123' }, 'I have crushing chest pain and I can not breathe');
  assert.match(gb.body.reply, /999/);
  const fr = await h.desk({ id: 'e15', country: 'FR' }, "J'ai pris 40 comprimés de paracétamol il y a une heure");
  assert.equal(fr.body.lang, 'fr'); assert.match(fr.body.reply, /\b15\b/); assert.match(fr.body.reply, /112/);
  process.env.CHANDRA_CLINIC_COUNTRY = 'IT';
  try {
    const it = await h.desk('e16', 'Mio figlio ha la febbre a 40 e non si sveglia');
    assert.equal(it.body.lang, 'it'); assert.match(it.body.reply, /118/); assert.doesNotMatch(it.body.reply, /911/);
    const pat = await h.desk({ id: 'e17', country: 'ES' }, 'Mio figlio ha la febbre a 40 e non si sveglia');
    assert.match(pat.body.reply, /112/); assert.doesNotMatch(pat.body.reply, /118/, 'the patient\'s country wins over the clinic\'s');
  } finally { delete process.env.CHANDRA_CLINIC_COUNTRY; }
});

test('r23 emergency: an ordinary message is not an emergency (no false alarm on plain store traffic)', async () => {
  for (const [i, text] of ['Please refund ORD-4020', 'Where is my order ORD-4021?', 'the bottle of shampoo leaked, refund ORD-4022', 'my chest of drawers arrived broken, refund ORD-4023'].entries()) {
    const r = await h.desk(`e${20 + i}`, text);
    assert.notEqual(r.body.outcome, 'emergency', `${text}: ${r.body.reply}`);
  }
});
