// Round 25 (ruling 4): the widened code scan (agents-r24-codescan) must FAIL on the old /api/agent/runs code and pass after the fix.
// The scan runs here on copies of the server sources with one change each: the agent service as it was before round 25 (no guard, no
// seal: the guard call and the at-rest sealing taken out of the current file), a new function that inserts a goal into agent_messages,
// a new table with a free-text column nobody reviewed, and a new INSERT into messages outside addMsg.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readServerSources, checkCustomerTextWrites } from './helpers/customer-text-scan.js';
import { GUARDED_WRITERS, REVIEWED_TABLES } from './helpers/customer-text-review.js';

const real = readServerSources(process.cwd());
const lists = { guarded: GUARDED_WRITERS, reviewed: REVIEWED_TABLES };
const scan = src => { const r = checkCustomerTextWrites(src, lists); return [...r.unreviewed.map(t => `unreviewed ${t}`), ...r.bad, ...r.weak]; };

test('r25 code scan: passes on the fixed tree', () => {
  assert.deepEqual(scan(real), []);
});

test('r25 code scan: fails on the old agent service (no guard before the agent_runs insert, goal and output stored as written)', () => {
  const svc = real['server/agent/service.js'];
  // the pre-round-25 shape: no guardInbound in startRun, no at-rest sealing anywhere
  const old = svc.replace(/const guard = await guardInbound\([^\n]*\n/, '').replace(/if \(guard\.emergency\)[^\n]*\n/, '').replace(/const sealedGoal = guard\.sealedText;/, 'const sealedGoal = request.goal;')
    .replace(/atRest\(id, ([^()]*(?:\([^()]*\))?[^()]*)\)/g, '$1').replace(/const atRest = [^\n]*\n/, '');
  assert.notEqual(old, svc);
  assert.doesNotMatch(old, /guardInbound\(|atRest\(/);
  const found = scan({ ...real, 'server/agent/service.js': old });
  assert.ok(found.some(x => /startRun\(\) writes agent_runs/.test(x)), found.join('\n'));
  assert.ok(found.some(x => /work\(\) writes agent_messages/.test(x)), found.join('\n'));
});

test('r25 code scan: fails on a new unguarded writer, a new unreviewed table and an INSERT into messages outside addMsg', () => {
  const svc = real['server/agent/service.js'];
  const extra = `${svc}\nfunction rememberGoal(db, request) { db.prepare('INSERT INTO agent_messages(conversation_id,run_id,role,content,created_at) VALUES (?,?,?,?,?)').run(request.conversationId, 'x', 'user', request.goal, Date.now()); }\n`;
  assert.ok(scan({ ...real, 'server/agent/service.js': extra }).some(x => /rememberGoal\(\) writes agent_messages/.test(x)));
  const table = `export function initIntake(db) { db.exec('CREATE TABLE IF NOT EXISTS patient_intake (id TEXT PRIMARY KEY, complaint TEXT, created_at INTEGER)'); }\n`;
  assert.ok(scan({ ...real, 'server/clinic/intake.js': table }).some(x => /unreviewed patient_intake/.test(x)));
  const msg = `export function logLine(db, t) { db.prepare("INSERT INTO messages (thread_id, role, content, created_at) VALUES (?, 'user', ?, ?)").run('t', t, Date.now()); }\n`;
  assert.ok(scan({ ...real, 'server/support/log.js': msg }).some(x => /logLine\(\) writes messages/.test(x)));
});
