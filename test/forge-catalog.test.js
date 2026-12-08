import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FORGE_TOOL_GROUPS, forgeToolNames, FORGE_CREATIVE_REQUIRED, buildForgePrompt,
} from '../server/fleet/forge-catalog.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

test('forge catalog lists creative studio/make/looks/world/app tools', () => {
  const names = forgeToolNames();
  assert.ok(names.length > 40, `expected a broad catalog, got ${names.length}`);
  for (const t of FORGE_CREATIVE_REQUIRED) {
    assert.ok(names.includes(t), `missing creative tool in forge catalog: ${t}`);
  }
  const ids = FORGE_TOOL_GROUPS.map(g => g.id);
  for (const need of ['studio-make', 'looks', 'world-game', 'app-map']) {
    assert.ok(ids.includes(need), `missing forge group ${need}`);
  }
});

test('forge prompt is built from the catalog and is not the stale ~20-tool list', () => {
  const prompt = buildForgePrompt();
  assert.match(prompt, /studio\.create/);
  assert.match(prompt, /looks\.short_film/);
  assert.match(prompt, /world\.create/);
  assert.match(prompt, /app\.propose/);
  assert.match(prompt, /make_chain\.run/);
  // old prompt ended at workflow_synthesize with no creative stack
  assert.ok(!/Available tools: memory_save, memory_search, web_search, http_get, list_workflows, run_workflow, delegate_to_agent, heart_feel, dream, consciousness_prove, cognition_process, memory_recall, intelligence_cycle, bus_publish, bus_dm, bus_read, agent_remember, agent_recall, agent_memory_stats, agent_forge, agent_list_forged, workflow_synthesize\n/.test(prompt));
  // forge.js must wire buildForgePrompt (avoid importing forge.js → db in this unit test)
  const forgeSrc = readFileSync(join(here, '../server/fleet/forge.js'), 'utf8');
  assert.match(forgeSrc, /buildForgePrompt/);
  assert.match(forgeSrc, /from '\.\/forge-catalog\.js'/);
});
