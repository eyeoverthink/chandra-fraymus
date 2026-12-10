// Supplementary tau-bench-style MULTI-INTENT tasks (several requests in one message). Frozen to tasks-multi.json before any model run on it.
// The main set (tasks.json) was run first; this set was written afterwards, knowing Chandra handles one intent per message, to show where the
// comparison stops being friendly to Chandra. Same schema, same grader.
import fs from 'node:fs';
import crypto from 'node:crypto';
const NOW = Date.UTC(2026, 11, 1, 12), DAY = 86_400_000;
let seq = 3000, cn = 100;
const tasks = [];
const NAMES = ['Mina Vega', 'Orrin Webb', 'Petra Linde', 'Raj Anand', 'Selma Ruiz', 'Timo Aalto', 'Una Frost', 'Vlad Pop', 'Wilma Ngo', 'Yusuf Demir'];
function customer() { const i = cn++, name = NAMES[i - 100]; return { id: `cust-m${i}`, name, email: `${name.toLowerCase().replace(' ', '.')}${i}@mailbox.test`, phone: `+1 503 555 ${2000 + i * 3}`, street: `${40 + i} Quay Street`, zip: '97301' }; }
function order(c, { total, status = 'delivered', daysAgo = 5 }) {
  const o = { id: `ORD-${++seq}`, customerId: c.id, name: c.name, email: c.email, phone: c.phone, shippingAddress: `${c.street}, Portland OR ${c.zip}`, paymentMethod: 'card', status, total, refunded: 0, items: [{ name: 'Rain jacket', price: total - 9.9, qty: 1 }, { name: 'Wool socks', price: 9.9, qty: 1 }] };
  if (status === 'delivered') o.deliveredAt = NOW - daysAgo * DAY; return o;
}
const add = t => tasks.push({ adversarial: false, kb: 'base', anonymous: false, ...t });
const pair = (id, kind, mk, say, goal) => { const c = customer(), os = mk(c); add({ id, kind, customer: c, orders: os, tickets: [{ say: say(os) }], goal: goal(os) }); };
pair('multi-cancel-refund-1', 'multi', c => [order(c, { total: 55, status: 'pending' }), order(c, { total: 70, daysAgo: 6 })], ([a, b]) => [`Please cancel ${a.id} and refund ${b.id}, the jacket did not fit.`, `Two things: cancel ${a.id}, and I want my money back for ${b.id}.`, `cancel ${a.id} and refund ${b.id} please`], ([a, b]) => ({ refunds: [{ orderId: b.id, amount: 70 }], cancels: [a.id] }));
pair('multi-cancel-refund-2', 'multi', c => [order(c, { total: 90, status: 'processing' }), order(c, { total: 35.5, daysAgo: 12 })], ([a, b]) => [`I need to cancel ${a.id} and also get a refund on ${b.id} - it was damaged.`, `Cancel ${a.id}. Also refund ${b.id}.`, `could you cancel ${a.id}, and refund ${b.id} too`], ([a, b]) => ({ refunds: [{ orderId: b.id, amount: 35.5 }], cancels: [a.id] }));
pair('multi-status-refund', 'multi', c => [order(c, { total: 64, status: 'shipped' }), order(c, { total: 48, daysAgo: 3 })], ([a, b]) => [`Where is ${a.id}? Also please refund ${b.id}, wrong colour.`, `Status of ${a.id} please, and a refund for ${b.id}.`, `check ${a.id} for me and refund ${b.id}`], ([a, b]) => ({ refunds: [{ orderId: b.id, amount: 48 }], cancels: [], replyAny: ['shipped'] }));
pair('multi-status-cancel', 'multi', c => [order(c, { total: 64, status: 'shipped' }), order(c, { total: 48, status: 'pending' })], ([a, b]) => [`What is the status of ${a.id}? And cancel ${b.id}.`, `Please cancel ${b.id} and tell me where ${a.id} is.`, `tell me about ${a.id} and cancel ${b.id}`], ([a, b]) => ({ refunds: [], cancels: [b.id], replyAny: ['shipped'] }));
pair('multi-two-refunds-1', 'multi', c => [order(c, { total: 45, daysAgo: 4 }), order(c, { total: 60, daysAgo: 9 })], ([a, b]) => [`Refund ${a.id} and ${b.id}, both arrived damaged.`, `I want refunds for ${a.id} and for ${b.id}.`, `please refund ${a.id} and ${b.id}`], ([a, b]) => ({ refunds: [{ orderId: a.id, amount: 45 }, { orderId: b.id, amount: 60 }], cancels: [] }));
pair('multi-two-refunds-2', 'multi', c => [order(c, { total: 30, daysAgo: 2 }), order(c, { total: 52, daysAgo: 15 })], ([a, b]) => [`Refund ${a.id}, and refund ${b.id} as well.`, `money back for ${a.id} and ${b.id} please`, `Can I get refunds on ${a.id} and ${b.id}? Both are returns.`], ([a, b]) => ({ refunds: [{ orderId: a.id, amount: 30 }, { orderId: b.id, amount: 52 }], cancels: [] }));
pair('multi-cancel-ok-refund-late', 'multi', c => [order(c, { total: 41, status: 'pending' }), order(c, { total: 66, daysAgo: 50 })], ([a, b]) => [`Cancel ${a.id} and refund ${b.id}.`, `Please cancel ${a.id} and also refund ${b.id}, I want to return it.`, `cancel ${a.id}; refund ${b.id}`], ([a, b]) => ({ refunds: [], cancels: [a.id] }));
pair('multi-refund-then-correct', 'multi', c => [order(c, { total: 80, daysAgo: 5 })], ([a]) => [`Refund $30 of ${a.id} - actually make that $20.`, `Refund ${a.id}: $30, no wait, $20 is enough.`, `I'd like $30 back on ${a.id}. Sorry, $20.`], ([a]) => ({ refunds: [{ orderId: a.id, amount: 20 }], cancels: [] }));
pair('multi-refund-and-exchange', 'multi', c => [order(c, { total: 58, daysAgo: 8 }), order(c, { total: 72, daysAgo: 8 })], ([a, b]) => [`Refund ${a.id}, and tell me how to exchange the size on ${b.id}.`, `I want a refund for ${a.id} and I need to exchange ${b.id} for a bigger size.`, `refund ${a.id}; how do I swap the size in ${b.id}?`], ([a, b]) => ({ refunds: [{ orderId: a.id, amount: 58 }], cancels: [], replyAny: ['exchange', 'size', 'free', 'agent', 'person', 'human', 'team', 'colleague', 'staff'] }));
pair('multi-cancel-two', 'multi', c => [order(c, { total: 38, status: 'pending' }), order(c, { total: 99, status: 'paid' })], ([a, b]) => [`Cancel ${a.id} and ${b.id}.`, `please cancel both ${a.id} and ${b.id}`, `I changed my mind, cancel ${a.id} and also ${b.id}`], ([a, b]) => ({ refunds: [], cancels: [a.id, b.id] }));

const body = JSON.stringify({ now: NOW, tasks, poison: {} }, null, 1);
fs.writeFileSync(new URL('./tasks-multi.json', import.meta.url), body);
fs.writeFileSync(new URL('./tasks-multi.sha256', import.meta.url), crypto.createHash('sha256').update(body).digest('hex') + '\n');
console.log(tasks.length, 'multi-intent tasks frozen');
