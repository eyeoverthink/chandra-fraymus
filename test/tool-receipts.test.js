// Tool-call receipts: signed SVA-ER/1 receipts of agent runs and human decisions, checkable with Chandra's key alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { verifyAnyReceipt, generateEd25519Keypair, mintSvaEr1, canonical, sha256Hex } from '@eyeoverthink/sva-gate/receipt';

migrateWorkspaces();
const R = await import('../server/fleet/receipts.js');
const { decideApproval } = await import('../server/fleet/runtime.js');

const SECRET = 'sk-live-THIS-MUST-NOT-APPEAR-1234567890abcdef';

test('a run receipt covers every tool call, binds the reply, holds hashes only, and verifies only with Chandra\'s key', () => {
  const run = 'run-' + randomUUID();
  R.noteToolCall(run, { tool: 'hermes.scrape', args: { url: 'https://example.com', token: SECRET }, result: { text: 'hello' }, ms: 12, agentId: 'concierge' });
  R.noteToolCall(run, { tool: 'commerce.publish_shopify', args: { id: 1 }, refused: 'writ denied: test' });
  R.noteToolCall(run, { tool: 'reason', args: { problem: '2+2' }, result: { error: 'timeout' }, ms: 5 });
  const id = R.receiptForRun(run, { status: 'done', reply: 'The answer is 4.' });
  const r = R.getReceipt(id);
  assert.equal(r.kind, 'run'); assert.equal(r.toolCalls, 2); assert.equal(r.refusals, 1);
  assert.equal(r.receipt.entries.length, 4, '3 events + mission.complete');
  assert.ok(!JSON.stringify(r).includes(SECRET) && !JSON.stringify(r).includes('example.com'), 'no arguments in the receipt');
  const d = JSON.parse(r.deliverable);
  assert.equal(d.replySha256, sha256Hex('The answer is 4.'));
  assert.equal(R.verifyReceipt(r.receipt, r.deliverable).outcome, 'verified');
  const pub = R.publicKey().publicKeyHex;
  assert.equal(verifyAnyReceipt(r.receipt, { deliverable: r.deliverable, expectedPublicKeys: [pub] }).outcome, 'verified', 'anyone with the public key');
  assert.equal(verifyAnyReceipt(r.receipt, { deliverable: r.deliverable }).outcome, 'integrity_only', 'no key named: not verified');
  // tampering: a call made to look successful, or a different reply
  const t = JSON.parse(JSON.stringify(r.receipt)); t.entries[2].data.ok = true;
  assert.equal(R.verifyReceipt(t, r.deliverable).outcome, 'verification_failed');
  assert.equal(R.verifyReceipt(r.receipt, canonical({ ...d, replySha256: sha256Hex('The answer is 5.') })).outcome, 'verification_failed');
  // a receipt minted by anyone else, intact, is refused for Chandra
  const other = mintSvaEr1({ rSan: d, events: [], keypair: generateEd25519Keypair() });
  assert.equal(R.verifyReceipt(other.receipt, other.deliverable).outcome, 'untrusted_signer');
  // a run with no tool calls gets none; a second end of the same run mints nothing more
  assert.equal(R.receiptForRun('run-' + randomUUID(), { status: 'done', reply: 'hi' }), null);
  assert.equal(R.receiptForRun(run, { status: 'done' }), null);
});

test('the signing key persists: the same public key after a reload of the key file', async () => {
  const a = R.publicKey().publicKeyHex;
  assert.match(a, /^[0-9a-f]{64}$/);
  const fresh = await import('../server/fleet/receipts.js?again=' + Date.now());
  assert.equal(fresh.publicKey().publicKeyHex, a);
});

function seed() {
  const thread = randomUUID(), run = randomUUID(), id = randomUUID(), t = Date.now();
  db.prepare('INSERT INTO threads (id, user_id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(thread, 'local', 'concierge', 'test', t, t);
  db.prepare("INSERT INTO runs (id, thread_id, user_id, status, provider, model, steps, created_at, updated_at) VALUES (?, ?, ?, 'awaiting_approval', 'ollama', 'concierge:default', 1, ?, ?)").run(run, thread, 'local', t, t);
  db.prepare("INSERT INTO approvals (id, run_id, thread_id, user_id, call_id, tool, args, status, created_at) VALUES (?, ?, ?, 'local', 'c1', 'no.such.tool', ?, 'pending', ?)").run(id, run, thread, JSON.stringify({ secret: SECRET }), t);
  return { id, run };
}

test('a person declining or approving an action is receipted at once, through the real decideApproval', async () => {
  const no = seed();
  await decideApproval('local', no.id, false);
  const rn = R.listReceipts({ kind: 'approval', limit: 50 }).find(x => x.approvalId === no.id);
  assert.ok(rn, 'declined approval receipted');
  const fn = R.getReceipt(rn.id);
  assert.equal(fn.decision, 'rejected');
  assert.equal(JSON.parse(fn.deliverable).executed, false);
  assert.equal(R.verifyReceipt(fn.receipt, fn.deliverable).outcome, 'verified');
  assert.ok(!JSON.stringify(fn).includes(SECRET));

  const yes = seed();
  const out = await decideApproval('local', yes.id, true);
  assert.equal(out.status, 'approved');
  const ry = R.listReceipts({ kind: 'approval', limit: 50 }).find(x => x.approvalId === yes.id);
  const fy = R.getReceipt(ry.id);
  const dy = JSON.parse(fy.deliverable);
  assert.equal(dy.decision, 'approved'); assert.equal(dy.executed, true);
  assert.equal(dy.ok, false, 'the tool is not registered, so it ran and failed — the receipt says so');
  assert.ok(fy.receipt.entries.some(e => e.kind === 'tool.call' && e.data.approvedBy === 'human'));
  assert.equal(R.verifyReceipt(fy.receipt, fy.deliverable).outcome, 'verified');
  const st = R.receiptStats();
  assert.ok(st.approvals.receipts >= 2 && st.approvals.declined >= 1);
  assert.equal(st.selfCheck.verified, st.selfCheck.checked);
});
