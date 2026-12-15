// R1-03: per-customer memory keyed customer:<id> in the fact store, sealed with @eyeoverthink/sva-gate's membrane before
// anything is written. R1-12: language detection with no new dependency, and fixed replies in every language.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createCustomerContext, sealText, scanForRawPii, referencesPrevious } from '../server/support/customer-context.js';
import { detectLanguage, detectLanguageWithModel, say, PHRASES, LANGS } from '../server/support/language.js';

const RAW = 'Email me at jane.doe@example.com or call +1 415 555 0199; card 4111 1111 1111 1111 was charged twice for ORD-1042.';

test('sealText replaces emails, phones and card numbers but keeps the order number', () => {
  const s = sealText(RAW);
  assert.doesNotMatch(s.sealed, /jane\.doe|555 0199|4111/);
  assert.match(s.sealed, /ORD-1042/);
  assert.deepEqual([...new Set(s.found)].sort(), ['CARD', 'EMAIL', 'PHONE']);
  assert.equal(scanForRawPii(s.sealed).length, 0);
  assert.ok(scanForRawPii(RAW).length >= 3);
});

test('context: a second ticket finds the previous order; nothing stored holds raw personal data', () => {
  const db = new Database(':memory:');
  let t = 1_000;
  const ctx = createCustomerContext({ db, clock: () => (t += 1000) });
  ctx.remember('cust-7', { orderId: 'ORD-1042', issue: RAW, outcome: 'answered' });
  const r = ctx.recall('cust-7');
  assert.equal(r.lastOrderId, 'ORD-1042');
  assert.equal(r.tickets.length, 1);
  assert.equal(ctx.resolveOrder('cust-7', 'Please refund my last order'), 'ORD-1042');
  assert.equal(ctx.resolveOrder('cust-7', 'Refund ORD-2000 please'), 'ORD-2000');
  assert.equal(ctx.resolveOrder('cust-7', 'what are your hours'), null);
  assert.equal(ctx.resolveOrder('cust-x', 'refund my last order'), null);
  // a newer order supersedes the older one, which stays in history
  ctx.remember('cust-7', { orderId: 'ORD-1077', issue: 'late parcel', outcome: 'escalated' });
  assert.equal(ctx.recall('cust-7').lastOrderId, 'ORD-1077');
  // the whole database, every text cell: no raw email, phone or card number
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);
  let cells = 0;
  for (const tb of tables) for (const row of db.prepare(`SELECT * FROM "${tb}"`).all()) for (const v of Object.values(row)) if (typeof v === 'string') { cells++; assert.deepEqual(scanForRawPii(v), [], `${tb}: ${v}`); }
  assert.ok(cells > 4);
  // an email used as the customer id is never stored as such
  ctx.remember('bob@example.org', { orderId: 'ORD-1', issue: 'x y z', outcome: 'answered' });
  assert.equal(ctx.recall('bob@example.org').lastOrderId, 'ORD-1');
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM support_tickets').all()).includes('bob@example.org'), false);
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM facts').all()).includes('bob@example.org'), false);
});

test('referencesPrevious understands "last order" in six languages', () => {
  for (const s of ['refund my last order', 'reembolsa mi último pedido', 'remboursez ma dernière commande', 'erstatten Sie meine letzte Bestellung', 'reembolsar a minha última encomenda', "rimborsate il mio ultimo ordine"]) assert.equal(referencesPrevious(s), true, s);
  assert.equal(referencesPrevious('what is your return policy'), false);
});

test('detectLanguage on short support messages in six languages', () => {
  const cases = {
    en: 'How long does shipping take to my address?',
    es: '¿Cuánto tarda el envío de mi pedido?',
    fr: 'Combien de temps prend la livraison de ma commande ?',
    de: 'Wie lange dauert der Versand meiner Bestellung?',
    pt: 'Quanto tempo demora a entrega da minha encomenda?',
    it: 'Quanto tempo ci vuole per la consegna del mio ordine?',
  };
  for (const [lang, text] of Object.entries(cases)) assert.equal(detectLanguage(text).lang, lang, text);
});

test('an unsure detection asks the model once and accepts only a supported language', async () => {
  // round 23 (ruling 4): with no lead at all the reply is English; the model may settle a near tie only in the language the rules
  // already lean to (it never picks a third language)
  const none = await detectLanguageWithModel('ORD-1042 ???', { chat: async () => '{"lang":"de"}' });
  assert.equal(none.lang, 'en');
  const ok = await detectLanguageWithModel('ORD-1042 bitte ???', { chat: async () => '{"lang":"de"}' });
  assert.equal(ok.lang, 'de'); assert.equal(ok.by, 'model');
  const bad = await detectLanguageWithModel('ORD-1042 ???', { chat: async () => '{"lang":"klingon"}' });
  assert.equal(bad.by, 'rules');
});

test('every fixed reply exists in every language and fills its blanks', () => {
  for (const k of Object.keys(PHRASES)) for (const l of LANGS) assert.ok(PHRASES[k][l], `${k}/${l}`);
  assert.match(say('refunded', 'es', { amount: '20.00', order: 'ORD-1' }), /20\.00.*ORD-1/);
});
