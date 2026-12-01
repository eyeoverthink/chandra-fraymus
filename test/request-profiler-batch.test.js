import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { requestProfiler, flushProfiles } from '../server/profiling/request-profiler.js';

// One INSERT per HTTP response at synchronous=FULL froze the server's event loop ~5 s a minute (2026-12-01).
// Rows are now queued and written in one transaction: none written per response, all written by a flush.
test('request profiles are batched, not written one per response', () => {
  const count = () => db.prepare(`SELECT COUNT(*) c FROM request_profiles WHERE path = '/batch-probe'`).get().c;
  const before = count();
  const mw = requestProfiler();
  for (let i = 0; i < 25; i++) {
    const res = { statusCode: 200, end() { return 'ended'; } };
    mw({ method: 'GET', path: '/batch-probe' }, res, () => {});
    assert.equal(res.end(), 'ended', 'the real end() still runs');
  }
  assert.equal(count(), before, 'nothing written while the responses were sent');
  assert.equal(flushProfiles() >= 25, true);
  assert.equal(count(), before + 25, 'all rows written by one flush');
  assert.equal(flushProfiles(), 0, 'an empty queue writes nothing');
});

test('the gateway request log is batched the same way', async () => {
  const { gatewayMiddleware, flushGatewayRows } = await import('../server/deploy-api/gateway.js');
  const count = () => db.prepare(`SELECT COUNT(*) c FROM gateway_requests WHERE path = '/gateway-probe'`).get().c;
  const before = count(), mw = gatewayMiddleware();
  for (let i = 0; i < 10; i++) {
    const res = { statusCode: 200, setHeader() {}, end() { return 'ended'; } };
    mw({ method: 'GET', path: '/gateway-probe', headers: {}, socket: {} }, res, () => {});
    assert.equal(res.end(), 'ended');
  }
  assert.equal(count(), before, 'nothing written while the responses were sent');
  assert.equal(flushGatewayRows(), 10);
  assert.equal(count(), before + 10);
});
