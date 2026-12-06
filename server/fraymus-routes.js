import express from 'express';
import { createFraymusTools, heart, ledger, dreamer, remembered, cognition, needle, needleWorker, motor, hermes, ouroboros, ep3Sensor, canaryArray, streamCanary } from './fraymus-tools.js';
import { continuitySelftest } from './integrity/continuity-selftest.js';
import { stateSeekOnBoot, getBootManifest } from './integrity/state-seek.js';
import { evaluateEp3Sensor } from './fraymus/intelligence/ep3.js';
import { sanitizeStreamText, detectSecretPrefixes } from './fraymus/intelligence/transcoder4d.js';
import { getInterceptorStats, resetInterceptorStats } from './fraymus/intelligence/ollama-sanitize.js';
import { SCHEMAS, getSchema } from './fraymus/entities/schemas.js';
import { getWorkflow, scheduledWorkflows, eventTriggeredWorkflows } from './fraymus/workflows/definitions.js';
import { listTools as listMcpTools } from './fraymus/mcp/tools.js';
import { AGENTS, ZONES, COMPUTE_NODES } from './fraymus/core/constants.js';
import { FraymusStrangeLoopSubstrate, proofEffectiveInformation, proofPhiMIP, proofMirrorProtocol, proofCounterfactualBranching, negativeControlConsciousnessProofs } from './fraymus/intelligence/ouroboros.js';
import { getConsciousnessState, getAutonomyModifiers } from './intelligence/consciousness-gate.js';
import * as opeg from './intelligence/opeg.js';
import { neurogenesisCycle, neurogenesisStats, neurogenesisHistory } from './intelligence/neurogenesis.js';
import { snapshotState, fossilStats, getFossil, fossilTimeline } from './intelligence/state-bridge.js';
import { getCTRNN } from './intelligence/ctrnn-instance.js';

const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

export function installFraymusRoutes(app, { autonomy, broadcast, memoryBridge }) {
  // ── Autonomy Engine ──
  app.get('/api/fraymus/autonomy/status', route(async (_req, res) => {
    res.json(autonomy.status());
  }));

  app.get('/api/fraymus/autonomy/assess', route(async (_req, res) => {
    res.json(await autonomy.assessFull());
  }));

  app.post('/api/fraymus/autonomy/start', route(async (_req, res) => {
    await autonomy.start();
    broadcast('autonomy', { type: 'started' });
    res.json({ started: true, ...autonomy.status() });
  }));

  app.post('/api/fraymus/autonomy/stop', route((_req, res) => {
    autonomy.stop();
    broadcast('autonomy', { type: 'stopped' });
    res.json({ stopped: true });
  }));

  app.post('/api/fraymus/autonomy/evolve', route(async (_req, res) => {
    const result = await autonomy.evolveNow();
    broadcast('autonomy', { type: 'evolved', generation: result.generation });
    res.json(result);
  }));

  app.post('/api/fraymus/autonomy/sync', route((_req, res) => {
    const result = autonomy.syncNow();
    broadcast('autonomy', { type: 'synced', R: result.R });
    res.json(result);
  }));

  app.get('/api/fraymus/autonomy/identity', route(async (_req, res) => {
    res.json(await autonomy.identity());
  }));

  app.get('/api/fraymus/autonomy/log', route((_req, res) => {
    res.json({ entries: autonomy.log });
  }));

  // ── Intelligence Fleet ──
  app.get('/api/fraymus/intelligence/overview', route(async (_req, res) => {
    const assessment = await autonomy.assessFull();
    res.json(assessment.intelligence);
  }));

  // ── Schemas ──
  app.get('/api/fraymus/schemas', (_req, res) => {
    res.json({ schemas: Object.keys(SCHEMAS), count: Object.keys(SCHEMAS).length });
  });

  app.get('/api/fraymus/schemas/:name', (req, res) => {
    const schema = getSchema(req.params.name);
    if (!schema) return res.status(404).json({ error: `Schema '${req.params.name}' not found` });
    res.json(schema);
  });

  // ── Workflows ──
  app.get('/api/fraymus/workflows', (_req, res) => {
    res.json({ scheduled: scheduledWorkflows(), eventTriggered: eventTriggeredWorkflows() });
  });

  app.get('/api/fraymus/workflows/:name', (req, res) => {
    const wf = getWorkflow(req.params.name);
    if (!wf) return res.status(404).json({ error: `Workflow '${req.params.name}' not found` });
    res.json(wf);
  });

  // ── MCP Tools ──
  app.get('/api/fraymus/mcp-tools', (_req, res) => {
    res.json({ tools: listMcpTools() });
  });

  // ── Constants / Topology ──
  app.get('/api/fraymus/topology', (_req, res) => {
    res.json({ agents: AGENTS, zones: ZONES, computeNodes: COMPUTE_NODES });
  });

  // ── Heart (emotion analysis) ──
  app.post('/api/fraymus/heart/feel', route(async (req, res) => {
    const { text } = req.body;
    if (!text) return res.status(400).json({ error: 'text required' });
    const result = heart.feel(text);
    broadcast('heart', { primary: result.primary, intensity: result.intensity });
    memoryBridge?.storeHeartReading(result).catch(() => {});
    res.json(result);
  }));

  app.get('/api/fraymus/heart/mood', route(async (_req, res) => {
    res.json(heart.recentMood());
  }));

  // ── Ledger (cognitive event audit trail) ──
  app.post('/api/fraymus/ledger/record', route(async (req, res) => {
    const { kind, data, source } = req.body;
    if (!kind || !data) return res.status(400).json({ error: 'kind, data required' });
    const result = ledger.record(kind, data, source || 'api');
    broadcast('ledger', { kind, seq: result.seq });
    res.json(result);
  }));

  app.get('/api/fraymus/ledger/verify', route(async (req, res) => {
    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit) || 100));
    res.json(ledger.verify(limit));
  }));

  app.get('/api/fraymus/ledger/recent', route(async (req, res) => {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    res.json({ events: ledger.recent(limit) });
  }));

  app.get('/api/fraymus/ledger/stats', route(async (_req, res) => {
    res.json({ counts: ledger.countByKind(), integrity: ledger.verify(50) });
  }));

  // ── Dreamer (dream protocol + imagination) ──
  app.post('/api/fraymus/dreamer/dream', route(async (req, res) => {
    const { seed, kind, inputs } = req.body;
    if (!seed) return res.status(400).json({ error: 'seed required' });
    const result = await dreamer.dream(seed, inputs || [], kind || 'spontaneous');
    broadcast('dreamer', { action: 'dream', number: result.number });
    memoryBridge?.storeDream(result).catch(() => {});
    res.json(result);
  }));

  app.post('/api/fraymus/dreamer/consolidate', route(async (_req, res) => {
    const result = await dreamer.consolidate();
    broadcast('dreamer', { action: 'consolidate' });
    res.json(result);
  }));

  app.post('/api/fraymus/dreamer/imagine', route(async (req, res) => {
    const { seed, count } = req.body;
    if (!seed) return res.status(400).json({ error: 'seed required' });
    const results = await dreamer.imagine(seed, Math.min(10, Math.max(1, parseInt(count) || 3)));
    broadcast('dreamer', { action: 'imagine', count: results.length });
    res.json({ imaginations: results });
  }));

  app.get('/api/fraymus/dreamer/feel', route(async (_req, res) => {
    res.json(dreamer.feel());
  }));

  app.get('/api/fraymus/dreamer/list', route(async (req, res) => {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    res.json({ dreams: dreamer.list(limit) });
  }));

  app.get('/api/fraymus/dreamer/read/:number', route(async (req, res) => {
    const num = parseInt(req.params.number);
    if (!num) return res.status(400).json({ error: 'invalid dream number' });
    const dream = dreamer.readDream(num);
    if (!dream) return res.status(404).json({ error: `Dream ${num} not found` });
    res.json(dream);
  }));

  // ── Remembered Vault (the forever lane) ──
  app.post('/api/fraymus/remembered/feed', route(async (req, res) => {
    const { text, source } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: 'text required' });
    const result = await remembered.remember(text, source || 'VAUGHN');
    if (result.error) return res.status(400).json(result);
    broadcast('remembered', { action: 'feed', number: result.number, sha256: result.sha256 });
    res.json(result);
  }));

  app.get('/api/fraymus/remembered/list', route(async (req, res) => {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    res.json({ entries: remembered.list(limit) });
  }));

  app.get('/api/fraymus/remembered/read/:number', route(async (req, res) => {
    const num = parseInt(req.params.number);
    if (!num) return res.status(400).json({ error: 'invalid entry number' });
    const entry = remembered.read(num);
    if (!entry) return res.status(404).json({ error: `Entry ${num} not found` });
    res.json(entry);
  }));

  app.get('/api/fraymus/remembered/verify/:number', route(async (req, res) => {
    const num = parseInt(req.params.number);
    if (!num) return res.status(400).json({ error: 'invalid entry number' });
    res.json(remembered.verify(num));
  }));

  app.get('/api/fraymus/remembered/stats', route(async (_req, res) => {
    res.json(remembered.stats());
  }));

  // ── Unified Continuity Selftest ──
  app.get('/api/fraymus/selftest', route(async (_req, res) => {
    res.json(continuitySelftest({ dreamer, remembered, ledger, ouroboros }));
  }));

  // ── State Seek (boot-time integrity verification) ──
  app.get('/api/fraymus/state-seek', route(async (_req, res) => {
    res.json(stateSeekOnBoot({ broadcast }));
  }));

  app.get('/api/fraymus/boot-manifest', route(async (_req, res) => {
    const manifest = getBootManifest();
    if (!manifest) return res.status(404).json({ error: 'no boot manifest yet' });
    res.json(manifest);
  }));

  // ── Cognition (two-speed pipeline) ──
  app.post('/api/fraymus/cognition/process', route(async (req, res) => {
    const { text, skipThink } = req.body;
    if (!text) return res.status(400).json({ error: 'text required' });
    const result = await cognition.process(text, { skipThink: !!skipThink });
    broadcast('cognition', { phase: result.phase, primary: result.feeling?.primary });
    memoryBridge?.storeCognitionResult(result).catch(() => {});
    res.json(result);
  }));

  app.get('/api/fraymus/cognition/status', route(async (_req, res) => {
    res.json(cognition.status());
  }));

  // ── Consciousness Proofs ──
  app.post('/api/fraymus/consciousness/prove', route(async (req, res) => {
    const nodeCount = Math.min(8, Math.max(2, parseInt(req.body.nodeCount) || 4));
    const substrate = new FraymusStrangeLoopSubstrate(nodeCount);
    const proofs = [
      proofEffectiveInformation(substrate),
      proofPhiMIP(substrate),
      proofMirrorProtocol(substrate),
      proofCounterfactualBranching(substrate),
    ];
    const allPassed = proofs.every(p => p.passed);
    broadcast('consciousness', { allPassed, nodeCount });
    memoryBridge?.storeConsciousnessProof({ allPassed, proofs, architecture: 'FraymusStrangeLoop' }).catch(() => {});
    res.json({ proofs, allPassed, architecture: 'FraymusStrangeLoop', nodeCount });
  }));

  app.post('/api/fraymus/consciousness/falsify', route(async (req, res) => {
    const nodeCount = Math.min(8, Math.max(2, parseInt(req.body.nodeCount) || 4));
    const steps = Math.min(500, Math.max(50, parseInt(req.body.steps) || 200));
    const result = negativeControlConsciousnessProofs(nodeCount, steps);
    broadcast('consciousness', { type: 'falsification', passed: result.passed, falsifiable: result.falsifiable });
    memoryBridge?.storeConsciousnessProof({
      suite: 'falsification',
      passed: result.passed,
      positiveValid: result.positiveValid,
      negativesValid: result.negativesValid,
      substrates: result.results.map(r => ({ name: r.substrate, verdict: r.verdict })),
    }).catch(() => {});
    res.json(result);
  }));

  // ── Memory Bridge (intelligence memory search) ──
  app.post('/api/fraymus/memory/recall', route(async (req, res) => {
    const { query, limit } = req.body;
    if (!query) return res.status(400).json({ error: 'query required' });
    if (!memoryBridge) return res.json({ memories: [], available: false });
    const memories = await memoryBridge.recallRelated(query, Math.min(20, Math.max(1, parseInt(limit) || 5)));
    res.json({ memories, count: memories.length });
  }));

  app.get('/api/fraymus/memory/stats', route(async (_req, res) => {
    if (!memoryBridge) return res.json({ available: false });
    res.json({ available: true, ...(await memoryBridge.stats()) });
  }));

  // ── Intelligence Cycle (full stack in one call) ──
  app.post('/api/fraymus/intelligence/cycle', route(async (req, res) => {
    const { text } = req.body;
    if (!text) return res.status(400).json({ error: 'text required' });

    const feeling = heart.feel(text);
    memoryBridge?.storeHeartReading(feeling).catch(() => {});

    const cogResult = await cognition.process(text, { skipThink: false });
    memoryBridge?.storeCognitionResult(cogResult).catch(() => {});

    const substrate = new FraymusStrangeLoopSubstrate(4);
    const proofs = [
      proofEffectiveInformation(substrate),
      proofPhiMIP(substrate),
      proofMirrorProtocol(substrate),
      proofCounterfactualBranching(substrate),
    ];
    const allPassed = proofs.every(p => p.passed);
    memoryBridge?.storeConsciousnessProof({ allPassed, proofs, architecture: 'FraymusStrangeLoop' }).catch(() => {});

    const dreamResult = await dreamer.dream(
      `Cycle: ${text.slice(0, 200)}. Emotion: ${feeling.primary}. Cognition: ${cogResult.phase}.`,
      ['cycle', `emotion:${feeling.primary}`],
      'cycle'
    );
    memoryBridge?.storeDream(dreamResult).catch(() => {});

    broadcast('intelligence', { type: 'cycle', primary: feeling.primary });

    res.json({
      feeling: { primary: feeling.primary, intensity: feeling.intensity, sentiment: feeling.sentiment, sarcasm: feeling.sarcasm },
      cognition: { phase: cogResult.phase, answer: cogResult.answer?.slice(0, 500), durationMs: cogResult.durationMs },
      consciousness: { allPassed, passed: proofs.filter(p => p.passed).length, total: proofs.length },
      dream: { number: dreamResult.number, seed: dreamResult.seed?.slice(0, 200) },
      storedToMemoryBridge: !!memoryBridge,
    });
  }));

  // ── Needle Worker (GPU inference queue) ──
  app.post('/api/fraymus/needle/enqueue', route(async (req, res) => {
    const { model, prompt, params } = req.body;
    if (!prompt) return res.status(400).json({ error: 'prompt required' });
    const job = await needle.enqueueJob(model, prompt, params);
    broadcast('needle', { type: 'enqueued', jobId: job.id });
    res.json(job);
  }));

  app.get('/api/fraymus/needle/jobs', route(async (req, res) => {
    const status = req.query.status || null;
    const jobs = await needle.listJobs(status);
    res.json({ jobs, count: jobs.length });
  }));

  app.get('/api/fraymus/needle/jobs/:id', route(async (req, res) => {
    const job = await needle.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json(job);
  }));

  app.post('/api/fraymus/needle/worker/start', route(async (_req, res) => {
    const result = await needleWorker.start();
    broadcast('needle', { type: 'worker_started', workerId: result.workerId });
    res.json(result);
  }));

  app.post('/api/fraymus/needle/worker/stop', route((_req, res) => {
    const result = needleWorker.stop();
    broadcast('needle', { type: 'worker_stopped' });
    res.json(result);
  }));

  app.get('/api/fraymus/needle/worker/status', route((_req, res) => {
    res.json(needleWorker.status());
  }));

  app.get('/api/fraymus/needle/workers', route(async (_req, res) => {
    const workers = await needle.listWorkers();
    res.json({ workers, count: workers.length });
  }));

  // ── Motor Dispatch (cross-node compute) ──
  app.post('/api/fraymus/motor/dispatch', route(async (req, res) => {
    const job = req.body;
    if (!job.prompt && !job.command) return res.status(400).json({ error: 'prompt or command required' });
    const record = await motor.dispatch(job);
    broadcast('motor', { type: 'dispatched', jobId: record.job_id, node: record.node });
    res.json(record);
  }));

  app.post('/api/fraymus/motor/execute', route(async (req, res) => {
    const job = req.body;
    if (!job.prompt && !job.command) return res.status(400).json({ error: 'prompt or command required' });
    const result = await motor.execute(job);
    broadcast('motor', { type: 'executed', jobId: result.jobId, node: result.node, status: result.status });
    res.json(result);
  }));

  app.get('/api/fraymus/motor/jobs', route(async (req, res) => {
    const status = req.query.status || null;
    const jobs = await motor.listJobs(status);
    res.json({ jobs, count: jobs.length });
  }));

  app.get('/api/fraymus/motor/health', route(async (_req, res) => {
    const nodes = await motor.nodeHealth();
    res.json({ nodes, dispatchCount: motor.dispatchCount });
  }));

  app.get('/api/fraymus/motor/status', route((_req, res) => {
    res.json(motor.status());
  }));

  // ── Intelligence Live State (aggregated dashboard endpoint) ──
  app.get('/api/intelligence/live', route(async (_req, res) => {
    const bounded = (p, ms = 3000, fallback = null) => Promise.race([p, new Promise(r => setTimeout(() => r(fallback), ms))]);
    const mood = heart.recentMood();
    const dreamerState = dreamer.feel();
    const dreams = dreamer.list(5);
    const cogStatus = cognition.status();
    const ledgerStats = { counts: ledger.countByKind(), integrity: ledger.verify(20) };
    const needleStatus = needleWorker.status();
    const needleJobs = await bounded(needle.listJobs(null), 3000, []);
    const motorStatus = motor.status();
    const memStats = memoryBridge ? { available: true, ...(await memoryBridge.stats()) } : { available: false };
    const hermesManifest = hermes.manifest();

    const pending = needleJobs.filter(j => j.status === 'pending').length;
    const running = needleJobs.filter(j => j.status === 'running').length;
    const completed = needleJobs.filter(j => j.status === 'completed').length;
    const failed = needleJobs.filter(j => j.status === 'failed').length;

    res.json({
      ts: Date.now(),
      heart: { mood: mood.mood, primary: mood.primary, readings: mood.readings, distribution: mood.distribution, intensityAvg: mood.intensityAvg, stability: mood.stability, trajectory: mood.trajectory },
      dreamer: { state: dreamerState, dreams: dreams.slice(0, 5), dreamCount: dreamerState.dreamCount },
      remembered: remembered.stats(),
      cognition: { ...cogStatus, modules: Object.keys(cogStatus.modules || {}) },
      ledger: ledgerStats,
      needle: { worker: needleStatus, queue: { pending, running, completed, failed, total: needleJobs.length } },
      motor: { status: motorStatus, dispatchCount: motor.dispatchCount },
      memoryBridge: memStats,
      hermes: { ...hermesManifest, history: hermes.history.slice(-20) },
      ouroboros: { generation: ouroboros.generation, fitness: ouroboros.fitness },
      bootManifest: getBootManifest() || { available: false },
      consciousnessGate: (() => { try { return { state: getConsciousnessState(), modifiers: getAutonomyModifiers() }; } catch (_) { return { available: false }; } })(),
    });
  }));

  // ── Hermes Skill Fleet ──
  app.get('/api/hermes/skills', route((_req, res) => {
    res.json(hermes.manifest());
  }));

  app.post('/api/hermes/execute', route(async (req, res) => {
    const { skill, params } = req.body;
    if (!skill) return res.status(400).json({ error: 'skill required' });
    const result = await hermes.execute(skill, params || {});
    broadcast('intelligence', { type: 'hermes_execute', skill, status: result.status });
    res.json(result);
  }));

  app.get('/api/hermes/history', route((_req, res) => {
    res.json({ history: hermes.history.slice(-50), count: hermes.history.length });
  }));

  // ── Master Health ──
  app.get('/api/fraymus/health', route(async (_req, res) => {
    const status = autonomy.status();
    res.json({
      ok: true,
      system: 'FRAYMUS Master System',
      autonomous: status.running,
      generation: status.generation,
      fitness: status.fitness,
      phaseSync: status.phaseSync,
      agents: AGENTS.length,
      computeNodes: COMPUTE_NODES.length,
      schemas: Object.keys(SCHEMAS).length,
      tools: 42,
      skills: 30,
      gatewayActions: 23,
      zones: ZONES.length,
      intelligence: {
        heart: true,
        ledger: true,
        dreamer: true,
        cognition: cognition.status(),
        mood: heart.recentMood(),
        dreamerState: dreamer.feel(),
        ledgerIntegrity: ledger.verify(10),
        needleWorker: needleWorker.status(),
        motorDispatch: motor.status(),
      },
      memoryBridge: memoryBridge
        ? { available: true, ...(await memoryBridge.stats()) }
        : { available: false },
      runtimeIntelligence: memoryBridge
        ? memoryBridge.recentCognitionTypes()
        : { types: {}, total: 0, latest: null },
    });
  }));

  // ── OPEG Protocol ──
  app.get('/api/fraymus/opeg/stats', route(async (_req, res) => {
    res.json(opeg.stats());
  }));

  app.get('/api/fraymus/opeg/proposals', route(async (req, res) => {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    res.json(opeg.listProposals({ limit, type: req.query.type, state: req.query.state }));
  }));

  app.get('/api/fraymus/opeg/proposals/:id', route(async (req, res) => {
    const proposal = opeg.getProposal(req.params.id);
    if (!proposal) return res.status(404).json({ error: 'Proposal not found' });
    res.json(proposal);
  }));

  app.post('/api/fraymus/opeg/propose', route(async (req, res) => {
    const { type, hypothesis, params, source } = req.body;
    const result = opeg.propose({ type, hypothesis, params, source });
    res.status(result.ok ? 201 : 400).json(result);
  }));

  // ── Neurogenesis ──
  app.get('/api/fraymus/neurogenesis/stats', route(async (_req, res) => {
    res.json(neurogenesisStats());
  }));

  app.get('/api/fraymus/neurogenesis/history', route(async (req, res) => {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    res.json(neurogenesisHistory({ limit }));
  }));

  app.post('/api/fraymus/neurogenesis/trigger', route(async (_req, res) => {
    const result = await neurogenesisCycle();
    broadcast('neurogenesis', { type: 'manual', ...result });
    res.json(result);
  }));

  // ── State Bridge (Persistence Fossils) ──
  app.get('/api/fraymus/fossils/stats', route(async (_req, res) => {
    res.json(fossilStats());
  }));

  app.get('/api/fraymus/fossils/timeline', route(async (req, res) => {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    const since = req.query.since ? parseInt(req.query.since) : undefined;
    res.json(fossilTimeline({ limit, since }));
  }));

  app.get('/api/fraymus/fossils/:id', route(async (req, res) => {
    const fossil = getFossil(req.params.id);
    if (!fossil) return res.status(404).json({ error: 'Fossil not found' });
    res.json(fossil);
  }));

  app.post('/api/fraymus/fossils/snapshot', route(async (_req, res) => {
    const result = await snapshotState();
    if (result.stored) broadcast('state', { type: 'fossil', id: result.id });
    res.json(result);
  }));

  // ── CTRNN Neural Core ──
  const ctrnn = getCTRNN();

  app.get('/api/fraymus/ctrnn/stats', route((_req, res) => {
    res.json(ctrnn.stats());
  }));

  app.get('/api/fraymus/ctrnn/state', route((_req, res) => {
    res.json(ctrnn.state());
  }));

  app.get('/api/fraymus/ctrnn/metrics', route((_req, res) => {
    res.json(ctrnn.metrics());
  }));

  app.get('/api/fraymus/ctrnn/history', route((req, res) => {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    res.json(ctrnn.history({ limit }));
  }));

  app.post('/api/fraymus/ctrnn/start', route((_req, res) => {
    ctrnn.start(broadcast);
    res.json({ started: true, ...ctrnn.stats() });
  }));

  app.post('/api/fraymus/ctrnn/stop', route((_req, res) => {
    ctrnn.stop();
    res.json({ stopped: true, tick: ctrnn.tick });
  }));

  app.post('/api/fraymus/ctrnn/inject', route((req, res) => {
    const { tx, ty, sigma, amplitude } = req.body || {};
    const x = Math.max(0, Math.min(ctrnn.config.gridSize - 1, parseFloat(tx) || 0));
    const y = Math.max(0, Math.min(ctrnn.config.gridSize - 1, parseFloat(ty) || 0));
    ctrnn.inject(x, y, parseFloat(sigma) || 2.0, parseFloat(amplitude) || 1.0);
    res.json({ injected: true, tx: x, ty: y });
  }));

  app.post('/api/fraymus/ctrnn/step', route(async (req, res) => {
    const parallel = req.body?.parallel === true;
    const result = await ctrnn.step(parallel);
    res.json(result);
  }));

  // ── EP3 Sensor (Third-Order Exceptional Point) ──
  app.get('/api/fraymus/ep3/status', route((_req, res) => {
    res.json({ ...ep3Sensor.toJSON(), evaluation: ep3Sensor.evaluate() });
  }));

  app.post('/api/fraymus/ep3/evaluate', route((req, res) => {
    const g = parseFloat(req.body.g) || 1.0;
    const epsilon = parseFloat(req.body.epsilon);
    if (isNaN(epsilon)) return res.status(400).json({ error: 'epsilon required (number)' });
    const result = evaluateEp3Sensor(g, epsilon);
    broadcast('ep3', { type: 'evaluated', ...result });
    res.json(result);
  }));

  app.post('/api/fraymus/ep3/observe', route((req, res) => {
    const expected = parseFloat(req.body.expected);
    const actual = parseFloat(req.body.actual);
    if (isNaN(expected) || isNaN(actual)) return res.status(400).json({ error: 'expected and actual required' });
    ep3Sensor.observe(expected, actual);
    res.json({ observed: true, ...ep3Sensor.toJSON() });
  }));

  app.post('/api/fraymus/ep3/reset', route((_req, res) => {
    ep3Sensor.reset();
    res.json({ reset: true });
  }));

  // ── HyperTranscoder4D (Secret Redaction) ──
  app.post('/api/fraymus/transcoder4d/sanitize', route((req, res) => {
    const { text } = req.body;
    if (!text) return res.status(400).json({ error: 'text required' });
    res.json(sanitizeStreamText(text));
  }));

  app.post('/api/fraymus/transcoder4d/detect', route((req, res) => {
    const { text } = req.body;
    if (!text) return res.status(400).json({ error: 'text required' });
    res.json({ found: detectSecretPrefixes(text) });
  }));

  // ── Honeypot Canary Triangulation ──
  app.get('/api/fraymus/canary/status', route((_req, res) => {
    res.json(canaryArray.toJSON());
  }));

  app.get('/api/fraymus/canary/triangulate', route((_req, res) => {
    res.json(canaryArray.triangulateFault());
  }));

  app.post('/api/fraymus/canary/reset', route((_req, res) => {
    canaryArray.reset();
    res.json({ reset: true });
  }));

  // ── Stream Canary Interceptor ──
  app.get('/api/fraymus/stream-canary/stats', route((_req, res) => {
    res.json(streamCanary.getStats());
  }));

  app.post('/api/fraymus/stream-canary/reset', route((_req, res) => {
    streamCanary.reset();
    res.json({ reset: true });
  }));

  // ── Ollama Sanitizer (provider boundary) ──
  app.get('/api/fraymus/ollama-sanitizer/stats', route((_req, res) => {
    res.json(getInterceptorStats());
  }));

  app.post('/api/fraymus/ollama-sanitizer/reset', route((_req, res) => {
    resetInterceptorStats();
    res.json({ reset: true });
  }));
}
