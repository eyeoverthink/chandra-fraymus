import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { heart } from '../fraymus-tools.js';
import { createCommerceIntel } from './shared.js';
import {
  runContentCommercePipeline,
  runResearcher,
  runCreator,
  runReviewer,
  runCeoLogger,
  runShopifyPublish,
} from './pipeline.js';
import {
  runApparelPipeline,
  runTrendScout,
  runDesigner,
  runPrintifyPush,
  runShopifySync,
  runPricingEngine,
} from './apparel-pipeline.js';
import {
  runMysteryShopperPipeline,
  runShopperAgent,
  runUxAuditor,
  runPriceAnalyst,
} from './mystery-shopper.js';
import {
  runStoreFixerPipeline,
  runPageGenerator,
  runCollectionOrganizer,
  runDescriptionEnhancer,
  runPriceAdjuster,
} from './store-fixer.js';
import { installClaimsRoutes } from './claims-check.js';

const now = () => Date.now();

function safeParse(str, fallback) {
  try { return JSON.parse(str); } catch { return fallback; }
}

// Start-and-poll registry for the pipelines that take minutes (apparel, shopper, fixer). In memory on purpose: the
// pipelines write their own history rows; this only remembers launches, so a failure that happens before or instead of
// a row (a thrown error, a pipeline that returns status 'error') still shows up. A restart forgets it.
const jobs = new Map();
const MAX_JOBS = 30;

function startJob(pipeline, label, work) {
  const job = { id: randomUUID(), pipeline, label: String(label || pipeline).slice(0, 120), status: 'running', startedAt: now(), endedAt: null, runId: null, error: null, summary: null };
  jobs.set(job.id, job);
  while (jobs.size > MAX_JOBS) jobs.delete(jobs.keys().next().value);
  Promise.resolve().then(work).then(r => {
    job.endedAt = now();
    job.runId = r?.runId || null;
    if (r?.status === 'error') { job.status = 'error'; job.error = String(r.error || 'pipeline failed').slice(0, 500); console.error(`[commerce] ${pipeline} failed:`, job.error); }
    else { job.status = 'done'; job.summary = r?.summary || (r?.overallGrade ? { grade: r.overallGrade } : r?.productsCreated != null ? { products: r.productsCreated } : null); }
  }).catch(e => {
    job.endedAt = now(); job.status = 'error'; job.error = String(e?.message || e).slice(0, 500);
    console.error(`[commerce] ${pipeline} crashed:`, job.error);
  });
  return job;
}

// Accept an audit report as an object or as pasted JSON text; null when it is neither.
export function parseAuditReport(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    try { const o = JSON.parse(v); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; }
  }
  return null;
}

function latestAuditReport() {
  const r = db.prepare('SELECT * FROM mystery_shopper_runs ORDER BY created_at DESC LIMIT 1').get();
  if (!r) return null;
  return {
    runId: r.id, store_domain: r.store_domain, overall_store_grade: r.overall_grade,
    scores: safeParse(r.scores, {}), automated_fixes: safeParse(r.automated_fixes, []),
    manual_fixes: safeParse(r.manual_fixes, []), strategic: safeParse(r.strategic, []),
  };
}

export function installCommerceRoutes(app, { memoryBridge, runPipeline = runContentCommercePipeline, pipelines = {} } = {}) {
  const runApparel = pipelines.apparel || runApparelPipeline;
  const runShopper = pipelines.shopper || runMysteryShopperPipeline;
  const runFixer = pipelines.fixer || runStoreFixerPipeline;
  const intel = createCommerceIntel(memoryBridge, heart);
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  installClaimsRoutes(app);   // POST /api/commerce/claims-check (claims-check.js)

  // Run the full 5-stage pipeline
  // Four model calls in a row take minutes; a browser request held open that long is lost to any restart or dropped
  // connection, and the run used to be recorded only at stage 4 ("Failed to fetch", empty history — 2026-12-05).
  // Now the run is recorded at launch and the reply is immediate (202 + runId); `wait: true` keeps the old behaviour.
  app.post('/api/commerce/pipeline', route(async (req, res) => {
    const { topic, contentType, sources, autoPublish, wait, productSheet } = req.body || {};
    if (!topic || typeof topic !== 'string') return res.status(400).json({ error: 'topic required' });
    const runId = randomUUID();
    const go = () => runPipeline(
      { topic: topic.slice(0, 300), contentType: ['both', 'digital', 'physical'].includes(contentType) ? contentType : 'both', sources: sources || 'both' },
      { autoPublish: autoPublish !== false, intel, runId, productSheet: typeof productSheet === 'string' ? productSheet.slice(0, 200_000) : '' },
    );
    if (wait === true) return res.json(await go());
    go().then(r => { if (r.status === 'error') console.error('[commerce] pipeline failed:', r.error); })
      .catch(e => console.error('[commerce] pipeline crashed:', e.message));
    res.status(202).json({ runId, status: 'running', topic, message: 'Started: the run is in Run History and updates when each stage finishes.' });
  }));

  // Run individual stages
  app.post('/api/commerce/research', route(async (req, res) => {
    const result = await runResearcher(req.body);
    res.json(result);
  }));

  app.post('/api/commerce/create', route(async (req, res) => {
    const result = await runCreator(req.body);
    res.json(result);
  }));

  app.post('/api/commerce/review', route(async (req, res) => {
    const result = await runReviewer(req.body);
    res.json(result);
  }));

  app.post('/api/commerce/log', route(async (req, res) => {
    const result = await runCeoLogger(req.body);
    res.json(result);
  }));

  app.post('/api/commerce/publish', route(async (req, res) => {
    const result = await runShopifyPublish(req.body);
    res.json(result);
  }));

  // Pipeline run history
  app.get('/api/commerce/runs', route((_req, res) => {
    const runs = db.prepare(
      `SELECT id, topic, content_type, status, score, issues, created_at
       FROM commerce_pipeline_runs ORDER BY created_at DESC LIMIT 50`
    ).all();
    res.json({ runs: runs.map(r => ({ ...r, issues: safeParse(r.issues, []) })) });
  }));

  app.get('/api/commerce/runs/:id', route((req, res) => {
    const run = db.prepare('SELECT * FROM commerce_pipeline_runs WHERE id = ?').get(req.params.id);
    if (!run) return res.status(404).json({ error: 'Run not found' });
    res.json({
      ...run,
      issues: safeParse(run.issues, []),
      final_content: safeParse(run.final_content, {}),
      shopify_result: run.shopify_result ? safeParse(run.shopify_result, null) : null,
    });
  }));

  // ── Apparel Pipeline ────────────────────────────────────────────
  // What is set up, and the launches this server remembers (running ones included).
  app.get('/api/commerce/config', route((_req, res) => {
    res.json({
      shopify: !!(process.env.SHOPIFY_STORE_DOMAIN && process.env.SHOPIFY_ACCESS_TOKEN),
      printify: !!(process.env.PRINTIFY_ACCESS_TOKEN && process.env.PRINTIFY_SHOP_ID),
    });
  }));
  app.get('/api/commerce/jobs', route((_req, res) => res.json({ jobs: [...jobs.values()].reverse() })));

  // Start-and-poll: 202 + job; the run row appears in Run History and the panel refreshes it.
  app.post('/api/apparel/pipeline', route(async (req, res) => {
    const { niche, season, productTypes, wait } = req.body || {};
    const input = { niche: typeof niche === 'string' ? niche.slice(0, 200) : undefined, season: typeof season === 'string' ? season.slice(0, 100) : undefined, productTypes };
    if (wait === true) return res.json(await runApparel(input, { intel }));
    const job = startJob('apparel', input.niche || 'streetwear', () => runApparel(input, { intel }));
    res.status(202).json({ jobId: job.id, status: 'running', message: 'Started: the run is in Run History and updates when it finishes.' });
  }));

  app.post('/api/apparel/trends', route(async (req, res) => {
    res.json(await runTrendScout(req.body));
  }));

  app.post('/api/apparel/design', route(async (req, res) => {
    res.json(await runDesigner(req.body));
  }));

  app.post('/api/apparel/printify', route(async (req, res) => {
    res.json(await runPrintifyPush(req.body));
  }));

  app.post('/api/apparel/shopify-sync', route(async (req, res) => {
    res.json(await runShopifySync(req.body, req.body._designs || {}));
  }));

  app.post('/api/apparel/pricing', route(async (req, res) => {
    res.json(await runPricingEngine(req.body, req.body._designs || {}));
  }));

  app.get('/api/apparel/runs', route((_req, res) => {
    const runs = db.prepare(
      'SELECT * FROM apparel_pipeline_runs ORDER BY created_at DESC LIMIT 50'
    ).all();
    res.json({ runs: runs.map(r => ({ ...r, stages: safeParse(r.stages, {}) })) });
  }));

  // ── Mystery Shopper ─────────────────────────────────────────────
  app.post('/api/shopper/audit', route(async (req, res) => {
    const body = req.body || {};
    const autoApply = body.autoApply === true; // writes fixes to the live store: only an explicit true
    if (body.wait === true) return res.json(await runShopper(body, { autoApply, intel }));
    const job = startJob('shopper', body.storeUrl || process.env.SHOPIFY_STORE_DOMAIN || 'store audit', () => runShopper(body, { autoApply, intel }));
    res.status(202).json({ jobId: job.id, status: 'running', autoApply, message: 'Started: the audit is in Run History when it finishes.' });
  }));

  app.post('/api/shopper/browse', route(async (req, res) => {
    res.json(await runShopperAgent(req.body));
  }));

  app.post('/api/shopper/ux', route(async (req, res) => {
    res.json(await runUxAuditor(req.body));
  }));

  app.post('/api/shopper/pricing', route(async (req, res) => {
    res.json(await runPriceAnalyst(req.body));
  }));

  app.get('/api/shopper/runs', route((_req, res) => {
    const runs = db.prepare(
      'SELECT * FROM mystery_shopper_runs ORDER BY created_at DESC LIMIT 50'
    ).all();
    res.json({
      runs: runs.map(r => ({
        ...r,
        scores: safeParse(r.scores, {}),
        automated_fixes: safeParse(r.automated_fixes, []),
        manual_fixes: safeParse(r.manual_fixes, []),
        strategic: safeParse(r.strategic, []),
      })),
    });
  }));

  // ── Store Fixer ─────────────────────────────────────────────────
  app.post('/api/fixer/pipeline', route(async (req, res) => {
    const body = req.body || {};
    // Draft unless the caller says draft:false — pages and collections are created unpublished, a person publishes them.
    const draft = body.draft !== false;
    let report = body.useLatestAudit === true ? latestAuditReport() : parseAuditReport(body.auditReport);
    if (!report && body.auditReport === undefined && body.useLatestAudit !== true) report = parseAuditReport(body);
    if (!report) return res.status(400).json({ error: body.useLatestAudit === true ? 'No Mystery Shopper audit exists yet: run one first.' : 'Audit report must be a JSON object (paste the JSON or use the latest audit).' });
    if (body.wait === true) return res.json(await runFixer(report, { draft, intel }));
    const job = startJob('fixer', `${draft ? 'draft' : 'LIVE'} fix from audit ${String(report.runId || 'manual').slice(0, 8)}`, () => runFixer(report, { draft, intel }));
    res.status(202).json({ jobId: job.id, status: 'running', draft, message: draft ? 'Started in draft mode: nothing is published.' : 'Started: changes go to the live store.' });
  }));
  app.get('/api/fixer/latest-audit', route((_req, res) => {
    const r = latestAuditReport();
    if (!r) return res.status(404).json({ error: 'No Mystery Shopper audit exists yet.' });
    res.json(r);
  }));

  app.post('/api/fixer/pages', route(async (req, res) => {
    res.json(await runPageGenerator(req.body));
  }));

  app.post('/api/fixer/collections', route(async (req, res) => {
    res.json(await runCollectionOrganizer(req.body));
  }));

  app.post('/api/fixer/descriptions', route(async (req, res) => {
    res.json(await runDescriptionEnhancer(req.body));
  }));

  app.post('/api/fixer/prices', route(async (req, res) => {
    res.json(await runPriceAdjuster(req.body));
  }));

  app.get('/api/fixer/runs', route((_req, res) => {
    const runs = db.prepare(
      'SELECT * FROM store_fixer_runs ORDER BY created_at DESC LIMIT 50'
    ).all();
    res.json({ runs });
  }));
}
