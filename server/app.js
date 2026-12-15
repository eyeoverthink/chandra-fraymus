import express from 'express';
import { createChandraTransformerTool } from './intelligence/chandra-transformer/service.js';
import { createRoutesTools } from './fleet/owned-routes-service.js';
import { createWeatherTools } from './intelligence/weather-sense.js';
import { createTrafficTools } from './media/traffic-tuner-service.js';
import { createReceiptTools } from './fleet/receipts.js';
import { installSiteDeployRoutes, createSiteDeployTools } from './deploy-site/index.js';
import { installSiteCmsRoutes } from './site-cms/index.js';
import { installViralRoutes, startViralEngine, stopViralEngine } from './viral/index.js';
import { createSecurityTools } from './security/routes.js';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { execFile } from 'node:child_process';
import { db, logEvent } from './db.js';
import { syncAll, readNodeLog, TAILSCALE_BIN } from './sync.js';
import { HOST, PORT, OLLAMA_URL } from './config.js';
import { localBoundary, allowedRequest } from './local-http.js';
import { sitesSandbox } from './sites-sandbox.js';
import { requireScopedApiAuth, selectWsProtocol, flushDeniedAudit } from './mcp/auth.js';
import { writeOperatorSecretFile, installSelfFetchCredentials } from './local-operator.js';
import { createUpgradeHandler } from './ws-upgrade.js';
import { installRuntime, apiError } from './runtime.js';
import { installStatic, installUiSession } from './static.js';
import { listenThenInitialize } from './lifecycle.js';
import { modelForAgent, replyWithModel, setBrainMemoryBridge } from './brain.js';
import { ingestFleetSnapshot } from './fleet.js';
import { migrateWorkspaces } from './db-migrate.js';
import { join } from 'node:path';
import { initFleet, setFleetTools, addFleetTools, removeFleetTools, startRun, callToolDirect } from './fleet/runtime.js';
import { createHermesTools } from './hermes/free-tools.js';
import { createAttachmentStore, createAttachmentTools } from './fraymus-os/attachments.js';
import { storeMemory as storeAgentMemory } from './fleet/agent-memory.js';
import { createFraynixContinuityTools } from './fraynix/continuity-tools.js';
import { createVideoStudioTools } from './media/video-studio-bridge.js';
import { createNomadLibraryTools } from './media/nomad-library-tools.js';
import { createPhoneFleetTools } from './phone/tools.js';
import { createKolibriTools } from './media/kolibri-lessons.js';
import { createMapTools } from './media/map-tools.js';
import { startNomadBridge, stopNomadBridge } from './media/nomad-bridge.js';
import { startPhoneBridge, stopPhoneBridge } from './phone/bridge.js';
import { startLibrarySync, stopLibrarySync } from './media/chandra-library-sync.js';
import { createLooksTools } from './media/looks/index.js';
import { createMediaProviderTools } from './media/providers/tools.js';
import { createCartoonTools } from './media/cartoon/index.js';
import { createDeliverTools } from './media/deliverables.js';
import { createFigureTools } from './media/figures.js';
import { createEmailTools } from './email/routes.js';
import { createSupportFleetTools } from './support/routes.js';
import { createClinicTools } from './clinic/tools.js';
import { createSmsTools } from './messaging/sms.js';
import { createSocialTools } from './browser/social-routes.js';
import { createCastTools } from './cast/routes.js';
import { createForgeTools } from './forge/routes.js';
import { createWorldObservationTools } from './intelligence/world-pollers.js';
import { createChannelReportTools } from './youtube/channels.js';
import { createSeriesTools } from './media/series.js';
import { createMakeTools } from './media/make.js';
import { createMakeChainTools } from './media/make-chains-service.js';
import { createWorldTools } from './media/world-builder.js';
import { createTakeFilmTools } from './media/take-film.js';
import { createCitationTools } from './media/citation-shot.js';
import { createUpscaleTools } from './media/upscale.js';
import { createSkillMakeTools } from './intelligence/skill-make.js';
import { createGameTools } from './media/game-builder.js';
import { createMusicTools } from './media/music.js';
import { createEpisodeTools } from './media/episode-builder.js';
import { createCardLedgerTools } from './intelligence/card-ledger.js';
import { createFactTools } from './intelligence/facts-service.js';
import { startReaTools, stopReaTools, installReaRoutes } from './rea/rea-tools.js';
import { installYangYinRoutes } from './routes-yang-yin.js';
import { createDreamBridgeTools } from './intelligence/dream-bridge.js';
import { createBandTools } from './bands/tools.js';
import { initMcp, mcpServers, importServers, removeServer, wireMcpToFleet } from './mcp/client.js';
import { initScheduler, startScheduler, stopScheduler, listAutomations, saveAutomation, deleteAutomation, runAutomation, automationRuns } from './automations/scheduler.js';
import { handleExtensionWs } from './browser/extension-bridge.js';
import { getObsBridge } from './streaming/overlay.js';
import { closeBrowser } from './browser/service.js';
import { startDaemon, stopDaemon } from './daemon/engine.js';
import { getCTRNN } from './intelligence/ctrnn-instance.js';
import {
  ensureV3Initialized,
  getV3State,
  generateCanary,
  verifyCanary,
  clearNonceRegistry,
  setSecurityBits,
  resetV3Chain,
  runAttack,
  runAllAttacks,
  exportV3WasmBinary,
  exportV3DbJson,
} from './v3.js';

const app = express();
let ready=false,runtime=null,stopping=false;
const backgroundCalls=new Set();
function background(work) {
  if(stopping)return Promise.resolve();
  const promise=Promise.resolve().then(()=>{if(!stopping)return work();}).catch(error=>console.error(`Owned background work failed: ${error.message}`));
  backgroundCalls.add(promise);promise.then(()=>backgroundCalls.delete(promise));return promise;
}
app.use((_req,res,next)=>ready?next():res.status(503).json({error:'Local runtime is starting or stopping'}));
app.use(localBoundary);
app.use('/sites', sitesSandbox); // agent-published pages run as an opaque origin (server/sites-sandbox.js)
app.use('/site-drafts', sitesSandbox); // ungated Hermes drafts — same opaque-origin sandbox; not invent-fact / receipt cleared
app.use('/api', (req, res, next) => {
  if (req.path === '/health' && req.method === 'GET') return next();
  return requireScopedApiAuth()(req, res, next); // read / run / admin by method and route (server/mcp/auth.js)
});
app.use('/api/agent/assets', express.json({ limit: '6mb' }));
app.use('/api/voice/listen', express.json({ limit: '6mb' }));
app.use('/api/worlds/mender-export', express.json({ limit: '8mb' }));
app.use(/^\/api\/sites\/cms\/[^/]+\/images\/?$/i, express.json({ limit: '6mb' }));   // /i: Express routes are case-insensitive (CodeQL #38)   // Site CMS uploads: ≤ 4 MiB image, base64
app.use(/^\/api\/sites\/cms\/[^/]+\/translations\/[^/]+\/import\/?$/i, express.json({ limit: '6mb' }));   // round 21: a filled translation file (≤ 5 MB)
app.use(express.json({ limit: '1mb' }));

// r6 H-1: this process's own loopback self-calls (command-router, fleet tools, workflow nodes) carry X-Chandra-Internal,
// so they still pass while a sandboxed app test runs and tokenless loopback requests must prove they are not that child.
installSelfFetchCredentials(PORT);
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true, handleProtocols: selectWsProtocol });
// Boundary + token rule on every upgrade (server/ws-upgrade.js; same rule as /api, extension needs its pairing key)
server.on('upgrade', createUpgradeHandler({ wss, isReady: () => ready, routes: {
  '/ws/extension': (ws, req) => handleExtensionWs(ws, req),
  '/ws/obs': ws => getObsBridge().addClient(ws),
  '/ws': (ws, req) => wss.emit('connection', ws, req),
} }));
const broadcast = (type, payload) => {
  const s = JSON.stringify({ type, payload });
  for (const c of wss.clients) if (c.readyState === 1) c.send(s);
};
const runtimeRoutes=express.Router();
app.use(runtimeRoutes);

// ---------- Agents ----------
app.get('/api/agents', (_req, res) => {
  res.json(db.prepare('SELECT * FROM agents ORDER BY name LIMIT 200').all());
});

app.patch('/api/agents/:id', (req, res) => {
  const { status } = req.body;
  if (!status || typeof status !== 'string') return res.status(400).json({ error: 'status string required' });
  const r = db.prepare('UPDATE agents SET status = ?, last_seen = ? WHERE id = ?')
    .run(status, Date.now(), req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'Agent not found' });
  broadcast('agents', { id: req.params.id });
  res.json({ ok: true });
});

// ---------- Agent mail ----------
app.get('/api/mail', (req, res) => {
  const { to } = req.query;
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit) || 100));
  const rows = to
    ? db.prepare('SELECT * FROM mail WHERE to_agent = ? OR from_agent = ? ORDER BY created_at DESC LIMIT ?').all(to, to, limit)
    : db.prepare('SELECT * FROM mail ORDER BY created_at DESC LIMIT ?').all(limit);
  res.json(rows);
});

app.post('/api/mail', (req, res) => {
  const { from, to, subject = '', body } = req.body;
  if (!from || !to || !body) return res.status(400).json({ error: 'from, to, body required' });
  if (typeof body !== 'string' || body.length > 50_000) return res.status(400).json({ error: 'body must be a string under 50k chars' });
  if (typeof subject !== 'string' || subject.length > 500) return res.status(400).json({ error: 'subject must be under 500 chars' });
  const info = db.prepare('INSERT INTO mail (from_agent, to_agent, subject, body, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(from, to, subject, body, Date.now());
  logEvent('mail', from, `→ ${to}: ${subject || body.slice(0, 60)}`);
  broadcast('mail', { id: info.lastInsertRowid });
  broadcast('event', {});
  res.status(201).json({ id: info.lastInsertRowid });

  const model = modelForAgent(to);
  if (model) background(() => replyWithModel({ model, to: from, subject, messageId: Number(info.lastInsertRowid), broadcast }));
});

app.patch('/api/mail/:id/read', (req, res) => {
  db.prepare("UPDATE mail SET status = 'read' WHERE id = ?").run(req.params.id);
  res.json({ ok: true });
});

// ---------- Sessions ----------
app.get('/api/sessions', (_req, res) => {
  res.json(db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT 100').all());
});

app.post('/api/sessions', (req, res) => {
  const { id, agent_id, title = '', model = '' } = req.body;
  if (!id || !agent_id) return res.status(400).json({ error: 'id, agent_id required' });
  const now = Date.now();
  db.prepare('INSERT INTO sessions (id, agent_id, title, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, agent_id, title, model, now, now);
  logEvent('session.new', agent_id, title || id);
  broadcast('event', {});
  res.status(201).json({ id });
});

// ---------- Activity feed ----------
app.get('/api/events', (req, res) => {
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit) || 100));
  res.json(db.prepare('SELECT * FROM events ORDER BY created_at DESC LIMIT ?').all(limit));
});

// ---------- Memory / KV ----------
app.get('/api/memory', (_req, res) => {
  res.json(db.prepare('SELECT * FROM memory ORDER BY updated_at DESC LIMIT 500').all());
});

app.put('/api/memory/:key', (req, res) => {
  const { value } = req.body;
  db.prepare('INSERT INTO memory (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(req.params.key, JSON.stringify(value ?? null), Date.now());
  broadcast('memory', { key: req.params.key });
  res.json({ ok: true });
});

// ---------- Fraymus V3 Bulletproof Recursive ----------
app.get('/api/v3/state', (_req, res) => {
  res.json(getV3State());
});

app.post('/api/v3/canary', (req, res) => {
  const state = generateCanary({ rotateSecret: Boolean(req.body?.rotateSecret) });
  broadcast('v3', {});
  broadcast('event', {});
  res.json(state);
});

app.post('/api/v3/verify', (req, res) => {
  const verdict = verifyCanary(req.body?.canary, {
    wrongSecret: Boolean(req.body?.wrongSecret),
    truncatedCarrier: Boolean(req.body?.truncatedCarrier),
    recordNonce: req.body?.recordNonce !== false,
  });
  logEvent(`v3.verify.${verdict.status}`, 'fraymus-v3', verdict.message.slice(0, 140));
  broadcast('v3', {});
  broadcast('event', {});
  res.json({ verdict, state: getV3State() });
});

app.post('/api/v3/nonces/clear', (_req, res) => {
  const state = clearNonceRegistry();
  broadcast('v3', {});
  broadcast('event', {});
  res.json(state);
});

app.post('/api/v3/security-level', (req, res) => {
  const bits = Number(req.body?.bits);
  if (!Number.isInteger(bits) || bits < 128 || bits > 4096) return res.status(400).json({ error: 'bits must be an integer 128-4096' });
  const state = setSecurityBits(bits);
  broadcast('v3', {});
  broadcast('event', {});
  res.json(state);
});

app.post('/api/v3/attack/run-all', (_req, res) => {
  const state = runAllAttacks();
  broadcast('v3', {});
  broadcast('event', {});
  res.json(state);
});

app.post('/api/v3/attack/:id', (req, res) => {
  try {
    const state = runAttack(req.params.id);
    broadcast('v3', {});
    broadcast('event', {});
    res.json(state);
  } catch (e) {
    res.status(400).json({ error: String(e.message || e) });
  }
});

app.post('/api/v3/reset', (_req, res) => {
  const state = resetV3Chain();
  broadcast('v3', {});
  broadcast('event', {});
  res.json(state);
});

app.get('/api/v3/export/wasm', (_req, res) => {
  const wasm = exportV3WasmBinary();
  res.setHeader('Content-Type', 'application/wasm');
  res.setHeader('Content-Disposition', 'attachment; filename="fraymus-dna.wasm"');
  res.send(wasm);
});

app.get('/api/v3/export/db', (_req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', 'attachment; filename="fraynix-dna-db.json"');
  res.send(JSON.stringify(exportV3DbJson(), null, 2));
});

app.get('/api/v3/export/chain', (_req, res) => {
  const state = getV3State();
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', 'attachment; filename="fraynix-genesis-chain.json"');
  res.send(JSON.stringify({
    chain: state.genesisChain,
    verification: 'Each block previousHash timestamp attackPattern dnaMutation evolutionScore hash HMAC chain verification',
    length: state.genesisChain.length,
    chainValid: state.stats.chainValid,
    wasmMagic: '0x00 0x61 0x73 0x6d',
  }, null, 2));
});

// ---------- Tools (MCP-style registry; allowlisted commands only) ----------
const TOOLS = {
  'node.status':    { desc: 'OpenClaw node service status',    cmd: 'openclaw', args: ['node', 'status'] },
  'node.log':       { desc: 'Tail of the configured local node host log', internal: () => readNodeLog(20) },
  'gateway.probe':  { desc: 'Probe configured gateway',        cmd: 'openclaw', args: ['gateway', 'probe'] },
  'ollama.list':    { desc: 'Installed Ollama inventory (may include blocked remote entries)', internal: () => ollamaStatus('/api/tags') },
  'ollama.ps':      { desc: 'Loaded Ollama models', internal: () => ollamaStatus('/api/ps') },
  'tailscale.who':  { desc: 'Tailnet peers', cmd: TAILSCALE_BIN, args: ['status'] },
  'v3.audit':       { desc: 'Legacy V3 simulation (not a security certification)', internal: () => {
    const s = runAllAttacks();
    broadcast('v3', {});
    return `FRAYMUS V3 BULLETPROOF RECURSIVE AUDIT\nTrust: ${s.trust}% | Coverage: ${s.coverage}% | Security: ${s.securityLevel} (${s.secBits}-bit)\nGenesis Blocks: ${s.stats.genesisLength} (Chain valid: ${s.stats.chainValid})\nAttacks: ${s.stats.passCount} PASS / ${s.stats.vulnCount} VULN / ${s.stats.totalAttacks} total\nDNA: 256x64-bit (16384 dims) · avg sim=${s.dna.avgSimilarity} · next pred=${s.predictor.next} (${s.predictor.conf}%)`;
  }},
};

app.get('/api/tools', (_req, res) => {
  res.json(Object.entries(TOOLS).map(([id, t]) => ({ id, desc: t.desc })));
});

async function ollamaStatus(path) {
  const response = await fetch(OLLAMA_URL + path, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
  return JSON.stringify(await response.json(), null, 2).slice(0, 24000);
}
app.post('/api/tools/:id/run', async (req, res) => {
  const tool = Object.hasOwn(TOOLS, req.params.id) ? TOOLS[req.params.id] : null;
  if (!tool) return res.status(404).json({ error: 'unknown tool' });
  if (tool.internal) {
    let output;
    try { output = await tool.internal(); }
    catch (error) { return res.status(503).json({ id: req.params.id, ok: false, output: error.message }); }
    logEvent('tool.run', 'ui', `${req.params.id} ok`);
    broadcast('event', {});
    return res.json({ id: req.params.id, ok: true, output });
  }
  execFile(tool.cmd, tool.args, { timeout: 15000, maxBuffer: 256 * 1024, windowsHide: true }, (err, stdout, stderr) => {
    const output = (stdout + (stderr ? '\n' + stderr : '')).slice(0, 24000);
    logEvent('tool.run', 'ui', `${req.params.id} ${err ? 'FAILED' : 'ok'}`);
    broadcast('event', {});
    res.json({ id: req.params.id, ok: !err, output: output || (err ? String(err) : '(no output)') });
  });
});

// ---------- Automations ----------
app.get('/api/automations', (_req, res) => {
  res.json({ automations: listAutomations('system') });
});
app.post('/api/automations', async (req, res, next) => {
  try { res.status(201).json(await saveAutomation('system', req.body)); }
  catch (e) { next(e); }
});
app.delete('/api/automations/:id', async (req, res, next) => {
  try { await deleteAutomation('system', req.params.id); res.json({ ok: true }); }
  catch (e) { next(e); }
});
app.post('/api/automations/:id/run', async (req, res, next) => {
  try { res.json(await runAutomation('system', req.params.id, 'manual')); }
  catch (e) { next(e); }
});
app.get('/api/automations/:id/runs', (req, res) => {
  res.json({ runs: automationRuns('system', req.params.id) });
});

// ---------- MCP servers (client mode REST) ----------
app.get('/api/mcp/servers', (_req, res) => {
  try { res.json({ servers: mcpServers() }); }
  catch { res.json({ servers: [] }); }
});
app.post('/api/mcp/import', async (req, res, next) => {
  try { res.json(await importServers(req.body)); }
  catch (e) { next(e); }
});
app.delete('/api/mcp/servers/:name', (req, res) => {
  removeServer(req.params.name, true);
  res.json({ ok: true });
});

// Access tokens and OAuth clients: /api/access* lives in server/mcp/auth.js (installAccessRoutes, mounted by installRuntime).

// ---------- Sites: deploy behind an approval with a signed receipt, and the staff CMS ----------
// Writes under /api/sites/deploy and /api/sites/cms/<slug>/publish need the admin scope (ADMIN_API_ROUTES), as do CMS
// import, deletes, rollback and share links. Signed share links are served at /site-share/<token>/ (no login, read-only).
installSiteDeployRoutes(app);
installSiteCmsRoutes(app);
// Viral Engine (plan 1, dry run): radar topics, auto drafts, settings. Writes are admin; nothing posts. The radar
// itself starts only with CHANDRA_VIRAL=1 (see initialize below).
installViralRoutes(app);

// ---------- Static (production) ----------
installUiSession(app); // GET /api/ui/session: the page cookie for tokenless admin writes (r6 H-2)
installStatic(app);
installReaRoutes(app); // GET /api/rea: is REA running, how many tools, which folders it may read
installYangYinRoutes(app); // Yin ↔ Yang Sovereign Bridge routes (Walkie-Talkie, Cartridge v2, Tier-W Skills)
app.use('/api', (_req, res) => res.status(404).json({ error: 'Unknown API route' }));
app.use(apiError);

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.send(JSON.stringify({ type: 'hello', payload: { ts: Date.now() } }));
});
const wsHeartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);

// Real-state bridge: poll tailnet / node / ollama every 15s
const SYNC_MS = 15000;
let syncing=null;
const doSync = () => {
  if(syncing)return syncing;
  syncing=background(async()=>{
    try { ensureV3Initialized(); } catch (e) { console.error('sync: v3 init failed:', e.message); }
    try { ingestFleetSnapshot(); } catch (e) { console.error('sync: fleet snapshot failed:', e.message); }
    await syncAll();
    broadcast('agents', {});broadcast('memory', {});broadcast('event', {});
  }).finally(()=>{syncing=null;});
  return syncing;
};
let syncTimer;
async function stop() {
  if(stopping)return;stopping=true;ready=false;clearInterval(syncTimer);clearInterval(wsHeartbeat);
  try { stopScheduler(); } catch (e) { console.error('shutdown: scheduler stop failed:', e.message); }
  try { stopDaemon(); } catch (e) { console.error('shutdown: daemon stop failed:', e.message); }
  try { getCTRNN().stop(); } catch (e) { console.error('shutdown: ctrnn stop failed:', e.message); }
  try { stopReaTools(); } catch (e) { console.error('shutdown: REA stop failed:', e.message); }
  // the radar's cycle and render in flight finish before the database closes; at most 30 s so shutdown cannot hang
  try { let to; await Promise.race([stopViralEngine().finally(() => clearTimeout(to)), new Promise(r => { to = setTimeout(() => { console.error('shutdown: viral radar still busy after 30 s; going on'); r(); }, 30_000); to.unref?.(); })]); } catch (e) { console.error('shutdown: viral radar stop failed:', e.message); }
  try { await closeBrowser(); } catch (e) { console.error('shutdown: browser close failed:', e.message); }
  try { stopNomadBridge(); } catch (e) { console.error('shutdown: NOMAD bridge stop failed:', e.message); }
  try { stopPhoneBridge(); } catch (e) { console.error('shutdown: phone bridge stop failed:', e.message); }
  try { stopLibrarySync(); } catch (e) { console.error('shutdown: Library sync stop failed:', e.message); }
  if(runtime) {
    let closed=await runtime.close();
    while(!closed.safeToCloseDatabase) {
      console.error('Waiting for owned runtime callbacks before closing the database.');
      await new Promise(resolve=>setTimeout(resolve,1000));closed=await runtime.close();
    }
  }
  await Promise.allSettled([...backgroundCalls]);
  for (const client of wss.clients) client.terminate();
  // r8 M-1: refusals counted but not yet written as receipts are flushed before the database closes
  try { flushDeniedAudit({ all: true }); } catch (e) { console.error('shutdown: denied-audit flush failed:', e.message); }
  server.close(() => { db.close(); process.exit(0); });
}
process.once('SIGTERM',()=>{stop().catch(error=>{console.error(error);process.exitCode=1;});});
process.once('SIGINT',()=>{stop().catch(error=>{console.error(error);process.exitCode=1;});});
listenThenInitialize(server,{host:HOST,port:PORT,initialize:async()=>{
  if(stopping)throw new Error('Startup was cancelled');
  try { migrateWorkspaces(); } catch(e) { console.error(`Workspace schema migration: ${e.message}`); }
  runtime=installRuntime(runtimeRoutes,{db,broadcast});
  runtimeRoutes.use(apiError);
  await runtime.tasks.start();
  if(stopping)return;
  try { initFleet({ broadcast, vertiso: runtime.vertiso, rsi: runtime.rsi, memoryBridge: runtime.memoryBridge }); } catch(e) { console.error(`Fleet init deferred: ${e.message}`); }
  // Phase AD: the fleet run loop's registry is only ever filled by addFleetTools (setFleetTools has no
  // call site), so a static tool declared for every agent must be registered here to be callable.
  // Deliberately narrow: only group 'skill' + forAllAgents (today: `reason`) — the same contract as
  // forged skills. Giving the fleet the other ~250 tools is an operator decision, not a side effect.
  // 2026-11-10, Vaughn's decision: the fleet gets every tool (FLEET_ALL_TOOLS=0 restores skills only).
  // Approval-labelled tools still stop for a human, and each run is offered only the most relevant
  // fleet.max_tools_per_run schemas (fleet/tool-select.js) — the registry is not the prompt.
  try { const all = process.env.FLEET_ALL_TOOLS !== '0'; addFleetTools(all ? (runtime.fleetLoopTools || []) : (runtime.fleetTools || []).filter(t => t.group === 'skill' && t.forAllAgents)); addFleetTools(createHermesTools()); addFleetTools(createMakeTools()); addFleetTools(createMakeChainTools()); addFleetTools(createWorldTools()); addFleetTools(createTakeFilmTools()); addFleetTools(createCitationTools()); addFleetTools(createUpscaleTools()); addFleetTools(createSkillMakeTools()); addFleetTools(createGameTools()); addFleetTools(createMusicTools()); addFleetTools(createEpisodeTools()); addFleetTools(createCardLedgerTools());addFleetTools(createFraynixContinuityTools()); addFleetTools(createVideoStudioTools()); addFleetTools(createNomadLibraryTools()); addFleetTools(createPhoneFleetTools()); addFleetTools(createKolibriTools()); addFleetTools(createMapTools()); addFleetTools(createWeatherTools()); addFleetTools(createTrafficTools()); addFleetTools(createReceiptTools()); addFleetTools(createSecurityTools()); addFleetTools(createSiteDeployTools()); try { startNomadBridge(); } catch (e) { console.error(`NOMAD bridge: ${e.message}`); } try { startPhoneBridge(); } catch (e) { console.error(`phone bridge: ${e.message}`); } if (!process.env.NODE_TEST_CONTEXT && process.env.CHANDRA_NO_LOOPS !== '1') { try { const s = startLibrarySync(); console.log(`Chandra Library sync: ${s.on ? 'on' : `off (${s.why})`}`); } catch (e) { console.error(`Chandra Library sync: ${e.message}`); } } addFleetTools(createLooksTools()); addFleetTools(createMediaProviderTools()); addFleetTools(createCartoonTools()); addFleetTools(createDeliverTools()); addFleetTools(createFigureTools()); addFleetTools(createEmailTools()); addFleetTools(createSocialTools()); addFleetTools(createCastTools()); addFleetTools(createForgeTools()); addFleetTools(createWorldObservationTools()); addFleetTools(createChannelReportTools()); addFleetTools(createSeriesTools()); addFleetTools(createAttachmentTools(createAttachmentStore({ db }), { storeMemory: storeAgentMemory })); addFleetTools(createDreamBridgeTools()); addFleetTools(createBandTools()); addFleetTools([createChandraTransformerTool()]); addFleetTools(createRoutesTools()); createSupportFleetTools().then(t => addFleetTools(t)).catch(e => console.error(`support tools: ${e.message}`)); addFleetTools(createClinicTools()); addFleetTools(createSmsTools()); const n = addFleetTools(createFactTools()); console.log(`fleet: ${n} tool(s) in the run-loop registry after static skill tools`); startReaTools({ addFleetTools }).then(r => console.log(`REA: ${r.state}${r.tools ? ` — ${r.tools} tools (${r.askFirst} ask first)` : ''}${r.error ? ` (${r.error})` : ''}`)); } catch(e) { console.error(`Fleet static skill tools: ${e.message}`); }
  if (runtime.memoryBridge) setBrainMemoryBridge(runtime.memoryBridge);
  // MCP tools reach the fleet registry (with their approval labels) on connect, import and removal; the config is
  // config/mcp-servers.json (MCP_SERVERS_FILE) plus data/mcp-servers.json (imported), each server started once
  try { wireMcpToFleet({ addFleetTools, removeFleetTools }); await initMcp(); } catch(e) { console.error(`MCP client deferred: ${e.message}`); }
  try {
    initScheduler({ runAgent: (uid, aid, msg) => startRun(uid, aid, msg), runTool: (uid, tool, args) => callToolDirect(uid, tool, args), broadcast, memoryBridge: runtime.memoryBridge });
    startScheduler();
  } catch(e) { console.error(`Scheduler deferred: ${e.message}`); }
  if(process.env.FRAYMUS_AUTONOMY_AUTOSTART !== '0') {
    try { await runtime.autonomy.start(); } catch(e) { console.error(`Autonomy engine deferred: ${e.message}`); }
    // The daemon's sensory bridge, motor cortex and consciousness audits all read the CTRNN;
    // without this the core only ran after a manual /api/fraymus/ctrnn/start and died on restart.
    try { getCTRNN().start(broadcast); } catch(e) { console.error(`CTRNN core deferred: ${e.message}`); }
    try { startDaemon(); } catch(e) { console.error(`Daemon engine deferred: ${e.message}`); }
  }
  // Viral Engine radar: off unless CHANDRA_VIRAL=1 (then a 5 min cycle; the first runs 5 min after boot)
  try { const v = startViralEngine(); console.log(`Viral radar: ${v.started ? 'on (drafts only)' : `off (${v.reason})`}`); } catch(e) { console.error(`Viral radar deferred: ${e.message}`); }
  // red-team r5 R5-1: this boot's local operator secret, owner-only in data/keys, for CLI admin writes over loopback
  try { await writeOperatorSecretFile(); } catch(e) { console.error(`Operator secret not written (CLI admin writes need a Bearer token): ${e.message}`); }
  ready=true;
  logEvent('server.start','chandra-fraymus',`listening :${PORT} · autonomy=${runtime.autonomy.running}`);
  console.log(`Chandra + FRAYMUS on http://${HOST}:${PORT} (ws: /ws) · Autonomy: ${runtime.autonomy.running ? 'ACTIVE' : 'standby'} · Daemon: ACTIVE`);
  doSync();syncTimer=setInterval(doSync,SYNC_MS);
}}).catch(async error=>{
  if(stopping)return;
  ready=false;console.error(`Local runtime did not start: ${error.message}`);
  for(const client of wss.clients)client.terminate();
  if(runtime){let closed=await runtime.close();while(!closed.safeToCloseDatabase){await new Promise(resolve=>setTimeout(resolve,1000));closed=await runtime.close();}}
  server.closeAllConnections();db.close();process.exitCode=1;
});
