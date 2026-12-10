// End to end, the 2026-12-07 failure: this PC's Ollama is down and the only other machine has a small window. The run
// fits its prompt to that window (recording what it left out) and is answered, instead of "no machine could answer".
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'chandra-test-data-prompt-fit-'));
mkdirSync(join(root, 'agents')); mkdirSync(join(root, 'data'));
copyFileSync(new URL('../agents/concierge.md', import.meta.url), join(root, 'agents', 'concierge.md'));
process.env.CHANDRA_DATA_DIR = join(root, 'data');

const seen = []; // prompt sizes (chars) the small machine received
const small = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.url.startsWith('/api/tags')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] })); }
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    if (!b.stream) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ message: { role: 'assistant', content: '{}' }, done: true })); }
    seen.push((b.messages || []).reduce((n, m) => n + String(m.content || '').length, 0) + (b.tools ? JSON.stringify(b.tools).length : 0));
    res.setHeader('content-type', 'application/x-ndjson');
    res.write(JSON.stringify({ message: { role: 'assistant', content: 'answered on the small machine' } }) + '\n');
    res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n');
  });
});
await new Promise(r => small.listen(0, '127.0.0.1', r));
// this PC: a port nothing listens on
const dead = http.createServer(); await new Promise(r => dead.listen(0, '127.0.0.1', r)); const deadPort = dead.address().port; await new Promise(r => dead.close(r));
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${deadPort}`;
process.env.MODEL_HOSTS = `kvm2=stub:latest@http://127.0.0.1:${small.address().port}|slots=1|ctx=4096, local`;
process.env.FRAYMUS_DEFAULT_MODEL = 'stub:latest';

const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces();
const fleet = await import('../server/fleet/runtime.js');
const { CHARS_PER_TOKEN } = await import('../server/intelligence/model-pool.js');
fleet.initFleet({ broadcast: () => {} });
// enough shared tools that the unfitted prompt is larger than 4,096 tokens
fleet.addFleetTools(Array.from({ length: 40 }, (_, i) => ({ name: `bulk.tool_${i}`, group: 'output', description: `bulk tool ${i} ${'d'.repeat(500)}`,
  parameters: { type: 'object', properties: { q: { type: 'string', description: 'p'.repeat(200) } } }, risk: 'safe', readOnly: true, execute: async () => ({ ok: true }) })));

test('with this PC down and only a 4,096-token machine left, the run fits its prompt, says what it dropped, and is answered', async () => {
  const r = await fleet.runAgentAndWait('local', 'concierge', 'bulk tool question: which bulk tool fits best?', null, 60_000);
  const { db } = await import('../server/db.js');
  assert.equal(r.status, 'done', `the run was answered (${db.prepare('SELECT error FROM runs WHERE id = ?').get(r.runId).error}) trims=${JSON.stringify(fleet.promptTrimsForRun(r.runId))}`);
  assert.equal(r.lastReply, 'answered on the small machine');
  assert.ok(seen.length >= 1);
  assert.ok(seen.at(-1) / CHARS_PER_TOKEN <= 4096 * 0.95, `the small machine got a prompt that fits its window (~${Math.round(seen.at(-1) / CHARS_PER_TOKEN)} tokens)`);
  const trims = fleet.promptTrimsForRun(r.runId);
  assert.ok(trims.length >= 1, 'the trim is recorded on the run');
  assert.equal(trims.at(-1).ctx, 4096);
  assert.ok(trims.at(-1).afterTokens < trims.at(-1).beforeTokens);
  assert.ok(trims.at(-1).dropped.includes('tools.descriptions_shortened'), trims.at(-1).dropped.join(', '));
});

test.after(() => { fleet.stopManifestWatch?.(); small.close(); small.closeAllConnections(); });
