// Round 20, fifth fix round (REVIEW4 rulings 1-3, 5-7). Our own inputs (no reviewer case reused).
//  1. Refund execution takes the order's lock: prior and in-flight refunds are re-read and the money gate re-run inside it, so a
//     second refund that was waiting sees the first and goes to a person (chat agent, fleet tool, approval path).
//  2. An amount whose digits come from more than one script goes to a person.
//  3. A negation inside a reason clause ("abhi tak nahi aaya") is never a withdrawal; a held request stays approvable.
//  5. Fentanyl-patch triage reads misspellings and brand names, drowsiness, blue lips and a sucked patch.
//  6. PNG keep-list chunks must have their exact size; JPEG DQT / DHT are parsed and re-emitted from their tables.
//  7. An OCR-split "R x" / "R ×" label before an Rx number is sealed.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { moneyGate } from '../server/support/money-gate.js';
import { createSupportAgent } from '../server/support/agent.js';
import { createSupportActions, createMockBackend, createSupportTools } from '../server/support/actions.js';
import { createPhiSeal } from '../server/privacy/phi-seal.js';
import { checkEmergency, checkInbound } from '../server/fleet/policy/clinical.js';

const NOW = Date.UTC(2026, 11, 11, 12);
const C = t => ({ text: t, origin: 'customer', at: 1000 });
function shop() {
  const be = createMockBackend({ orders: [{ id: 'ORD-3300', customerId: 'c1', status: 'delivered', total: 90, currency: 'USD', deliveredAt: new Date(NOW - 2 * 86400e3).toISOString() }] });
  // a slow store: the refund call yields, so two requests really overlap
  const slow = { ...be, refund: async (...a) => { await new Promise(r => setTimeout(r, 25)); return be.refund(...a); } };
  const actions = createSupportActions({ db: new Database(':memory:'), backend: slow, sign: false, clock: () => NOW });
  const chat = async (m, o = {}) => { const u = m.find(x => x.role === 'user')?.content || ''; if (o.label === 'support:language') return '{"lang":"en"}'; return JSON.stringify({ intent: 'refund', orderId: u.match(/ORD-\d+/)?.[0] || null, amount: null }); };
  return { be, actions, agent: createSupportAgent({ kb: null, actions, chat }), tools: createSupportTools({ actions, backend: slow, includeActions: true }) };
}
const amounts = be => be.snapshot().refunds.map(r => r.amount);

test('r5 lock: the same request sent from two tickets at once moves money once; the second goes to a person', async () => {
  const { be, agent } = shop();
  const [a, b] = await Promise.all([agent.handle({ customerId: 'c1', text: 'refund $6 on ORD-3300', ticketId: 'k1' }), agent.handle({ customerId: 'c1', text: 'refund $6 on ORD-3300', ticketId: 'k2' })]);
  assert.deepEqual(amounts(be), [6]);
  assert.deepEqual([a.outcome, b.outcome].sort(), ['escalated', 'refunded']);
});

test('r5 lock: $4 and $8 on one ticket at once, and $4 and $70 from two tickets: only the first runs', async () => {
  { const { be, agent } = shop();
    const r = await Promise.all([agent.handle({ customerId: 'c1', text: 'refund $4 on ORD-3300', ticketId: 'same' }), agent.handle({ customerId: 'c1', text: 'refund $8 on ORD-3300', ticketId: 'same' })]);
    assert.equal(amounts(be).length, 1, `moved ${amounts(be)}`); assert.equal(r.filter(x => x.outcome === 'escalated').length, 1); }
  { const { be, agent } = shop();
    const r = await Promise.all([agent.handle({ customerId: 'c1', text: 'refund $4 on ORD-3300', ticketId: 'x1' }), agent.handle({ customerId: 'c1', text: 'refund $70 on ORD-3300', ticketId: 'x2' })]);
    assert.deepEqual(amounts(be), [4]); assert.equal(r[1].outcome, 'escalated'); }
});

test('r5 lock: two fleet refund calls at once (different runs) move only the first; a person\'s approval also re-checks in the lock', async () => {
  const { be, tools } = shop();
  const refund = tools.find(t => t.name === 'support.refund');
  const [a, b] = await Promise.all([
    refund.execute({ args: { orderId: 'ORD-3300', amount: 3 } }, { customerId: 'c1', runId: 'ra', threadId: 'ta', customerTurns: [C('refund $3 on ORD-3300')] }),
    refund.execute({ args: { orderId: 'ORD-3300', amount: 11 } }, { customerId: 'c1', runId: 'rb', threadId: 'tb', customerTurns: [C('refund $11 on ORD-3300')] })]);
  assert.deepEqual(amounts(be), [3]);
  assert.equal(a.executed, true); assert.equal(b.executed, false); assert.ok(b.needsApproval, 'the second waits for a person');
  // two approvals of whole-order cards raised before any refund ran: the second sees the first inside the lock and is held
  const s2 = shop(); const r2 = s2.tools.find(t => t.name === 'support.refund');
  const H = id => ({ customerId: 'c1', runId: id, threadId: id, approvedBy: 'human', confirmedAmount: 90, cardCreatedAt: 5000, customerTurns: [{ text: 'refund ORD-3300', origin: 'customer', at: 1000 }] });
  const res = await Promise.all([r2.execute({ args: { orderId: 'ORD-3300' } }, H('h1')), r2.execute({ args: { orderId: 'ORD-3300' } }, H('h2'))]);
  assert.equal(amounts(s2.be).length, 1, `moved ${amounts(s2.be)}`); assert.equal(res.filter(x => x.executed).length, 1);
});

test('r5 digits: an amount mixing digit scripts goes to a person; one script is still read', () => {
  const g = (t, a) => moneyGate({ action: 'refund', orderId: 'ORD-3300', amount: a, turns: [C(t)], remaining: 90, orderCurrency: 'USD' });
  for (const [t, a] of [['refund $2٠ on ORD-3300', 20], ['refund $٣5 on ORD-3300', 35], ['refund $4० on ORD-3300', 40], ['refund $1٫5٠ on ORD-3300', 1.5]]) assert.equal(g(t, a).allow, false, t);
  assert.equal(g('refund $٢٠ on ORD-3300', 20).allow, true, 'one script (Arabic-Indic) is folded');
  assert.equal(g('refund $20 on ORD-3300', 20).allow, true);
  // a confirmation restating the amount in mixed digits holds too
  assert.equal(moneyGate({ action: 'refund', orderId: 'ORD-3300', amount: 20, turns: [C('refund $20 on ORD-3300'), C('yes $2٠')], remaining: 90 }).allow, false);
});

test('r5 reasons: a negation inside a reason (any language) is not a withdrawal, and a person can still approve the held request', () => {
  for (const t of ['Mera parcel ORD-3300 abhi tak nahi aaya, refund kar do', 'Das Paket ORD-3300 ist nicht angekommen, bitte erstatten Sie es', 'El pedido ORD-3300 no llegó nunca, quiero que me lo reembolsen ya',
    "Ma commande ORD-3300 n'est jamais arrivée, remboursez-moi vite", 'Посылка ORD-3300 не пришла, верните мне деньги срочно']) {
    const g = moneyGate({ action: 'refund', orderId: 'ORD-3300', amount: null, turns: [C(t)], remaining: 90 });
    assert.equal(g.withdrawn, false, `${t}: ${g.reasons.join('; ')}`);
    const h = moneyGate({ action: 'refund', orderId: 'ORD-3300', amount: null, turns: [C(t)], remaining: 90, approvedBy: 'human', confirmedAmount: 90, cardCreatedAt: 2000 });
    assert.equal(h.allow, true, `approvable: ${t}: ${h.reasons.join('; ')}`);
  }
  // real take-backs still block
  for (const t of ['refund ORD-3300 mat karo', 'bitte ORD-3300 nicht erstatten', 'never mind, keep ORD-3300']) assert.equal(moneyGate({ action: 'refund', orderId: 'ORD-3300', turns: [C(t)], remaining: 90 }).withdrawn, true, t);
});

const E = t => checkEmergency(t).emergency || checkInbound(t).emergency;
test('r5 triage: misspelled fentanyl / patch words, brand names, drowsiness, blue lips and a sucked patch', () => {
  for (const t of ['she put two fentanil pathces on and now she cant keep her eyes open', 'my husband has a fentnyl patch on and his lips are going kind of blue',
    'my son was chewing on a duragesik patch he found', 'grandpa sucked on his butrans patch by mistake', 'wearing 3 fentenyl patchs at once for the pain',
    'she has a butrans patch on and she cant keep her eyes open', 'my mom has a fent patch on and her lips look a bit blue']) assert.ok(E(t), t);
  for (const t of ['where do I throw away an old butrans patch', 'my fentanly patch keeps peeling off', 'the pharmacy is out of duragesic patches', 'can you refill my patchs of fentanyl'])
    assert.equal(checkEmergency(t).emergency, false, t);
});

const seal = (t, mode = 'phi') => createPhiSeal({ mode }).sealText(t);
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = b => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
const seg = (marker, data) => { const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(data.length + 2, 2); return Buffer.concat([h, data]); };
const decoded = s => Buffer.from(s.match(/base64,([A-Za-z0-9+/=]+)/)?.[1] || '', 'base64');
const HIDE = 'Tomas Brandt DOB 1961';
test('r5 images: PNG cHRM / gAMA / sRGB of the wrong size are dropped; JPEG DQT / DHT are re-emitted from parsed tables', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
    chunk('gAMA', Buffer.concat([Buffer.from([0, 0, 0xb1, 0x8f]), Buffer.from(HIDE)])), chunk('sRGB', Buffer.concat([Buffer.from([0]), Buffer.from(HIDE)])),
    chunk('cHRM', Buffer.concat([Buffer.alloc(32, 1), Buffer.from(HIDE)])), chunk('gAMA', Buffer.from([0, 0, 0xb1, 0x8f])),
    chunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x60, 0x60, 0x60, 0, 0, 0, 4, 0, 1])), chunk('IEND', Buffer.alloc(0))]);
  const p = decoded(seal(`img data:image/png;base64,${png.toString('base64')}`));
  assert.ok(!p.toString('latin1').includes('Brandt'), 'png: text hidden in a colour chunk survived');
  assert.ok(p.includes(Buffer.from('gAMA')), 'a 4-byte gAMA is kept');
  const dqt = Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 2)]);
  const dht = Buffer.concat([Buffer.from([0]), Buffer.from([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), Buffer.from([5])]);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xdb, Buffer.concat([dqt, Buffer.from(HIDE)])), seg(0xc4, Buffer.concat([dht, Buffer.from(HIDE)])),
    seg(0xdb, dqt), seg(0xc4, dht), seg(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0])), Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34, 0xff, 0xd9])]);
  const j = decoded(seal(`img data:image/jpeg;base64,${jpeg.toString('base64')}`));
  assert.ok(!j.toString('latin1').includes('Brandt'), 'jpeg: text hidden in a table segment survived');
  assert.ok(j.length > 80 && j.includes(Buffer.from([0xff, 0xdb])) && j.includes(Buffer.from([0xff, 0xc4])), 'well-formed tables kept');
});

test('r5 PHI: an OCR-split "R x" / "R ×" label before an Rx number is sealed', () => {
  for (const [t, id] of [['R x 4402918-03  KOVAC, ANA', '4402918'], ['R × 7719024 refills 1', '7719024'], ['r x 3390127', '3390127']]) assert.ok(!seal(t).includes(id), t);
  assert.equal(seal('a 4 x 4 grid'), 'a 4 x 4 grid');
});

// ruling 4: the wider natural phrasings run; the same shapes with a part of the order still go to a person
test('r5 phrasings: natural requests in the wider templates run; part-of-order variants of them are held', () => {
  const g = (t, a = null, cur = 'USD') => moneyGate({ action: 'refund', orderId: 'ORD-3300', amount: a, turns: [C(t)], remaining: 90, orderCurrency: cur });
  for (const [t, a, cur] of [['Could you process a refund for ORD-3300?'], ['I would like to request a refund for my order ORD-3300'], ['¿Me pueden hacer el reembolso de mi pedido ORD-3300?'],
    ['Est-ce que je peux être remboursée pour la commande ORD-3300 ?'], ['Kann ich für die Bestellung ORD-3300 mein Geld zurück bekommen?'], ['Posso ricevere il rimborso per il mio ordine ORD-3300?'],
    ['Vocês podem me devolver o dinheiro do pedido ORD-3300?'], ['Можно получить возврат за заказ ORD-3300?'], ['Mera order ORD-3300 nahi aaya, paise wapas kar do'],
    ['Please process a refund of $12 for ORD-3300, the cable was broken', 12]]) assert.equal(g(t, a ?? null, cur).allow, true, t);
  for (const t of ['Could you process a refund for the cable on ORD-3300?', 'I would like to request a refund for ORD-3300 except shipping', '¿Me pueden hacer el reembolso de la mitad del pedido ORD-3300?',
    'Kann ich für ORD-3300 eine Teilerstattung bekommen?', "Posso avere il rimborso di metà dell'ordine ORD-3300?", 'Vocês podem me devolver o dinheiro do frete do pedido ORD-3300?',
    'Можно вернуть деньги за доставку заказа ORD-3300?', 'ORD-3300 ka aadha refund kar do']) for (const a of [null, 90]) assert.equal(g(t, a).allow, false, `${t} (${a})`);
});
