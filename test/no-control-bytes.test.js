import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// A regex written as "\b" through a tool that reads "\b" as a string escape lands as a literal backspace byte (0x08):
// the pattern then never matches and nothing fails. It has happened three times (STYLE_STICK, the facts pronoun
// guard, the clip-edit side check). No source file has a reason to hold one.
const ROOTS = ['server', 'scripts', 'client/src', 'test'];
function* files(dir) {
  for (const n of readdirSync(dir)) {
    if (n === 'node_modules' || n.startsWith('.')) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) yield* files(p); else if (/\.(m?js|jsx|py)$/.test(n)) yield p;
  }
}
test('no source file holds a backspace or other stray control byte', () => {
  const bad = [];
  for (const r of ROOTS) for (const f of files(r)) {
    const s = readFileSync(f, 'latin1');
    const i = s.search(/[\x00-\x08\x0b\x0e-\x1f]/);
    if (i >= 0) bad.push(`${f}: line ${s.slice(0, i).split('\n').length}`);
  }
  assert.deepEqual(bad, []);
});
