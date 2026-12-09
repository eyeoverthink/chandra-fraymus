// R10: a handler that forgets `return` after answering (seen in the R10 P4 bench: url-shortener sent a 302, then fell
// through to the final 404) must not crash with ERR_HTTP_HEADERS_SENT. The starter's sendJson ignores a second reply.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { writeStarterProject } from '../server/agent/app-starter.js';

async function doubleReply(sendJson) {
  const errors = [];
  const server = http.createServer((req, res) => {
    try {
      res.writeHead(302, { Location: '/x' });
      res.end('Redirecting...');
      sendJson(res, 404, { error: 'not found' });   // the forgotten `return`
    } catch (error) { errors.push(error); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const reply = await fetch(`http://127.0.0.1:${port}/abc`, { redirect: 'manual' });
    return { status: reply.status, location: reply.headers.get('location'), errors };
  } finally { server.close(); }
}

for (const [label, request, rel] of [
  ['node-http starter', { spec: 'An HTTP API with GET /items.', project: 'p' }, 'src/app.js'],
  ['full-stack starter', { spec: 'A team board.', project: 'p', template: 'fullstack' }, 'src/http.js'],
]) {
  test(`${label}: a second sendJson after a reply is ignored, not ERR_HTTP_HEADERS_SENT`, async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chandra-starter-hs-')));
    try {
      await writeStarterProject(dir, request);
      const mod = await import(pathToFileURL(path.join(dir, ...rel.split('/'))).href);
      const out = await doubleReply(mod.sendJson);
      assert.equal(out.status, 302);
      assert.equal(out.location, '/x');
      assert.deepEqual(out.errors.map(e => e.code), []);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
}
