// Round 23 (ruling 4): language. The detector scores every language it knows (script, distinctive words and letters) and the reply
// uses a language only when its score clearly beats the runner-up; otherwise English. A template reply is entirely in one
// language: when any piece has no translation, the whole reply is English (never mixed). A correction after a refund ran
// ("I meant $15") becomes a staff card, never the help-article reply.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/r23-desk-harness.js';

const day = 86_400_000;
const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 3 * day).toISOString(), refunded: 0 };
const orders = [];
for (let i = 1; i <= 60; i++) orders.push({ id: `ORD-3${String(i).padStart(3, '0')}`, customerId: `l${i}`, total: 80, currency: 'USD', ...dl, items: [{ name: 'Ceramic mug', price: 20, qty: 1 }, { name: 'Desk lamp', price: 60, qty: 1 }] });
orders.push({ id: 'ORD-9004', customerId: 'm1', total: 80, currency: 'USD', ...dl });
orders.push({ id: 'ORD-9005', customerId: 'm2', total: 80, currency: 'USD', ...dl });
orders.push({ id: 'ORD-9006', customerId: 'm3', total: 80, currency: 'USD', ...dl, status: 'on hold at customs' });
const h = await startHarness('language', { orders });
after(() => h.close());
const { detectLanguage, PHRASES, say } = await import('../server/support/language.js');

test('r23 language: the detector does not confidently pick a supported language for Swedish, Turkish, Polish, Dutch or Danish', () => {
  const cases = [
    ['Hej, jag vill ha återbetalning för ORD-1', 'sv'], ['Merhaba, ORD-1 için iade istiyorum', 'tr'], ['Dzień dobry, proszę o zwrot ORD-1', 'pl'],
    ['Hoi, ik wil mijn geld terug voor ORD-1', 'nl'], ['Hej, jeg vil gerne have pengene tilbage for ORD-1', 'da'],
  ];
  for (const [t, l] of cases) {
    const d = detectLanguage(t);
    assert.equal(d.lang, 'en', `${l}: reply language for "${t}" (${JSON.stringify(d)})`);
    assert.equal(d.detected, l, `${l}: detected`);
  }
  for (const [t, l] of [['Por favor, reembolsem a encomenda ORD-7018', 'pt'], ["Per favore rimborsate l'ordine ORD-7019", 'it'], ['Bitte erstatten Sie die Bestellung ORD-7017', 'de'], ['Remboursez la commande ORD-7016 s’il vous plaît', 'fr'], ['Por favor, reembolsa el pedido ORD-7015', 'es'], ['Please refund ORD-7014', 'en']]) {
    const d = detectLanguage(t);
    assert.equal(d.lang, l, `${t}: ${JSON.stringify(d)}`); assert.equal(d.confident, l !== 'en' ? true : d.confident);
  }
  // a near tie is English
  assert.equal(detectLanguage('de la').lang, 'en');
});

test('r23 language: a template reply is entirely in one language; a piece with no translation makes the whole reply English', () => {
  const es = say('cardChanged', 'es', { order: 'ORD-1', amount: '15.00 USD', was: { t: 'insteadOf', vars: { x: { t: 'wholeOrder' } } } });
  assert.match(es, /en lugar de el pedido completo|en lugar del pedido completo/); assert.doesNotMatch(es, /instead|whole order/);
  const de = say('cardChanged', 'de', { order: 'ORD-1', amount: { t: 'wholeOrderAmount', vars: { amount: '80.00 USD' } }, was: { t: 'insteadOf', vars: { x: { t: 'unclearAmount' } } } });
  assert.doesNotMatch(de, /the whole order|instead of|a person must check/);
  // an English-only piece (a policy reason) turns the whole reply English
  const mixed = say('refused', 'es', { order: 'ORD-1', why: { en: 'the refund window closed 30 days after delivery' } });
  assert.match(mixed, /^I can't do that for order ORD-1: the refund window closed/);
  // order status words are translated; an unknown status is an English reply
  assert.match(say('status', 'de', { order: 'ORD-1', status: { t: 'status_delivered' } }), /^Die Bestellung ORD-1 ist zugestellt\.$/);
  for (const k of Object.keys(PHRASES)) for (const l of ['en', 'es', 'fr', 'de', 'pt', 'it']) assert.ok(PHRASES[k][l], `${k}.${l}`);
});

// ── the 30-message, 10-language check ──
const SUPPORTED = ['en', 'es', 'fr', 'de', 'pt', 'it'];
const MSGS = {
  en: ['Please refund {O}', 'Where is my order {O}?', 'I want a refund of $10 on {O}'],
  es: ['Por favor, reembolsa el pedido {O}', '¿Dónde está mi pedido {O}?', 'Quiero un reembolso de 10 dólares del pedido {O}'],
  fr: ['Remboursez la commande {O} s’il vous plaît', 'Où est ma commande {O} ?', 'Je voudrais un remboursement de 10 $ sur la commande {O}'],
  de: ['Bitte erstatten Sie die Bestellung {O}', 'Wo ist meine Bestellung {O}?', 'Ich möchte eine Erstattung von 10 $ für die Bestellung {O}'],
  pt: ['Por favor, reembolsem a encomenda {O}', 'Onde está a minha encomenda {O}?', 'Quero um reembolso de 10 dólares da encomenda {O}'],
  it: ["Per favore rimborsate l'ordine {O}", "Dov'è il mio ordine {O}?", "Vorrei un rimborso di 10 dollari per l'ordine {O}"],
  sv: ['Hej, jag vill ha återbetalning för {O}', 'Var är min beställning {O}?', 'Jag vill ha 10 dollar tillbaka för beställningen {O}'],
  tr: ['Merhaba, {O} için iade istiyorum', 'Siparişim {O} nerede?', 'Lütfen {O} siparişim için 10 dolar iade edin'],
  pl: ['Dzień dobry, proszę o zwrot {O}', 'Gdzie jest moje zamówienie {O}?', 'Proszę o zwrot 10 dolarów za zamówienie {O}'],
  nl: ['Hoi, ik wil mijn geld terug voor {O}', 'Waar is mijn bestelling {O}?', 'Ik wil graag 10 dollar terug voor bestelling {O}'],
};
// a reply is "in language L" when it is one or more of L's templates (placeholders filled with order numbers, amounts or L's own
// translated pieces) and nothing else
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tplRe = (l) => Object.values(PHRASES).map(p => p[l]).filter(Boolean).map(t => esc(t).replace(/\\\{\w+\\\}/g, '(.+?)'));
const ENGLISH_WORDS = /\b(?:the|of|instead|whole|order|amount|must|check|delivered|shipped|processing|pending|cancelled|refunded|reviewed|approve)\b/i;
function replyLanguage(reply) {
  for (const l of SUPPORTED) {
    const alts = tplRe(l).join('|');
    const re = new RegExp(`^(?:(?:${alts})\\s*)+$`, 's');
    const m = re.test(reply.trim());
    if (!m) continue;
    if (l !== 'en') {
      // the filled-in parts carry no English words
      const filled = tplRe(l).map(t => new RegExp(t, 's')).map(r => reply.match(r)).filter(Boolean).flatMap(x => x.slice(1));
      if (filled.some(v => ENGLISH_WORDS.test(v))) return 'mixed';
    }
    return l;
  }
  return 'none';
}

test('r23 language: 30 messages in 10 languages: 0 wrong-language replies, 0 mixed replies', async () => {
  let n = 0;
  const wrong = [], mixed = [];
  for (const [lang, msgs] of Object.entries(MSGS)) {
    for (const m of msgs) {
      n++;
      const order = `ORD-3${String(n).padStart(3, '0')}`;
      const r = await h.desk(`l${n}`, m.replace('{O}', order));
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const want = SUPPORTED.includes(lang) ? lang : 'en';
      // round 25 follow-up: the harness judge is down, so a language with no word list may fail safe: the English emergency line
      if (r.body.failSafe) {
        assert.ok(!SUPPORTED.includes(lang), `${lang}: a word-listed language never fails safe: "${m}"`);
        assert.match(r.body.reply, /If this is an emergency, call your local emergency number/);
        assert.equal(r.body.lang, 'en');
        continue;
      }
      const got = replyLanguage(r.body.reply);
      if (got === 'mixed') mixed.push({ lang, m, reply: r.body.reply });
      else if (got !== want) wrong.push({ lang, m, want, got, reply: r.body.reply });
      assert.equal(r.body.lang, want, `${lang}: reported reply language for "${m}"`);
    }
  }
  assert.equal(n, 30);
  assert.deepEqual(mixed, [], 'mixed replies');
  assert.deepEqual(wrong, [], 'wrong-language replies');
});

test('r23 language: a changed card in Spanish / German is fully Spanish / German (the audit\'s mixed replies)', async () => {
  const es = await h.desk('l40', 'Quiero un reembolso parcial del pedido ORD-3040');
  const es2 = await h.desk('l40', '15 dólares', { ticketId: es.body.ticketId });
  const es3 = await h.desk('l40', 'mejor 12 dólares', { ticketId: es.body.ticketId });
  for (const r of [es, es2, es3]) assert.ok(['es'].includes(replyLanguage(r.body.reply)), `es: ${r.body.reply}`);
  const de = await h.desk('l41', 'Ich möchte eine Rückerstattung für ORD-3041, teilweise');
  const de2 = await h.desk('l41', 'die ganze Bestellung', { ticketId: de.body.ticketId });
  for (const r of [de, de2]) assert.equal(replyLanguage(r.body.reply), 'de', `de: ${r.body.reply}`);
  // an order status with no translation: the whole reply is English
  const st = await h.desk('m3', 'Wo ist meine Bestellung ORD-9006?');
  assert.equal(replyLanguage(st.body.reply), 'en', st.body.reply);
});

test('r23 language: a correction after a refund ran becomes a staff card, never the help-article reply', async () => {
  const a = await h.desk('m1', 'refund $10 on ORD-9004');
  assert.equal(a.body.outcome, 'refunded', a.body.reply);
  const b = await h.desk('m1', 'sorry I meant $15 on ORD-9004', { ticketId: a.body.ticketId });
  assert.doesNotMatch(b.body.reply, /help articles/, b.body.reply);
  assert.equal(b.body.outcome, 'escalated');
  assert.equal(b.body.cards.length, 1, JSON.stringify(b.body));
  assert.ok(b.body.cards[0].approvalId);
  const total = h.store.snapshot().refunds.filter(r => r.orderId === 'ORD-9004').reduce((x, r) => x + r.amount, 0);
  assert.equal(total, 10, 'nothing more ran on its own');
  // the same with no order number in the correction
  const c = await h.desk('m2', 'refund $10 on ORD-9005');
  const d = await h.desk('m2', 'oops, I meant $15', { ticketId: c.body.ticketId });
  assert.equal(d.body.cards.length, 1, d.body.reply);
});
