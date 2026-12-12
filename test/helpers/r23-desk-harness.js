// Round 23 test harness: the support desk and the fleet routes on one in-process Express app (the real /api auth), a fresh
// CHANDRA_DATA_DIR, the mock store and a stand-in model. Imported by test/agents-r23-*.test.js (not a test file itself).
import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function startHarness(name, { orders = [], chat: chatIn = null } = {}) {
  const base = process.env.CHANDRA_DATA_DIR || join(process.cwd(), 'data-test-r23');
  process.env.CHANDRA_DATA_DIR = join(base, `r23-${name}-${process.pid}`);
  mkdirSync(join(process.env.CHANDRA_DATA_DIR, 'agents'), { recursive: true });
  // a plain store agent for the fleet route (not private, not clinical): only the inbound pipeline guards its customer's lines
  writeFileSync(join(process.env.CHANDRA_DATA_DIR, 'agents', 'r23-store.md'), '---\nid: r23-store\nname: R23 Store\nrole: Customer support agent\ntools: support.order_lookup\nprivacy: none\n---\nYou are a store support agent.\n');
  process.env.CHANDRA_NO_LOOPS = '1';
  process.env.CHANDRA_SITE_MODEL = 'off';
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9'; process.env.MODEL_HOSTS = '';
  process.env.CHANDRA_CLINICAL_JUDGE_MS = '600';
  delete process.env.CHANDRA_CLINIC_COUNTRY;
  const { migrateWorkspaces } = await import('../../server/db-migrate.js');
  migrateWorkspaces();
  const { db } = await import('../../server/db.js');
  const fleet = await import('../../server/fleet/runtime.js');
  const clinical = await import('../../server/fleet/policy/clinical.js');
  clinical.setClinicalJudge(async () => null);   // the judge is "down": the rules and the fail-safe decide (deterministic)
  const express = (await import('express')).default;
  const { installSupportRoutes, createSupportFleetTools } = await import('../../server/support/routes.js');
  const { installFleetRoutes } = await import('../../server/fleet/routes.js');
  const { createMockBackend } = await import('../../server/support/actions.js');
  const { createStandInModel } = await import('../../server/support/eval/stand-in-model.js');
  fleet.initFleet({ broadcast: () => {} });
  const store = createMockBackend({ orders });
  const stand = createStandInModel();
  const chat = chatIn || (async (messages, opts = {}) => {
    const sys = String(messages[0]?.content || '');
    if (opts.label === 'support:language' || /\[task:language\]/.test(sys)) return stand([{ role: 'system', content: '[task:detect-language]' }, messages.at(-1)]);
    return stand(messages, opts);
  });
  const deps = { db, chat, backend: store, embedder: null };
  fleet.addFleetTools(await createSupportFleetTools(deps));
  const { createToken, requireScopedApiAuth } = await import('../../server/mcp/auth.js');
  const { uiCookieValue, UI_COOKIE, UI_HEADER, uiHeaderToken } = await import('../../server/local-operator.js');
  const { LOCAL_ORIGINS } = await import('../../server/config.js');
  const readToken = createToken('local', `r23-${name}`, ['read']).token;
  const runToken = createToken('local', `r23-${name}`, ['run']).token;
  const adminToken = createToken('local', `r23-${name}`, ['admin']).token;
  const app = express(); app.use('/api', requireScopedApiAuth()); app.use(express.json({ limit: '2mb' }));
  installSupportRoutes(app, deps); installFleetRoutes(app);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  // round 25: a test that talks to another server for more than 5 s (phone relay, MCP) left fetch reusing a socket this server had
  // just closed (Node's 5 s keep-alive), so the next request failed with ECONNRESET under load; keep idle sockets for a minute
  server.keepAliveTimeout = 60_000; server.headersTimeout = 61_000;
  const url = p => `http://127.0.0.1:${server.address().port}${p}`;
  const req = async (method, p, body, headers = {}) => {
    const r = await fetch(url(p), { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    let b = null; try { b = await r.json(); } catch (_) { b = null; }
    return { status: r.status, body: b };
  };
  const RUN = { authorization: `Bearer ${runToken}` }, READ = { authorization: `Bearer ${readToken}` }, ADMIN = { authorization: `Bearer ${adminToken}` };
  const desk = (customer, text, extra = {}) => req('POST', '/api/support/desk/messages', { customer: typeof customer === 'object' ? customer : { id: customer }, text, ...extra }, RUN);
  const pageHeaders = () => { const origin = url(''); LOCAL_ORIGINS.add(origin); return { 'sec-fetch-site': 'same-origin', origin, cookie: `${UI_COOKIE}=${uiCookieValue()}`, [UI_HEADER]: uiHeaderToken() }; };
  /** Every byte of the SQLite database (main file and write-ahead log), after a checkpoint. */
  const dbBytes = () => {
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {} }
    const file = db.name;
    return [file, `${file}-wal`, `${file}-shm`].filter(f => existsSync(f)).map(f => readFileSync(f).toString('latin1')).join('\n');
  };
  const close = () => new Promise(r => server.close(r));
  return { db, fleet, clinical, store, chat, deps, app, server, url, req, desk, RUN, READ, ADMIN, pageHeaders, dbBytes, close };
}
