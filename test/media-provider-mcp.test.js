import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import sharp from 'sharp';

const dir = mkdtempSync(join(tmpdir(), 'chandra-media-mcp-'));
process.env.CHANDRA_DATA_DIR = dir;
process.env.TEST_MCP_KEY = 'sk-mcp-9';

const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#0f0' } }).png().toBuffer();
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(32)]);

// a fake HTTP MCP server with one image tool
const calls = [];
const app = express();
app.use(express.json({ limit: '5mb' }));
app.post('/mcp', (req, res) => {
  const { id, method, params } = req.body;
  if (method === 'initialize') return res.json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } });
  if (method === 'tools/list') return res.json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'paint', description: 'paints', inputSchema: { type: 'object' } }] } });
  if (method === 'tools/call') { calls.push(params); return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'here' }, { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }] } }); }
  res.json({ jsonrpc: '2.0', id, result: {} });
});
const server = app.listen(0, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;

const { db } = await import('../server/db.js');
const { initMcp, callServerTool, shutdownMcpClients } = await import('../server/mcp/client.js');
const { createMcpAdapter } = await import('../server/media/providers/adapters/mcp.js');
const { registerSecretSource } = await import('../server/media/providers/secrets.js');
registerSecretSource(() => ['TEST_MCP_KEY']);

after(() => { try { shutdownMcpClients(); } catch {} try { server.close(); } catch {} try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const outDir = join(dir, 'out');
const ctx = () => ({ jobId: 'mj_m', outDir, onProgress: () => {}, signal: new AbortController().signal });

test('callServerTool returns the raw MCP result with image data intact', async () => {
  const cfg = join(dir, 'mcp.json');
  writeFileSync(cfg, JSON.stringify([{ name: 'fakeimg', url: `${base}/mcp` }]));
  await initMcp(cfg);
  const r = await callServerTool('fakeimg', 'paint', { prompt: 'x' });
  assert.equal(r.content[1].type, 'image');
  assert.equal(r.content[1].data, png.toString('base64'));
  assert.deepEqual(calls.at(-1), { name: 'paint', arguments: { prompt: 'x' } });
  await assert.rejects(callServerTool('fakeimg', 'nope', {}), e => e.code === 'mcp_unknown_tool');
});

function adapterWith(result, { connected = true } = {}) {
  const seen = [];
  const a = createMcpAdapter({
    callServerTool: async (server, tool, args) => { seen.push({ server, tool, args }); return typeof result === 'function' ? result() : result; },
    mcpServers: () => [{ name: 'srv', status: connected ? 'connected' : 'error' }],
    toolsOf: () => ['make_video', 'paint'],
  });
  return { a, seen };
}

test('capabilities come from the tools map; status needs the server connected and the tool listed', async () => {
  const { a } = adapterWith({ content: [] });
  const inst = { id: 'm', type: 'mcp', server: 'srv', tools: { t2v: 'make_video', inpaint: 'paint' } };
  assert.deepEqual(a.capabilities(inst), ['t2v', 'inpaint']);
  assert.deepEqual(await a.status(inst), { ready: true, why: '' });
  assert.equal((await a.status({ ...inst, tools: { t2v: 'missing_tool' } })).ready, false);
  assert.equal((await adapterWith({}, { connected: false }).a.status(inst)).ready, false);
});

test('saves image content items as files and sends files as base64', async () => {
  const { a, seen } = adapterWith({ content: [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }] });
  const image = join(dir, 'i.png'), mask = join(dir, 'm.png');
  writeFileSync(image, png); writeFileSync(mask, png);
  const r = await a.run({ id: 'm', type: 'mcp', server: 'srv', tools: { inpaint: 'paint' } }, 'inpaint', { image, mask, prompt: 'hat' }, ctx());
  assert.equal(seen[0].tool, 'paint');
  assert.equal(seen[0].args.image, png.toString('base64'));
  assert.equal(seen[0].args.prompt, 'hat');
  assert.equal(r.files[0].mime, 'image/png');
  assert.deepEqual(readFileSync(r.files[0].path), png);
});

test('argMap renames fields and fileArg path sends a /media path', async () => {
  const { a, seen } = adapterWith({ content: [{ type: 'resource', resource: { uri: 'x', mimeType: 'video/mp4', blob: mp4.toString('base64') } }] });
  const image = join(dir, 'start.png'); writeFileSync(image, png);
  const r = await a.run({ id: 'm', type: 'mcp', server: 'srv', tools: { i2v: 'make_video' }, fileArg: 'path', argMap: { prompt: 'text' } }, 'i2v', { image, prompt: 'go', seconds: 3 }, ctx());
  assert.equal(seen[0].args.text, 'go');
  assert.equal(seen[0].args.prompt, undefined);
  assert.equal(seen[0].args.image, '/media/start.png');
  assert.equal(seen[0].args.seconds, 3);
  assert.equal(r.files[0].mime, 'video/mp4');
});

test('downloads a resource link', async () => {
  const fileServer = express().get('/v.mp4', (_q, res) => res.type('video/mp4').send(mp4)).listen(0, '127.0.0.1');
  await new Promise(r => fileServer.once('listening', r));
  try {
    const { a } = adapterWith({ content: [{ type: 'resource_link', uri: `http://127.0.0.1:${fileServer.address().port}/v.mp4`, mimeType: 'video/mp4' }] });
    const r = await a.run({ id: 'm', type: 'mcp', server: 'srv', tools: { t2v: 'make_video' } }, 't2v', { prompt: 'x', seconds: 2 }, ctx());
    assert.equal(r.files[0].mime, 'video/mp4');
  } finally { fileServer.close(); }
});

test('isError becomes a redacted error', async () => {
  const { a } = adapterWith({ isError: true, content: [{ type: 'text', text: 'quota for sk-mcp-9 exceeded' }] });
  await assert.rejects(a.run({ id: 'm', type: 'mcp', server: 'srv', tools: { t2v: 'make_video' } }, 't2v', { prompt: 'x' }, ctx()),
    e => /quota/.test(e.message) && !e.message.includes('sk-mcp-9'));
});

test('a result with no media is an error', async () => {
  const { a } = adapterWith({ content: [{ type: 'text', text: 'done' }] });
  await assert.rejects(a.run({ id: 'm', type: 'mcp', server: 'srv', tools: { t2v: 'make_video' } }, 't2v', { prompt: 'x' }, ctx()), /no media/);
});
