import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runSkillProcess, unsafeIntegers } from '../server/intelligence/skill-forge.js';

test('unsafeIntegers finds integers past 2^53 anywhere in a result, and nothing else', () => {
  assert.equal(unsafeIntegers({ result: 391 }), null);
  assert.equal(unsafeIntegers({ result: 1.5e300 }), '1.5e+300');
  assert.equal(unsafeIntegers({ result: '121932631112635269' }), null, 'a string is exact');
  assert.equal(unsafeIntegers({ a: [1, { b: 121932631112635260 }] }), '121932631112635260');
  assert.equal(unsafeIntegers({ result: 0.1 + 0.2 }), null, 'fractions are not integers');
});

test('a skill that multiplies in doubles is refused past 2^53; one that uses BigInt strings is exact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-exact-'));
  try {
    const float = join(dir, 'float.js'), big = join(dir, 'big.js');
    const head = "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const [a,b]=JSON.parse(s).text.split(' times ');";
    writeFileSync(float, head + "console.log(JSON.stringify({result:Number(a)*Number(b)}))});");
    writeFileSync(big, head + "console.log(JSON.stringify({result:(BigInt(a)*BigInt(b)).toString()}))});");
    const small = await runSkillProcess(float, { text: '17 times 23' });
    assert.equal(small.ok, true); assert.equal(small.output.result, 391);
    const bad = await runSkillProcess(float, { text: '123456789 times 987654321' });
    assert.equal(bad.ok, false, 'the rounded product is not passed off as an answer');
    assert.match(bad.parseError, /beyond 2\^53/);
    const good = await runSkillProcess(big, { text: '123456789 times 987654321' });
    assert.equal(good.ok, true); assert.equal(good.output.result, '121932631112635269');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
