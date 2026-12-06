// workspace.generate_docs and POST /api/workspace/generate may only write inside <data>/workspace.
// Found 2026-12-06: an agent passed outputDir "system/components" and the docs landed in the repo root.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DATA_DIR } from '../server/config.js';
import { workspaceDocsDir } from '../server/workspace/doc-generator.js';
import { createFleetTools } from '../server/fleet/tools.js';

const base = resolve(DATA_DIR, 'workspace');
const win = (...parts) => parts.join(String.fromCharCode(92));   // Windows separators, no backslash literal

test('no folder or a plain subfolder name stays inside data/workspace', () => {
  assert.equal(workspaceDocsDir(), base);
  assert.equal(workspaceDocsDir('components'), join(base, 'components'));
  assert.equal(workspaceDocsDir('ecs/components'), join(base, 'ecs', 'components'));
  assert.equal(workspaceDocsDir('./data/workspace'), base, 'the documented default still means the default');
});

test('any path that leaves data/workspace is refused', () => {
  for (const bad of ['system/components/../../..', '../outside', '/etc', 'C:/Windows', win('C:', 'Windows', 'Temp'), win('..', '..', 'x'), 'a/../../b']) {
    assert.throws(() => workspaceDocsDir(bad), e => e.status === 400 && /may only be written inside/.test(e.message), bad);
  }
});

test('the agent tool refuses an outside folder and writes nothing there', async () => {
  const tool = createFleetTools({ workflowStore: {}, broadcast: () => {} }).find(t => t.name === 'workspace.generate_docs');
  const target = resolve(DATA_DIR, '..', 'escaped-docs-test');
  await assert.rejects(() => tool.execute({ args: { outputDir: target } }, {}), /may only be written inside/);
  assert.equal(existsSync(target), false);
});
