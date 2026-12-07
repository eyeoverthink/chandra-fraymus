import test from 'node:test';
import assert from 'node:assert/strict';
import { StdioMcpConnection, buildStdioChildEnv, STDIO_BASE_ENV } from '../server/mcp/client.js';

// A one-shot "MCP server": answers the first JSON-RPC request with the names of its environment variables.
const CHILD = `
let buf = '';
process.stdin.on('data', d => {
  buf += d;
  const nl = buf.indexOf('\\n');
  if (nl < 0) return;
  const req = JSON.parse(buf.slice(0, nl));
  const env = process.env;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { keys: Object.keys(env),
    named: env.CHILD_NAMED_VAR ?? null, forwarded: env.CHILD_FORWARDED ?? null } }) + '\\n');
  process.exit(0);
});`;

test('stdio MCP child (real start() path) does not inherit parent secrets but sees its def.env', async () => {
  process.env.CHANDRA_TEST_DUMMY_SECRET = 'sk-dummy-should-not-leak';
  process.env.CHANDRA_TEST_FORWARD_ME = 'forwarded-value';
  const conn = new StdioMcpConnection({ name: 'env-probe', command: process.execPath, args: ['-e', CHILD],
    env: { CHILD_NAMED_VAR: 'hello', CHILD_FORWARDED: '${ENV:CHANDRA_TEST_FORWARD_ME}' } });
  try {
    conn.start();
    const result = await conn.request('env/probe', {}, 10_000);
    const upper = result.keys.map(k => k.toUpperCase());
    assert.ok(!upper.includes('CHANDRA_TEST_DUMMY_SECRET'), 'parent secret leaked to the child');
    assert.ok(!upper.some(k => /_API_KEY$|ADMIN_TOKEN|CHANDRA_API_TOKEN/.test(k)), `secret-like key leaked: ${upper}`);
    assert.equal(result.named, 'hello');
    assert.equal(result.forwarded, 'forwarded-value');
    assert.ok(upper.includes('PATH'), 'child still gets PATH');
  } finally {
    delete process.env.CHANDRA_TEST_DUMMY_SECRET;
    delete process.env.CHANDRA_TEST_FORWARD_ME;
    try { conn.child?.kill(); } catch { /* exited */ }
  }
});

test('buildStdioChildEnv keeps only the base allowlist plus named variables', () => {
  const parent = { PATH: '/bin', HOME: '/h', OPENAI_API_KEY: 'x', MCP_ADMIN_TOKEN: 'y', NODE_OPTIONS: '' };
  const env = buildStdioChildEnv({ FRAYMUS_WORKSPACE_DIR: '/ws' }, parent);
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', FRAYMUS_WORKSPACE_DIR: '/ws' });
  assert.ok(Object.keys(env).every(k => STDIO_BASE_ENV.includes(k) || k === 'FRAYMUS_WORKSPACE_DIR'));
});
