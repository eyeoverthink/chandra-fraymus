// Command Center fixes (2026-12-06): Settings no longer stores values nothing reads; the Ouroboros stats route
// says how the loop is really doing (failures, backoff, kernel gate); the lineage route is a light, paged list.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

let server, base, db, engine;

before(async () => {
  // No CHANDRA_DATA_DIR: under the test runner config.js gives this process its own scratch data folder.
  ({ db } = await import('../server/db.js'));
  engine = await import('../server/intelligence/ouroboros-cycle.js');
  const { installSettingsRoutes } = await import('../server/settings.js');
  db.exec(`CREATE TABLE IF NOT EXISTS bus_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, from_agent TEXT, to_agent TEXT, topic TEXT, payload TEXT, created_at INTEGER)`);

  // 30 cycles: 1 complete root, then failures and completes alternating in blocks; each complete carries 50 genes.
  const insCycle = db.prepare(`INSERT INTO ouroboros_cycles (id, phase, status, parent_cycle_id, generation, insights, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const insProp = db.prepare(`INSERT INTO ouroboros_proposals (id, cycle_id, category, title, status) VALUES (?, ?, 'security', ?, 'accepted')`);
  const insGene = db.prepare(`INSERT INTO ouroboros_genome (id, cycle_id, proposal_id, gene_type, origin_cycle_id, generation_acquired) VALUES (?, ?, ?, ?, ?, 1)`);
  let lastComplete = null; let gen = 0;
  db.transaction(() => {
    for (let i = 0; i < 30; i++) {
      const id = `c${String(i).padStart(2, '0')}`;
      const at = `2026-11-${String(1 + Math.floor(i / 2)).padStart(2, '0')} ${String(i % 2 ? 12 : 6).padStart(2, '0')}:00:00`;
      const failed = i > 0 && i % 3 !== 0 || i >= 27; // 25–29 all fail
      if (failed) {
        insCycle.run(id, 'absorb', 'failed', null, gen + 1, JSON.stringify({ error: `model timed out (${i})` }), at);
      } else {
        gen++;
        insCycle.run(id, 'complete', 'complete', lastComplete, gen, JSON.stringify({ categories: ['security'], gateTier: 'INTEGRATED', proposalsGenerated: 5, bulky: 'x'.repeat(5000) }), at);
        for (let g = 0; g < 50; g++) {
          insProp.run(`${id}p${g}`, id, `A long proposal title number ${g} for cycle ${id}`);
          insGene.run(`${id}g${g}`, id, `${id}p${g}`, g < 10 ? 'mutation' : 'inherited', id);
        }
        lastComplete = id;
      }
    }
  })();

  const app = express();
  app.use(express.json());
  installSettingsRoutes(app, db);
  engine.installOuroborosCycleRoutes(app);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise(r => server.close(r)));

const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json(), bytes: Number(r.headers.get('content-length') || 0) }; };

test('settings: reports the server, stores nothing, and says where the real controls are', async () => {
  const s = await get('/api/settings');
  assert.equal(s.status, 200);
  assert.ok(s.body.server.pid);
  assert.equal(s.body.ollamaModel, undefined, 'the dead model setting is gone');
  assert.equal(s.body.autoReflect, undefined);
  assert.equal(s.body.controls.protocol, '/api/awareness/protocol');
  const put = await fetch(base + '/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ollamaModel: 'x' }) });
  assert.equal(put.status, 410);
  assert.match((await put.json()).error, /protocol/);
});

test('ouroboros stats: failures, last success/failure (ISO, UTC), backoff and the kernel gate', async () => {
  const { status, body } = await get('/api/intelligence/ouroboros-cycle/stats');
  assert.equal(status, 200);
  assert.equal(body.cycles.total, 30);
  assert.equal(body.cycles.failed + body.cycles.completed, 30);
  assert.ok(body.cycles.failed > body.cycles.completed);
  assert.equal(body.lastFailureAt, '2026-11-15T12:00:00.000Z');
  assert.match(body.lastError, /model timed out \(29\)/);
  assert.ok(body.lastSuccessAt.endsWith('Z'));
  assert.equal(body.backoff.failures, 5, 'cycles 25–29 failed in a row');
  assert.ok(body.backoff.nextAt);
  assert.ok(body.gate || body.gateError, 'the kernel gate (or why it could not be read) is reported');
});

test('lineage: light list without genomes, gene counts and drift kept, paged and clamped', async () => {
  const all = await get('/api/intelligence/ouroboros-cycle/lineage');
  assert.equal(all.status, 200);
  assert.equal(all.body.cycles.length, 30);
  assert.equal(all.body.counts.total, 30);
  const c = all.body.cycles.find(x => x.status === 'complete' && x.parent_cycle_id);
  assert.equal(c.genome, undefined, 'no genome per cycle');
  assert.equal(c.genomeSize, 50);
  assert.equal(c.mutations, 10);
  assert.equal(c.inherited, 40);
  assert.equal(c.genomeDrift, 0);
  assert.deepEqual(c.insights.categories, ['security']);
  assert.equal(c.insights.bulky, undefined, 'only the fields the panel draws');
  assert.ok(all.body.cycles[0].created_at < all.body.cycles.at(-1).created_at, 'oldest first');

  const page = await get('/api/intelligence/ouroboros-cycle/lineage?limit=5&offset=0');
  assert.equal(page.body.cycles.length, 5);
  assert.equal(page.body.page.hasMore, true);
  assert.equal(page.body.cycles.at(-1).id, 'c29', 'a page holds the newest cycles');
  const page2 = await get('/api/intelligence/ouroboros-cycle/lineage?limit=5&offset=5');
  assert.equal(page2.body.cycles.at(-1).id, 'c24');

  const clamped = await get('/api/intelligence/ouroboros-cycle/lineage?limit=999999&offset=-4');
  assert.equal(clamped.body.page.limit, engine.LINEAGE_MAX_LIMIT);
  assert.equal(clamped.body.page.offset, 0);

  const done = await get('/api/intelligence/ouroboros-cycle/lineage?status=complete');
  assert.ok(done.body.cycles.every(x => x.status === 'complete'));
  assert.equal(done.body.page.matching, done.body.counts.complete);

  const full = await get('/api/intelligence/ouroboros-cycle/lineage?full=1&id=c00');
  assert.equal(full.body.cycle.genome.length, 50);
  assert.equal((await get('/api/intelligence/ouroboros-cycle/lineage?full=1')).status, 400);
  assert.equal((await get('/api/intelligence/ouroboros-cycle/lineage?full=1&id=nope')).status, 404);

  // The light list is far smaller than one cycle with its genome would be ×30.
  assert.ok(Buffer.byteLength(JSON.stringify(all.body)) < 30 * Buffer.byteLength(JSON.stringify(full.body)) / 3);
});
