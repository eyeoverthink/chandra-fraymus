// 2026-12-10 app bench (qwen3-coder:30b): with memory.remember on offer the model filed five "milestone done" notes per
// milestone (~12 of 70 minutes), and "csv-import/" was refused as a forbidden path. App builds now advertise only
// workspace.* tools, and one trailing separator names the same folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createAgentService } from '../server/agent/service.js';
import { createPoolProvider } from '../server/agent/pool-provider.js';
import { allowedRelative } from '../server/agent/workspace.js';

const delay = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 15000) { const end = Date.now() + timeout; while (Date.now() < end) { const v = await fn(); if (v) return v; await delay(10); } assert.fail('timed out'); }
const reply = (content = '', toolCalls = []) => ({ done: true, done_reason: 'stop', message: { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, prompt_eval_count: 100, eval_count: 20 });
const call = (name, args) => ({ function: { name, arguments: args } });
const plan = { summary: 'test milestone', entries: [{ path: 'proj/x.js', folder: false, ops: ['write'] }], approvedBy: 'test' };

async function toolNamesSent(t, budgetProfile) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(process.env.CHANDRA_TEST_SCRATCH || os.tmpdir(), 'chandra-applean-')));
  const workspace = path.join(folder, 'workspace'); await fs.mkdir(path.join(workspace, 'proj'), { recursive: true });
  const bodies = [];
  const runOnPool = async (o, attempt) => attempt({ url: 'http://pool.test', model: o.model ?? 'qwen3:14b', think: false, timeoutMs: o.timeoutMs, name: 'home', ctx: 16384 });
  const fetchImpl = async (_url, init) => { const body = JSON.parse(init.body); bodies.push(body);
    return Response.json(bodies.length === 1 ? reply('', [call('workspace.list', { path: 'proj/' })])
      : bodies.length === 2 ? reply('', [call('workspace.write', { path: 'proj/x.js', content: 'export const x = 1;\n', overwrite: true })]) : reply('done')); };
  const pool = createPoolProvider({ runOnPool, promptContext: async () => ({ ctx: 16384, hosts: ['home'] }), fetchImpl });
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool });
  t.after(async () => { await agent.close({ timeoutMs: 2000 }); db.close(); await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }); });
  const run = await agent.startWithPlan({ requestId: `r-${budgetProfile}`, goal: 'write proj/x.js', provider: 'pool', model: 'qwen3:14b', ...(budgetProfile ? { budgetProfile } : {}) }, plan);
  const done = await until(() => { const r = agent.get(run.id); return ['completed', 'failed', 'cancelled', 'awaiting_approval'].includes(r.status) ? r : null; });
  assert.equal(done.status, 'completed', JSON.stringify(done.error ?? null));
  const toolText = bodies.flatMap(b => b.messages).filter(m => m.role === 'tool').map(m => m.content).join('\n');
  return { names: new Set((bodies[0].tools ?? []).map(w => w.function.name)), toolText };
}

test('an app build offers only workspace.* tools, and "proj/" lists the folder', async t => {
  const { names, toolText } = await toolNamesSent(t, 'app');
  assert.ok(names.size > 0 && names.has('workspace.write'));
  assert.deepEqual([...names].filter(n => !n.startsWith('workspace.')), []);
  assert.doesNotMatch(toolText, /forbidden component/);
  assert.match(toolText, /proj\/x\.js|entries/);
});

test('other runs keep their usual tools (memory.remember still offered)', async t => {
  const { names } = await toolNamesSent(t, undefined);
  assert.ok(names.has('memory.remember'));
});

test('one trailing separator names the same folder; empty or traversal parts are still refused', () => {
  assert.deepEqual(allowedRelative('csv-import/'), ['csv-import']);
  assert.deepEqual(allowedRelative('a/b\\'), ['a', 'b']);
  for (const bad of ['a//', 'a/../b/', '../', '/', 'a//b']) assert.throws(() => allowedRelative(bad), /path_denied|forbidden|workspace-relative/, bad);
});
