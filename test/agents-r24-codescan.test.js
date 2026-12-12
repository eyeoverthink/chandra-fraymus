// Round 24 (ruling 2): a code-reading test, so a new bypass of the inbound guard fails CI.
// It reads every source file under server/ and finds each place that writes a table holding customer text (messages, threads and
// their titles, support_tickets, the route log, the inbound guard log) and each call that starts a run. Each one must be one of the
// guarded functions, or on the short reviewed allow-list below, each entry with its reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = join(process.cwd(), 'server');
const files = [];
(function walk(d) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (n === 'node_modules' || n.startsWith('.')) continue;
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(?:m?js|cjs)$/.test(n)) files.push(p);
  }
})(ROOT);
const rel = p => relative(process.cwd(), p).split(sep).join('/');
const src = Object.fromEntries(files.map(f => [rel(f), readFileSync(f, 'utf8')]));

/** The name of the function a source offset sits in (the nearest function declaration / arrow assignment above it). */
function enclosing(text, at) {
  const before = text.slice(0, at);
  const re = /(?:^|\n)[ \t]*(?:export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|(?:^|\n)[ \t]*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g;
  let m, name = '(top level)';
  while ((m = re.exec(before))) name = m[1] || m[2];
  return name;
}

// The tables that hold customer / patient text. A write to one of them is allowed only in these functions.
const CUSTOMER_TABLES = ['messages', 'threads', 'support_tickets', 'route_decisions', 'route_examples', 'inbound_guard_log'];
const ALLOWED_WRITERS = {
  'server/fleet/runtime.js': {
    addMsg: 'the ONE writer of messages rows: a user-role row is refused unless it carries a guardInbound result, and then only the sealed text is stored',
    beginRun: 'the thread row of a guarded run start (startRun -> guardInbound -> beginRun): its title is a fixed name or the sealed text',
    delegateRun: 'a delegated run: its task went through guardInbound (origin agent); the thread title is the sealed task or a fixed name',
    openDeskThread: 'a desk ticket thread: a fixed title holding only the ticket id',
  },
  'server/fleet/inbound.js': { recordInboundGuard: 'the guard log holds the sealed text only (written by the guard itself)' },
  'server/fleet/owned-routes-service.js': {
    recordExample: 'route examples copy the task from the stored messages row (already sealed by the guarded writer)',
    recordDecision: 'the route log: every caller passes the stored (sealed) user message, see the call-site check below',
  },
  'server/support/customer-context.js': { remember: 'support_tickets: the issue text is sealed by sealCustomerText (the inbound PHI seal) before the insert' },
};

test('r24 code scan: every write to a table holding customer text is in a guarded function or on the reviewed allow-list', () => {
  const found = [];
  const re = new RegExp(String.raw`\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE)\s+["\`]?(${CUSTOMER_TABLES.join('|')})["\`]?(?![\w])`, 'gi');
  for (const [f, text] of Object.entries(src)) {
    for (const m of text.matchAll(re)) {
      const fn = enclosing(text, m.index);
      const line = text.slice(0, m.index).split('\n').length;
      // an UPDATE that sets only bookkeeping columns (times, an outcome code) holds no customer text
      if (/^UPDATE/i.test(m[0])) {
        const set = text.slice(m.index, m.index + 300).match(/\bSET\s+([\s\S]*?)\s+WHERE\b/i)?.[1] || '';
        const cols = set.split(',').map(x => x.trim().split(/\s*=/)[0].toLowerCase());
        if (cols.length && cols.every(c => ['updated_at', 'settled_at', 'outcome'].includes(c))) continue;
      }
      found.push({ f, line, fn, table: m[1].toLowerCase(), ok: !!ALLOWED_WRITERS[f]?.[fn] });
    }
  }
  const bad = found.filter(x => !x.ok).map(x => `${x.f}:${x.line} ${x.fn}() writes ${x.table}`);
  assert.deepEqual(bad, [], 'a new writer of customer text must go through the guarded functions (or be reviewed onto the allow-list with a reason)');
  // the allow-list stays honest: each entry is still used
  for (const [f, fns] of Object.entries(ALLOWED_WRITERS)) for (const fn of Object.keys(fns)) {
    assert.ok(found.some(x => x.f === f && x.fn === fn), `allow-list entry ${f} ${fn}() no longer writes a customer table: remove it`);
  }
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

test('r24 code scan: /api/support/answer and the support memory go through the guard and the seal', () => {
  const routes = src['server/support/routes.js'];
  const at = routes.indexOf("'/api/support/answer'");
  const block = routes.slice(at, routes.indexOf('}));', at));
  assert.match(block, /guardInbound\(|answerGuarded\(/, '/api/support/answer runs the inbound guard first');
  const ctx = src['server/support/customer-context.js'];
  assert.match(ctx, /sealCustomerText\(/, 'support memory seals with the inbound seal');
});
