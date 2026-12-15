// Round 24 (ruling 2): a code-reading test, so a new bypass of the inbound guard fails CI.
// Round 25 (ruling 4): widened. The tables are no longer a fixed list: every table any CREATE TABLE under server/ defines with a
// free-text column (content, text, message, body, goal, request, title, note, args, output ...) is discovered from the schema, and
// every INSERT / REPLACE / UPDATE in server/ that writes such a column is found (test/helpers/customer-text-scan.js). Each discovered
// table is either one customer or patient words can reach, whose writes must be in the guarded functions (some of which must still
// call the guard / the seal), or a table reviewed as one no customer channel writes, with the reason (test/helpers/customer-text-review.js).
// It also checks each call that starts a run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readServerSources, checkCustomerTextWrites, enclosingFunction, functionSource } from './helpers/customer-text-scan.js';
import { GUARDED_WRITERS, REVIEWED_TABLES } from './helpers/customer-text-review.js';

const src = readServerSources(process.cwd());
const enclosing = (text, at) => enclosingFunction(text, at);

test('r24/r25 code scan: every write of a free-text column of a table customer text can reach is in a guarded function or reviewed', () => {
  const r = checkCustomerTextWrites(src, { guarded: GUARDED_WRITERS, reviewed: REVIEWED_TABLES });
  assert.ok(r.discovered.length >= 100, `the schema was read (${r.discovered.length} tables with free-text columns)`);
  for (const t of ['messages', 'threads', 'support_tickets', 'route_decisions', 'route_examples', 'inbound_guard_log', 'agent_runs', 'agent_messages'])
    assert.ok(r.discovered.includes(t), `${t} is discovered from the schema`);
  assert.deepEqual(r.unreviewed, [], 'a table with a free-text column must be put on the guarded list or the reviewed list (with a reason)');
  assert.deepEqual(r.bad, [], 'a new writer of customer text must go through the guarded functions (or be reviewed with a reason)');
  assert.deepEqual(r.weak, [], 'a guarded writer no longer calls its guard / seal');
  assert.deepEqual(r.stale, [], 'the lists stay honest: each entry is still used');
  for (const [t, why] of Object.entries(REVIEWED_TABLES)) assert.ok(typeof why === 'string' && why.length >= 20, `${t} has a reason`);
});

test('r24 code scan: the runtime\'s user-message writer refuses a user row without a guard result', () => {
  const rt = src['server/fleet/runtime.js'];
  const start = rt.indexOf('function addMsg(');
  assert.ok(start >= 0, 'addMsg exists');
  const body = rt.slice(start, rt.indexOf('\n}\n', start));
  assert.match(body, /role === 'user'/, 'addMsg checks the role');
  assert.match(body, /isGuardResult\(/, 'addMsg checks that a user row carries a genuine guardInbound result');
  // every addMsg call that writes a user row passes the guard
  const calls = [...rt.matchAll(/addMsg\([^\n]*role:\s*'user'[^\n]*/g)].map(m => m[0]);
  for (const c of calls) assert.match(c, /guard:/, `a user row written without its guard: ${c.slice(0, 120)}`);
  // the desk writes its customer lines through the guarded desk writer only
  for (const [f, text] of Object.entries(src)) {
    for (const m of text.matchAll(/addDeskMessage\([^\n]*?,\s*'user'/g)) assert.fail(`${f}: a desk user line written without its guard: ${m[0].slice(0, 120)}`);
  }
});

test('r24 code scan: every run start goes through the guard inside startRun', () => {
  const rt = src['server/fleet/runtime.js'];
  const sr = rt.indexOf('export async function startRun(');
  assert.ok(sr >= 0, 'startRun is the async guarded entry point');
  const body = rt.slice(sr, rt.indexOf('\n}\n', sr));
  assert.match(body, /guardInbound\(/, 'startRun runs guardInbound');
  assert.match(body, /beginRun\(/, 'startRun hands the guard result to beginRun');
  // beginRun (the unguarded half) is private to the runtime and called only from startRun
  assert.doesNotMatch(rt, /export\s+(?:async\s+)?function\s+beginRun/, 'beginRun is not exported');
  const begins = [...rt.matchAll(/\bbeginRun\(/g)].map(m => enclosing(rt, m.index)).filter(n => n !== 'beginRun');
  assert.deepEqual([...new Set(begins)], ['startRun'], 'beginRun is called only from startRun');
  // no other module starts a run some other way: the runtime exports no unguarded starter
  for (const [f, text] of Object.entries(src)) {
    if (f === 'server/fleet/runtime.js') continue;
    assert.doesNotMatch(text, /\bbeginRun\b/, `${f} reaches the unguarded run start`);
  }
  // the route log is written with the stored (sealed) user message
  for (const m of rt.matchAll(/recordDecision\(\{[^\n]*/g)) assert.match(m[0], /task:\s*lastUserMsg\.content/, `the route log takes the stored message: ${m[0].slice(0, 120)}`);
});

test('r25 code scan: the operator\'s agent runs (/api/agent/runs, scheduled, pre-planned) all start through the guarded startRun', () => {
  const svc = src['server/agent/service.js'];
  const sr = functionSource(svc, 'startRun');
  assert.match(sr, /guardInbound\(/, 'agent startRun runs the inbound guard');
  assert.ok(sr.indexOf('guardInbound(') < sr.indexOf('INSERT INTO agent_runs'), 'the guard runs before the run row is written');
  assert.match(sr, /clinical_emergency/, 'an emergency is refused');
  // every public start is startRun
  for (const name of ['start', 'startScheduled', 'startWithPlan']) assert.match(functionSource(svc, name), /startRun\(/, `${name} goes through startRun`);
  const starts = [...svc.matchAll(/\bstartRun\(/g)].map(m => enclosing(svc, m.index)).filter(n => n !== 'startRun');
  assert.deepEqual([...new Set(starts)].sort(), ['start', 'startScheduled', 'startWithPlan'], 'startRun is the only way in');
  const rtm = src['server/runtime.js'];
  for (const m of rtm.matchAll(/app\.post\('\/api\/agent\/runs'[^\n]*/g)) assert.match(m[0], /agent\.start\(/, `the route uses the guarded start: ${m[0].slice(0, 120)}`);
});

test('r24 code scan: /api/support/answer and the support memory go through the guard and the seal', () => {
  const routes = src['server/support/routes.js'];
  const at = routes.indexOf("'/api/support/answer'");
  const block = routes.slice(at, routes.indexOf('}));', at));
  assert.match(block, /guardInbound\(|answerGuarded\(/, '/api/support/answer runs the inbound guard first');
  const ctx = src['server/support/customer-context.js'];
  assert.match(ctx, /sealCustomerText\(/, 'support memory seals with the inbound seal');
});
