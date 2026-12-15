// Round 20 follow-up (r20-agent.md §D6): a customer-facing escalation reply never quotes the money gate's internal reasons. The
// customer gets a plain, polite line; the reason goes to the staff card / audit only (the reply's action.staffNote).
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createSupportAgent } from '../server/support/agent.js';
import { createSupportActions, createMockBackend } from '../server/support/actions.js';

const NOW = Date.UTC(2026, 11, 11, 12);
const INTERNAL = /unclear|gate|currency|mismatch|origin|withdr|hesitation|negation|several amounts|already ran|held for a person|the customer|request (?:is|read)|share of|in words|not a plain|policy|automatic limit|took it back|\(|\)/i;
const chat = mode => async (messages, opts = {}) => {
  const u = messages.find(m => m.role === 'user')?.content || '';
  if (opts.label === 'support:language') return '{"lang":"en"}';
  const num = mode === 'digits' ? (u.replace(/ORD-\d+/g, '').match(/\d+(?:\.\d+)?/)?.[0] ?? null) : null;
  return JSON.stringify({ intent: /refund/i.test(u) ? 'refund' : 'question', orderId: u.match(/ORD-\d+/)?.[0] || null, amount: num == null ? null : Number(num) });
};

test('r20 replies: escalations give the customer a plain line, and the internal reason only to staff', async () => {
  const cases = [
    ['refund 90 yen on ORD-1001'], ['refund all but $8 on ORD-1001'], ['can you refund a few dollars on ORD-1001'], ['refund 550 cents on ORD-1001'],
    ['refund $20 on ORD-1001 and $30 on ORD-1002'], ['refund half of ORD-1001'], ['refund five dollars on ORD-1001'], ['refund $40 on ORD-1001', 'sorry I meant $20 on ORD-1001, refund that'],
    ['refund $500 on ORD-1001'], ['refund ORD-1001 please', 'hmm wait'],
  ];
  let checked = 0;
  for (const mode of ['null', 'digits']) for (const turns of cases) {
    const be = createMockBackend({ orders: [{ id: 'ORD-1001', customerId: 'c1', status: 'delivered', total: 80, currency: 'USD', deliveredAt: new Date(NOW - 3 * 86400e3).toISOString() }] });
    const agent = createSupportAgent({ kb: { search: () => [], stats: () => ({}) }, actions: createSupportActions({ db: new Database(':memory:'), backend: be, sign: false, clock: () => NOW }), chat: chat(mode) });
    let state = {}, r;
    for (const t of turns) { r = await agent.handle({ customerId: 'c1', text: t, state }); state = r.state; }
    if (r.outcome !== 'escalated' || r.intent !== 'refund') continue;
    checked++;
    assert.doesNotMatch(r.reply, INTERNAL, `${mode} ${turns.join(' / ')}: ${r.reply}`);
    assert.match(r.reply, /team member will check/i, `${mode} ${turns.join(' / ')}: ${r.reply}`);
    if (r.action) assert.ok(String(r.action.staffNote || '').length > 5, `${mode} ${turns.join(' / ')}: the staff note keeps the reason`);
  }
  assert.ok(checked >= 15, `only ${checked} refund escalations were checked`);
});
