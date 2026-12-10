// 2026-12-10 app bench (qwen3-coder:30b, csv-import 5/7 hidden): the model called code.run to run its own tests, the run
// paused for a person, the bench said no, and the whole milestone was cancelled. In an app build such a call now comes back
// to the model as unavailable and the run goes on; outside app builds nothing changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createAgentService } from '../server/agent/service.js';
import { createPoolProvider } from '../server/agent/pool-provider.js';

const delay = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 15000) { const end = Date.now() + timeout; while (Date.now() < end) { const v = await fn(); if (v) return v; await delay(10); } assert.fail('timed out'); }
const reply = (content = '', toolCalls = []) => ({ done: true, done_reason: 'stop', message: { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, prompt_eval_count: 100, eval_count: 20 });
const call = (name, args) => ({ function: { name, arguments: args } });

async function setup(t, script) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(process.env.CHANDRA_TEST_SCRATCH || os.tmpdir(), 'chandra-appstall-')));
  const workspace = path.join(folder, 'workspace'); await fs.mkdir(path.join(workspace, 'proj'), { recursive: true });
  const bodies = [];
  const runOnPool = async (o, attempt) => attempt({ url: 'http://pool.test', model: o.model ?? 'qwen3:14b', think: false, timeoutMs: o.timeoutMs, name: 'home', ctx: 16384 });
  const fetchImpl = async (_url, init) => { const body = JSON.parse(init.body); bodies.push(body); return Response.json(script(bodies.length, body)); };
  const pool = createPoolProvider({ runOnPool, promptContext: async () => ({ ctx: 16384, hosts: ['home'] }), fetchImpl });
  const db = new DatabaseSync(path.join(folder, 'agent.db'));
  const agent = createAgentService({ db, workspace, fetchImpl: async () => { throw new TypeError('fetch failed'); }, pool });
  t.after(async () => { await agent.close({ timeoutMs: 2000 }); db.close(); await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }); });
  return { agent, workspace, bodies };
}
const script = n => n === 1 ? reply('', [call('code.run', { language: 'javascript', code: 'console.log(1)' })])
  : n === 2 ? reply('', [call('workspace.write', { path: 'proj/x.js', content: 'export const x = 1;\n', overwrite: true })])
  : reply('done');
const plan = { summary: 'test milestone', entries: [{ path: 'proj/x.js', folder: false, ops: ['write'] }], approvedBy: 'test' };

test('in an app build, code.run outside the plan comes back as unavailable and the milestone still writes its file', async t => {
  const { agent, workspace, bodies } = await setup(t, script);
  const run = await agent.startWithPlan({ requestId: 'r1', goal: 'write proj/x.js', provider: 'pool', model: 'qwen3:14b', budgetProfile: 'app' }, plan);
  const done = await until(() => { const r = agent.get(run.id); return ['completed', 'failed', 'cancelled', 'awaiting_approval'].includes(r.status) ? r : null; });
  assert.equal(done.status, 'completed', JSON.stringify(done.error ?? null));
  const toolText = bodies.flatMap(b => b.messages).filter(m => m.role === 'tool').map(m => m.content).join('\n');
  assert.match(toolText, /app_tool_unavailable/);
  assert.match(toolText, /runs the project's tests/);
  assert.equal(await fs.readFile(path.join(workspace, 'proj/x.js'), 'utf8'), 'export const x = 1;\n');
});

test('in an app build, workspace.plan and a write outside the plan come back as unavailable; the milestone still completes', async t => {
  const s = n => n === 1 ? reply('', [call('workspace.plan', { summary: 'new plan', entries: [{ path: 'proj/', ops: ['write'] }] })])
    : n === 2 ? reply('', [call('workspace.write', { path: 'other/y.js', content: 'x\n', overwrite: true })])
    : n === 3 ? reply('', [call('workspace.write', { path: 'proj/x.js', content: 'export const x = 1;\n', overwrite: true })])
    : reply('done');
  const { agent, workspace, bodies } = await setup(t, s);
  const run = await agent.startWithPlan({ requestId: 'r3', goal: 'write proj/x.js', provider: 'pool', model: 'qwen3:14b', budgetProfile: 'app' }, plan);
  const done = await until(() => { const r = agent.get(run.id); return ['completed', 'failed', 'cancelled', 'awaiting_approval'].includes(r.status) ? r : null; });
  assert.equal(done.status, 'completed', JSON.stringify(done.error ?? null));
  const toolText = bodies.flatMap(b => b.messages).filter(m => m.role === 'tool').map(m => m.content).join('\n');
  assert.match(toolText, /plan is already approved/);
  assert.match(toolText, /other\/y\.js is outside this build's approved paths/);
  await assert.rejects(fs.access(path.join(workspace, 'other/y.js')));
  assert.equal(await fs.readFile(path.join(workspace, 'proj/x.js'), 'utf8'), 'export const x = 1;\n');
});

test('outside app builds the same call still waits for a person (approval rules unchanged)', async t => {
  const { agent } = await setup(t, script);
  const run = await agent.startWithPlan({ requestId: 'r2', goal: 'write proj/x.js', provider: 'pool', model: 'qwen3:14b' }, plan);
  const r = await until(() => { const x = agent.get(run.id); return ['completed', 'failed', 'cancelled', 'awaiting_approval'].includes(x.status) ? x : null; });
  assert.equal(r.status, 'awaiting_approval');
  agent.cancel(run.id);
});
