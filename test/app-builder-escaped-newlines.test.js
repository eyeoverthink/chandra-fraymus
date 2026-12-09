// R10: a model-written file whose line breaks are the two characters `\` `n` (bench 2026-12-09, url-shortener on
// qwen3:14b: "\ndescribe('POST /shorten', ...") is repaired when that makes it parse, instead of being reverted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { unescapeLiteralNewlines, repairEscapedNewlines, defaultCheckSyntax } from '../server/agent/app-builder.js';

const BROKEN = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\\n\\ndescribe('POST /shorten', () => {\\n  test('creates', () => {\\n    assert.equal(1, 1);\\n  });\\n});\\n";

test('unescapeLiteralNewlines turns literal \\n line breaks into real ones', () => {
  const fixed = unescapeLiteralNewlines(BROKEN);
  assert.ok(fixed);
  assert.match(fixed, /\ndescribe\('POST \/shorten'/);
  assert.doesNotMatch(fixed, /\\n/);
});

test('ordinary code with a few "\\n" escapes inside strings is left alone', () => {
  const src = "const a = 'x\\ny';\nconst b = `p\\nq`;\nconsole.log(a + '\\n' + b);\nexport { a, b };\n";
  assert.equal(unescapeLiteralNewlines(src), null);
});

test('repairEscapedNewlines keeps a repair that parses and reverts one that does not', async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-escnl-')));
  try {
    await fs.mkdir(path.join(dir, 'test'));
    await fs.writeFile(path.join(dir, 'test', 'app.test.js'), BROKEN);
    const hopeless = "\\nconst x = ;\\nconst y = ;\\nconst z = ;\\n";
    await fs.writeFile(path.join(dir, 'test', 'bad.test.js'), hopeless);
    assert.equal((await defaultCheckSyntax(path.join(dir, 'test', 'app.test.js'))).ok, false);
    const repaired = await repairEscapedNewlines(dir, ['test/app.test.js', 'test/bad.test.js']);
    assert.deepEqual(repaired, ['test/app.test.js']);
    assert.equal((await defaultCheckSyntax(path.join(dir, 'test', 'app.test.js'))).ok, true);
    assert.equal(await fs.readFile(path.join(dir, 'test', 'bad.test.js'), 'utf8'), hopeless);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
