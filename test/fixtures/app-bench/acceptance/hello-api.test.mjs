// Hidden acceptance for the hello-api fixture (never shown to the model).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.APP_DIR || path.resolve('hello-api');
const { createApp } = await import(pathToFileURL(path.join(root, 'src', 'app.js')).href);

test('createApp exports a listening HTTP server with GET /health', async () => {
  assert.equal(typeof createApp, 'function');
  const server = createApp();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
