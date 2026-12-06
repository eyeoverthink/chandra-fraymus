import { db } from './db.js';
import { modelCalls } from './intelligence/card-ledger.js';
import { qualityTrend } from './intelligence/agent-quality.js';

const now = () => Date.now();
const DAY = 86400_000;

function safe(fn, fallback = []) {
  try { return fn(); } catch (_) { return fallback; }
}

export default function observatoryRouter(req, res) {
  const days = Math.min(30, Math.max(1, parseInt(req.query.days) || 7));
  const since = now() - days * DAY;

  // These three read the live tables (2026-12-05). They used to read namespaces of vertiso_memories that nothing
  // writes, by a "timestamp" column that table does not have — the error was swallowed and the panel showed 0.
  // consciousness_audits.created_at is TEXT (UTC datetime), so it is compared as text, not as epoch ms.
  const heartTimeline = safe(() =>
    db.prepare(
      `SELECT intensity, created_at as ts, primary_emotion as "primary" FROM emotional_feedback_events WHERE created_at > ? ORDER BY created_at ASC LIMIT 200`
    ).all(since).map(r => ({ ts: r.ts, intensity: r.intensity, primary: r.primary || 'neutral' }))
  );

  const dreamCount = safe(() =>
    db.prepare(`SELECT COUNT(*) as c FROM agent_memories WHERE category = 'dream' AND created_at > ?`).get(since)?.c || 0, 0
  );

  const consciousnessProofs = safe(() =>
    db.prepare(
      `SELECT proofs_passed, proofs_total, verdict, created_at FROM consciousness_audits WHERE created_at > datetime(? / 1000, 'unixepoch') ORDER BY id DESC LIMIT 50`
    ).all(since).map(r => ({ ts: Date.parse(String(r.created_at).replace(' ', 'T') + 'Z'), passed: r.proofs_total > 0 && r.proofs_passed === r.proofs_total, proofCount: r.proofs_total, proofsPassed: r.proofs_passed, verdict: r.verdict }))
  );

  const chainRuns = safe(() =>
    db.prepare(
      `SELECT status, created_at as ts FROM chain_runs WHERE created_at > ? ORDER BY created_at ASC`
    ).all(since)
  );

  const daemonCycles = safe(() =>
    db.prepare(
      `SELECT type, duration_ms, created_at as ts FROM daemon_cycles WHERE created_at > ? ORDER BY created_at DESC LIMIT 50`
    ).all(since)
  );

  const memoryGrowth = safe(() =>
    db.prepare(
      `SELECT category, COUNT(*) as count, AVG(confidence) as avgConf FROM agent_memories GROUP BY category ORDER BY count DESC LIMIT 20`
    ).all()
  );

  const vertisoNamespaces = safe(() =>
    db.prepare(
      `SELECT namespace, COUNT(*) as count, AVG(importance) as avgImportance FROM vertiso_memories GROUP BY namespace ORDER BY count DESC LIMIT 15`
    ).all()
  );

  const verifierLoops = safe(() =>
    db.prepare(
      `SELECT status, iterations_used, created_at as ts FROM verification_loops WHERE created_at > ? ORDER BY created_at ASC`
    ).all(since)
  );

  const goalProposals = safe(() => {
    try {
      return db.prepare(
        `SELECT id, objective, priority, status, source, created_at as ts FROM goal_proposals ORDER BY created_at DESC LIMIT 20`
      ).all();
    } catch { return []; }
  });

  const reflections = safe(() =>
    db.prepare(
      `SELECT trigger, actions_taken, duration_ms, created_at as ts FROM reflections WHERE created_at > ? ORDER BY created_at DESC LIMIT 20`
    ).all(since)
  );

  const debates = safe(() =>
    db.prepare(
      `SELECT id, topic, verdict, confidence, duration_ms, created_at as ts FROM debates WHERE created_at > ? ORDER BY created_at DESC LIMIT 20`
    ).all(since)
  );

  const debateSuccessRate = debates.length > 0
    ? Math.round(debates.filter(d => d.confidence > 0.6).length / debates.length * 100)
    : null;

  // model_routing_log is written only by motor.js; the real routing is the model pool, recorded per call in card_ledger.
  const calls = safe(() => modelCalls({ hours: Math.min(24 * 30, days * 24), recent: 20 }), { hours: days * 24, byMachine: [], byCaller: [], recent: [] });
  const callTotal = calls.byMachine.reduce((a, m) => a + (m.calls || 0), 0);
  const callOk = calls.byMachine.reduce((a, m) => a + (m.ok || 0), 0);
  const routingSuccessRate = callTotal > 0 ? Math.round(callOk / callTotal * 100) : null;

  // Scorecard row: capability g-score, goal quality trend, open self-audit findings, dreams waiting.
  const gScore = (strategy) => safe(() => db.prepare(`SELECT g_score, brier, n, created_at FROM capability_runs WHERE status = 'completed' AND g_score IS NOT NULL AND strategy_mode = ? ORDER BY created_at DESC LIMIT 1`).get(strategy) || null, null);
  const scorecard = {
    gAuto: gScore('auto'), gDirect: gScore('direct'),
    findings: safe(() => db.prepare(`SELECT severity, COUNT(*) c FROM self_audit_findings WHERE resolved_at IS NULL GROUP BY severity`).all(), []),
    dreamsWaiting: safe(() => db.prepare(`SELECT COUNT(*) c FROM research_items WHERE source = 'dream' AND status = 'dream_new'`).get()?.c ?? 0, null),
  };
  const qTrend = safe(() => qualityTrend({ days }), null);

  const chainAllTime = safe(() => db.prepare(`SELECT status, COUNT(*) c FROM chain_runs GROUP BY status`).all(), []);

  const forgedAgents = safe(() =>
    db.prepare(`SELECT COUNT(*) as c FROM forged_agents`).get()?.c || 0, 0
  );

  const synthesizedWorkflows = safe(() =>
    db.prepare(`SELECT COUNT(*) as c FROM synthesized_workflows`).get()?.c || 0, 0
  );

  const chainSuccessRate = chainRuns.length > 0
    ? Math.round(chainRuns.filter(r => r.status === 'completed').length / chainRuns.length * 100)
    : null;

  const verifierSuccessRate = verifierLoops.length > 0
    ? Math.round(verifierLoops.filter(r => r.status === 'passed').length / verifierLoops.length * 100)
    : null;

  const consciousnessPassRate = consciousnessProofs.length > 0
    ? Math.round(consciousnessProofs.filter(p => p.passed).length / consciousnessProofs.length * 100)
    : null;

  res.json({
    period: { days, since },
    heart: { timeline: heartTimeline },
    dreams: { count: dreamCount },
    consciousness: { proofs: consciousnessProofs, passRate: consciousnessPassRate },
    chains: { runs: chainRuns, successRate: chainSuccessRate, n: chainRuns.length, allTime: chainAllTime },
    daemon: { cycles: daemonCycles },
    memory: { categories: memoryGrowth, vertisoNamespaces },
    verifier: { loops: verifierLoops, successRate: verifierSuccessRate },
    goals: { proposals: goalProposals },
    reflections: { recent: reflections },
    debates: { recent: debates, successRate: debateSuccessRate },
    modelRouting: { source: 'card_ledger (kind=model)', hours: calls.hours, total: callTotal, byMachine: calls.byMachine, byCaller: calls.byCaller, recent: calls.recent, successRate: routingSuccessRate },
    scorecard: { ...scorecard, qualityTrend: qTrend },
    perspective: safe(() => {
      const totalSessions = db.prepare('SELECT COUNT(*) as c FROM perspective_sessions').get()?.c || 0;
      const totalShifts = db.prepare('SELECT COUNT(*) as c FROM perspective_shifts').get()?.c || 0;
      const playbookSize = db.prepare('SELECT COUNT(*) as c FROM perspective_playbook').get()?.c || 0;
      const usage = db.prepare('SELECT to_perspective as p, COUNT(*) as c FROM perspective_shifts GROUP BY to_perspective ORDER BY c DESC').all();
      return { totalSessions, totalShifts, playbookSize, usage };
    }),
    evolution: { forgedAgents, synthesizedWorkflows },
  });
}
