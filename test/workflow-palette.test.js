import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Every node kind the engine can run must be offered on the canvas palette (so the two cannot drift apart again).
test('canvas palette offers every node type the workflow engine handles', () => {
  const engine = readFileSync(new URL('../server/workflow/engine.js', import.meta.url), 'utf8');
  const canvas = readFileSync(new URL('../client/src/panels/WorkflowCanvas.jsx', import.meta.url), 'utf8');
  const kinds = new Set([...engine.matchAll(/return '([a-z_]+)'/g)].map(m => m[1]));
  kinds.delete('unknown');
  kinds.delete('fraymus_tool'); // reached through the tool:* entries
  const offered = new Set([...canvas.matchAll(/type: '([a-z_:.]+)'/g)].map(m => m[1]));
  const missing = [...kinds].filter(k => !offered.has(k));
  assert.deepEqual(missing, []);
});

test('canvas run uses the id returned by save, not workflows[0]', () => {
  const canvas = readFileSync(new URL('../client/src/panels/WorkflowCanvas.jsx', import.meta.url), 'utf8');
  assert.ok(!canvas.includes('workflows[0]'));
  assert.ok(canvas.includes('const id = await saveWorkflow()'));
});
