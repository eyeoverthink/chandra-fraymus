import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const CREATIVE = [
  'studio_create', 'studio_status', 'make_chain',
  'looks_generate', 'looks_convert', 'looks_status',
  'world_create', 'world_status', 'app_propose',
];

test('synthesizer NODE_CATALOG includes studio/make/looks/world/app nodes', () => {
  const src = readFileSync(join(here, '../server/workflow/synthesizer.js'), 'utf8');
  for (const t of CREATIVE) {
    assert.match(src, new RegExp(`type: '${t}'`), `NODE_CATALOG missing ${t}`);
  }
  for (const t of ['creative_brief', 'script_writer', 'music_generate']) {
    assert.match(src, new RegExp(`type: '${t}'`), `NODE_CATALOG missing pipeline node ${t}`);
  }
});

test('creative job starters are operator-only; status nodes may trial unattended', () => {
  const trials = readFileSync(join(here, '../server/workflow/trials.js'), 'utf8');
  assert.match(trials, /'studio_status'/);
  assert.match(trials, /'looks_status'/);
  assert.match(trials, /'world_status'/);
  assert.match(trials, /studio_create: 'starts a studio/);
  assert.match(trials, /world_create: 'starts a world/);
  assert.match(trials, /app_propose: 'creates an app-build/);
});

test('engine nodeKind and handlers cover creative core types', () => {
  const eng = readFileSync(join(here, '../server/workflow/engine.js'), 'utf8');
  for (const t of CREATIVE) {
    assert.match(eng, new RegExp(`type === '${t}'`), `nodeKind missing ${t}`);
    assert.match(eng, new RegExp(`k === '${t}'`), `handler missing ${t}`);
  }
  assert.match(eng, /import \{ DATA_DIR, PORT \}/);
  assert.match(eng, /const look = node\.data\?\.look \|\| node\.data\?\.recipe/);
  assert.match(eng, /const file = node\.data\?\.file \|\| node\.data\?\.source/);
  assert.match(eng, /\$\{PORT\}\/api\/studio\/create/);
  const canvas = readFileSync(join(here, '../client/src/panels/WorkflowCanvas.jsx'), 'utf8');
  assert.match(canvas, /studio-core/);
  for (const t of CREATIVE) assert.match(canvas, new RegExp(`type: '${t}'`));
});
