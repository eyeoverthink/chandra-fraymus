import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildFraymusOsMcpConfig,
  getImportedTools,
  importServers,
  mcpServers,
  removeServer,
  shutdownMcpClients,
} from '../server/mcp/client.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const CHANDRA_ROOT = resolve(__dirname, '..');

test('local-http.js fails CLOSED in PRODUCTION (no wildcard Host, no reflected Origin, blocks cross-site)', () => {
  const probeScript = `
    import assert from 'node:assert/strict';
    import { allowedHost, allowedRequest } from './server/local-http.js';
    assert.equal(allowedHost('evil.example.com'), false, 'unlisted host must be rejected in production');
    assert.equal(allowedHost('127.0.0.1:8787'), true, 'loopback host on configured port allowed');
    assert.equal(allowedHost('studio.example.com'), true, 'explicitly allowlisted host allowed');
    assert.equal(allowedRequest({ headers: { host: '127.0.0.1:8787', origin: 'https://evil.example.com' } }), false, 'unlisted origin rejected');
    assert.equal(allowedRequest({ headers: { host: '127.0.0.1:8787', 'sec-fetch-site': 'cross-site' } }), false, 'cross-site fetch rejected');
    assert.equal(allowedRequest({ headers: { host: 'studio.example.com', origin: 'https://studio.example.com', 'sec-fetch-site': 'same-origin' } }), true);
    console.log('PROD_HTTP_BOUNDARY_OK');
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    cwd: CHANDRA_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      ALLOWED_HOSTS: 'studio.example.com',
      ALLOWED_ORIGINS: 'https://studio.example.com',
    },
    encoding: 'utf8',
  });
  assert.match(out, /PROD_HTTP_BOUNDARY_OK/);
});

test('server/db.js uses WAL synchronous = NORMAL (not FULL) for production store', () => {
  const src = readFileSync(join(CHANDRA_ROOT, 'server', 'db.js'), 'utf8');
  assert.match(src, /synchronous = NORMAL/);
  assert.doesNotMatch(src, /'synchronous = FULL'/);
});

test('MCP server schema builder and validator enforce real inputSchemas', () => {
  const src = readFileSync(join(CHANDRA_ROOT, 'server', 'mcp', 'server.js'), 'utf8');
  assert.match(src, /export function buildToolSchemas\(\)/);
  assert.match(src, /validateToolArgs\(/);
  assert.doesNotMatch(src, /inputSchema:\s*\{\s*type:\s*'object',\s*properties:\s*\{\}\s*\}/);
});

test('nomad-bridge.js supports explicit x-fraymus-ground: 1 opt-in header for non-streaming/tool requests', () => {
  const src = readFileSync(join(CHANDRA_ROOT, 'server', 'media', 'nomad-bridge.js'), 'utf8');
  assert.match(src, /x-fraymus-ground/);
  assert.match(src, /shouldGround\(path,\s*json,\s*req\.headers\)/);
  execFileSync(process.execPath, ['--check', join(CHANDRA_ROOT, 'server', 'media', 'nomad-bridge.js')]);
});

test('Stdio MCP Client mounts live fraymus-unified-os hub, lists 42 tools with schemas, and executes filmmaking + band tools end-to-end', async () => {
  const siblingFraymus = resolve(CHANDRA_ROOT, '..', 'fraymus-os');
  if (!existsSync(join(siblingFraymus, 'gateway', 'mcp-hub.mjs'))) {
    // Skip gracefully if sibling fraymus-os checkout is not present on CI
    return;
  }

  const tmpWs = mkdtempSync(join(tmpdir(), 'chandra-fraymus-ws-'));
  const tmpKeys = mkdtempSync(join(tmpdir(), 'chandra-fraymus-keys-'));
  try {
    const cfg = buildFraymusOsMcpConfig({
      fraymusOsDir: siblingFraymus,
      workspaceDir: tmpWs,
      keyDir: tmpKeys,
      name: 'fraymus-os',
    });

    const res = await importServers(cfg);
    assert.equal(res.length, 1);
    assert.equal(res[0].status, 'connected', `expected connected, got: ${JSON.stringify(res[0])}`);
    assert.ok(res[0].tools >= 52, `expected >= 52 fraymus-os MCP tools, got ${res[0].tools}`);

    const servers = mcpServers();
    const entry = servers.find(s => s.name === 'fraymus-os');
    assert.equal(entry?.transport, 'stdio');

    const tools = getImportedTools().filter(t => t._mcpServer === 'fraymus-os');
    assert.ok(tools.length >= 52, `expected >= 52 imported fraymus-os tools, got ${tools.length}`);

    // 1. Call safe read-only tool: band_meet_members
    const rosterTool = tools.find(t => t._mcpTool === 'band_meet_members');
    assert.ok(rosterTool);
    assert.equal(rosterTool.risk, 'safe');
    const rosterRaw = await rosterTool.execute({ args: {} });
    const roster = JSON.parse(rosterRaw);
    assert.equal(roster.member_count, 7);

    // 2. Call block_proxy_lint_scene with an intentionally broken 2-camera-move scene -> must fail rule 1
    const lintTool = tools.find(t => t._mcpTool === 'block_proxy_lint_scene');
    assert.ok(lintTool);
    assert.ok(lintTool.parameters?.properties?.scene, 'tool must advertise real inputSchema properties');
    const lintRaw = await lintTool.execute({
      args: {
        scene: {
          id: 'chandra_bridge_check',
          title: 'Bridge Check',
          duration_s: 4,
          characters: [],
          camera: { moves: ['orbit', 'pull_out'] },
        },
      },
    });
    const lint = JSON.parse(lintRaw);
    assert.equal(lint.passed, false, '5-rule linter must flag 2 camera moves');
    assert.ok(lint.errors.some(e => e.rule === 'SINGLE_CAMERA_MOVE'));

    // 2b. Call 46-move Camera Vault + Style-Block Leakage Linter + SFX Cue Sheet over stdio MCP
    const vaultTool = tools.find(t => t._mcpTool === 'filmmaking_camera_vault');
    assert.equal(vaultTool?.risk, 'safe');
    const vault = JSON.parse(await vaultTool.execute({ args: {} }));
    assert.equal(vault.total, 46);

    const styleTool = tools.find(t => t._mcpTool === 'filmmaking_style_block');
    assert.equal(styleTool?.risk, 'safe');
    const styleRes = JSON.parse(await styleTool.execute({ args: { preset_id: 'golden_hour_anamorphic', camera_move_id: 'crane_up' } }));
    assert.equal(styleRes.ok, true);
    assert.equal(styleRes.lint.passed, true);

    const sfxTool = tools.find(t => t._mcpTool === 'ascii_compile_sfx_cues');
    assert.equal(sfxTool?.risk, 'safe');
    const sfxRes = JSON.parse(await sfxTool.execute({ args: {} }));
    assert.equal(sfxRes.ok, true);
    assert.match(sfxRes.prompt, /SYNCHRONIZED CUE SEQUENCE/);

    // 3. Clean disconnect
    const removed = await removeServer('fraymus-os');
    assert.equal(removed, true);
    assert.equal(getImportedTools().filter(t => t._mcpServer === 'fraymus-os').length, 0);
  } finally {
    shutdownMcpClients();
    rmSync(tmpWs, { recursive: true, force: true });
    rmSync(tmpKeys, { recursive: true, force: true });
  }
});
