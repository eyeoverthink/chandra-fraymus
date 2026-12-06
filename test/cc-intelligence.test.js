import test from 'node:test';
import assert from 'node:assert/strict';
import { installFraymusRoutes } from '../server/fraymus-routes.js';

function fakeApp() {
  const routes = { get: {}, post: {} };
  const reg = m => (path, ...h) => { routes[m][path] = h[h.length - 1]; };
  return { routes, get: reg('get'), post: reg('post'), put: reg('put'), delete: reg('delete'), use() {} };
}
const call = (handler, body = {}) => new Promise((resolve, reject) => {
  const res = { json: resolve, status() { return res; } };
  Promise.resolve(handler({ body, query: {}, params: {} }, res, reject)).catch(reject);
});

test('memory stats and the live aggregate really include the Memory Bridge count', async () => {
  const bridge = { stats: async () => ({ connected: true, totalMemories: 42 }), recentCognitionTypes: () => ({ types: {}, total: 0, latest: null }) };
  const app = fakeApp();
  installFraymusRoutes(app, { autonomy: { status: () => ({ running: false, generation: 1, fitness: 0, phaseSync: { R: 0.9, locked: true } }) }, broadcast() {}, memoryBridge: bridge });
  const stats = await call(app.routes.get['/api/fraymus/memory/stats']);
  assert.equal(stats.totalMemories, 42);
  const health = await call(app.routes.get['/api/fraymus/health']);
  assert.equal(health.memoryBridge.totalMemories, 42);
  assert.equal(health.phaseSync.R, 0.9);
});
