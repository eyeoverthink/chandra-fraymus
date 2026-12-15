// 2026-12-10 app bench (qwen3-coder:30b, csv-import): own tests 5/5, hidden 5/7. The spec's rules "age an integer 0-130" and
// "email unique (also across earlier imports)" were never tested because the Tests item only listed "a bad age" and "a
// duplicate email". Rule clauses with a constraint that no listed bullet covers now become required own tests too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { specRequirements, specRuleRequirements, specTestRequirements, ownTestGate, MAX_RULE_TESTS } from '../server/agent/app-test-gate.js';

const CSV = 'CSV import with validation. Node.js 20+ HTTP JSON API using only built-in modules (node:http, node:crypto, node:test, node:assert). No packages. Export createApp() from src/app.js returning an http.Server that is not listening, so tests can listen on port 0. package.json: "type":"module", "scripts": {"test": "node --test"}. Keep all data in memory.\n'
  + '1. POST /import takes a CSV body with header line name,email,age. Validation per row: name non-empty, email contains exactly one @ with text on both sides, age an integer 0-130, email unique (also across earlier imports). Valid rows are stored.\n'
  + '2. Reply {imported:n, errors:[{line, reason}]} where line is the 1-based CSV line number. A body without the exact header gets 400.\n'
  + '3. GET /people returns all stored rows.\n'
  + '4. Tests: all-valid import, a file with a bad email, a bad age and a duplicate email reports 3 errors with the right line numbers and imports the rest, missing header is 400.';

test('csv-import: the range and the across-imports rule become required tests; setup lines and covered rules do not', () => {
  const rules = specRuleRequirements(CSV).map(r => r.text);
  assert.ok(rules.some(t => /age an integer 0-130/.test(t)), rules.join(' | '));
  assert.ok(rules.some(t => /email unique \(also across earlier imports\)/.test(t)), rules.join(' | '));
  assert.ok(rules.every(t => !/node|package\.json|createApp|memory|built-in/i.test(t)), 'no setup clause');
  const all = specRequirements(CSV);
  assert.equal(all.length, specTestRequirements(CSV).length + rules.length);
  assert.deepEqual(all.map(r => r.n), all.map((_, i) => i + 1));
});

test('labels in parentheses are not rules; status codes, otherwise and unique are', () => {
  const spec = '1. Users: alice (admin), bob (editor), carol (viewer).\n2. POST /login {username} returns {token} (random hex).\n'
    + '3. Notes need a Bearer token (401 otherwise), titles are unique per user.\n4. Tests: login works, create a note.';
  const rules = specRuleRequirements(spec).map(r => r.text);
  assert.ok(rules.every(t => !/alice|bob|carol|random hex/.test(t)), rules.join(' | '));
  assert.ok(rules.some(t => /401 otherwise/.test(t)), rules.join(' | '));
  assert.ok(rules.some(t => /titles are unique per user/.test(t)), rules.join(' | '));
});

test('at most MAX_RULE_TESTS rules; no "Tests:" item means no requirements at all (the gate does not apply)', () => {
  const fields = ['price', 'quantity', 'weight', 'height', 'width', 'depth', 'speed', 'length', 'volume'];
  const many = fields.map((f, i) => `${i + 1}. The ${f} field is an integer 1-${i + 10} (400 otherwise).`).join('\n') + '\n10. Tests: create works.';
  assert.equal(specRuleRequirements(many).length, MAX_RULE_TESTS);
  assert.deepEqual(specRequirements('1. Field f is an integer 0-9 (400 otherwise).\n2. GET /x returns it.'), []);
});

test('a test named after the rule covers it; without one the gate names the rule as missing', () => {
  const reqs = specRequirements(CSV);
  const ageRule = reqs.find(r => /age an integer/.test(r.text));
  const src = (names) => names.map(n => `test('${n}', async () => { const r = await fetch(url + '/import', { method: 'POST', body }); assert.equal(r.status, 200); });`).join('\n');
  const base = ['all-valid import', 'a file with a bad email, a bad age and a duplicate email reports 3 errors with the right line numbers and imports the rest', 'missing header is 400'];
  const without = ownTestGate(reqs, [{ file: 'test/app.test.js', content: src(base) }]);
  assert.equal(without.ok, false);
  assert.ok(without.missing.some(m => m.n === ageRule.n), JSON.stringify(without.missing.map(m => m.text)));
  const named = reqs.filter(r => r.rule).map(r => r.text.replace(/ \(edge cases\)$/, '').replace(/[()']/g, ''));
  const withRules = ownTestGate(reqs, [{ file: 'test/app.test.js', content: src([...base, 'email contains exactly one @ with text on both sides', ...named]) }]);
  assert.ok(!withRules.missing.some(m => m.n === ageRule.n), JSON.stringify(withRules.missing.map(m => m.text)));
});
