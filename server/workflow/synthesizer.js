import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { chatOllama } from '../commerce/shared.js';
import { topoSort, validateWorkflow } from './engine.js';
import { publish } from '../fleet/bus.js';
import { tunable } from '../intelligence/tunables.js';
import { SAFE_NODES, classifyNodes, migrateTrials } from './trials.js';

const now = () => Date.now();

const NODE_CATALOG = [
  { type: 'llm', desc: 'General LLM text generation via Ollama' },
  { type: 'image_gen', desc: 'Generate images via FLUX.1 (local)' },
  { type: 'bg_remove', desc: 'Remove background from images (BiRefNet)' },
  { type: 'upscale', desc: 'Upscale images (Real-ESRGAN or Sharp Lanczos fallback)' },
  { type: 'image_resize', desc: 'Resize image to specific dimensions (Sharp)' },
  { type: 'image_crop', desc: 'Crop region from image (Sharp)' },
  { type: 'image_convert', desc: 'Convert image format: png/jpeg/webp/avif (Sharp)' },
  { type: 'image_effects', desc: 'Apply effects: blur, sharpen, grayscale, rotate, flip (Sharp)' },
  { type: 'image_watermark', desc: 'Add text watermark overlay to image (Sharp)' },
  { type: 'image_thumbnail', desc: 'Generate square thumbnail from image (Sharp)' },
  { type: 'video_trim', desc: 'Trim video to start/end timestamps (ffmpeg)' },
  { type: 'video_resize', desc: 'Resize/scale video to new dimensions (ffmpeg)' },
  { type: 'video_convert', desc: 'Convert video format: mp4/webm/mkv (ffmpeg)' },
  { type: 'video_thumbnail', desc: 'Extract frame from video as image (ffmpeg)' },
  { type: 'video_gif', desc: 'Convert video clip to animated GIF (ffmpeg)' },
  { type: 'tts_speak', desc: 'Convert text to speech audio (edge-tts/Piper/SAPI)' },
  { type: 'stt_transcribe', desc: 'Transcribe audio to text (faster-whisper/SAPI SR)' },
  { type: 'ocr_recognize', desc: 'Extract text from image via Windows Media OCR (PNG/JPEG)' },
  { type: 'preview', desc: 'Render HTML preview from text' },
  { type: 'code', desc: 'Execute code in sandbox' },
  { type: 'web_search', desc: 'Search the web via DuckDuckGo' },
  { type: 'fraymus_tool', desc: 'Run a FRAYMUS intelligence tool' },
  { type: 'researcher', desc: 'Commerce: research a topic for product content' },
  { type: 'copywriter', desc: 'Commerce: write product copy from research' },
  { type: 'reviewer', desc: 'Commerce: review and score product content' },
  { type: 'ceo_logger', desc: 'Commerce: log pipeline decision for CEO review' },
  { type: 'shopify_publish', desc: 'Commerce: publish product to Shopify' },
  { type: 'trend_scout', desc: 'Apparel: scout fashion trends for a niche' },
  { type: 'apparel_designer', desc: 'Apparel: design product from trend data' },
  { type: 'printify_push', desc: 'Apparel: push design to Printify' },
  { type: 'shopify_sync', desc: 'Apparel: sync Printify product to Shopify' },
  { type: 'pricing_engine', desc: 'Apparel: set pricing strategy' },
  { type: 'mystery_shopper', desc: 'Audit: run mystery shopper on Shopify store' },
  { type: 'ux_auditor', desc: 'Audit: audit UX of store pages' },
  { type: 'price_analyst', desc: 'Audit: analyze store pricing competitiveness' },
  { type: 'shopper_report', desc: 'Audit: generate shopper report with fixes' },
  { type: 'page_generator', desc: 'Fixer: generate store pages' },
  { type: 'collection_organizer', desc: 'Fixer: organize collections' },
  { type: 'description_enhancer', desc: 'Fixer: enhance product descriptions' },
  { type: 'price_adjuster', desc: 'Fixer: adjust pricing' },
  { type: 'shopify_applier', desc: 'Fixer: apply bulk changes to Shopify' },
  { type: 'heart_feel', desc: 'Intelligence: analyze emotional content' },
  { type: 'dream', desc: 'Intelligence: generate a signed dream' },
  { type: 'consciousness_prove', desc: 'Intelligence: run consciousness proofs' },
  { type: 'cognition', desc: 'Intelligence: two-speed cognition pipeline' },
  { type: 'memory_recall', desc: 'Intelligence: recall from Vertiso memory' },
  { type: 'intelligence_cycle', desc: 'Intelligence: full cycle (heart+cognition+consciousness+dream)' },
  // Creative core (2026-12-07 catalog refresh) — studio / make / looks / world / app
  { type: 'studio_create', desc: 'Studio/Make: start a checked film, still, or page from a plain-language request (POST /api/studio/create)' },
  { type: 'studio_status', desc: 'Studio/Make: list recent creation jobs or one job by id (GET /api/studio/create)' },
  { type: 'make_chain', desc: 'Make chain: run a checked multi-maker chain (POST /api/make-chains/run)' },
  { type: 'looks_generate', desc: 'Looks: paint a still on fraymus-home from a prompt (POST /api/looks/generate)' },
  { type: 'looks_convert', desc: 'Looks: restyle a picture or clip (POST /api/looks/convert)' },
  { type: 'looks_status', desc: 'Looks: list looks, recipes, and recent jobs (GET /api/looks)' },
  { type: 'world_create', desc: 'World: start a walkable 3D map/page from a place or brief (POST /api/worlds)' },
  { type: 'world_status', desc: 'World: list recent worlds or one by id (GET /api/worlds)' },
  { type: 'app_propose', desc: 'App builder: propose a milestone build plan from a written spec (POST /api/agent/apps) — does not write files until approved' },
  { type: 'creative_brief', desc: 'Creation pipeline: LLM creative brief from a topic' },
  { type: 'script_writer', desc: 'Creation pipeline: script/shot list from a brief' },
  { type: 'music_generate', desc: 'Music: generate a soundtrack/song package from a topic' },
];

const VALID_TYPES = new Set(NODE_CATALOG.map(n => n.type));

const SYNTH_PROMPT = `You are a workflow architect. Given a goal, design a visual workflow (DAG) by selecting from available node types and wiring them together.

Available node types:
${NODE_CATALOG.map(n => `- ${n.type}: ${n.desc}`).join('\n')}

Rules:
- Each node needs: id (unique string like "n1", "n2"), type (from the list above), data (object with config, at minimum {label: "short description"})
- Edges connect source node to target node: {source: "n1", target: "n2"}
- The workflow must be a valid DAG (no cycles)
- Use 2-8 nodes. Keep it focused.
- name: a short descriptive name for this workflow

Output ONLY valid JSON: {"name": "...", "nodes": [...], "edges": [...]}
No markdown fences, no explanation.`;

function parseSynthResponse(text) {
  const cleaned = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('No JSON object found in LLM response');
  return JSON.parse(cleaned.slice(start, end + 1));
}

function validateSynthesized(wf) {
  if (!wf.name || typeof wf.name !== 'string') throw new Error('Missing workflow name');
  if (!Array.isArray(wf.nodes) || wf.nodes.length < 1) throw new Error('Need at least 1 node');
  if (wf.nodes.length > 50) throw new Error('Too many nodes (max 50)');
  if (!Array.isArray(wf.edges)) wf.edges = [];

  for (const node of wf.nodes) {
    if (!node.id || !node.type) throw new Error(`Node missing id or type: ${JSON.stringify(node)}`);
    if (!VALID_TYPES.has(node.type)) throw new Error(`Unknown node type: ${node.type}`);
    if (!node.data) node.data = { label: node.type };
  }

  validateWorkflow(wf.nodes, wf.edges);
  return wf;
}

// Producer-without-consumer guard (self-audit, 2026-11-09): 195 workflows synthesized in
// 7 days, 0 ever ran. Synthesis is only worth its model call if the last few products were
// used. Autonomous callers are refused while maxUnrun() recent synthesized
// workflows have never had a workflow_run; `force` (an operator / API call) bypasses.
const DEFAULT_MAX_UNRUN = Math.max(1, parseInt(process.env.SYNTH_MAX_UNRUN, 10) || 3);
const maxUnrun = () => Math.max(1, Math.round(tunable('synth.max_unrun', DEFAULT_MAX_UNRUN))); // Phase Y: live tunable
export function checkSynthesisAllowed() {
  try {
    migrateTrials();
    // waiting = not yet run and not yet triaged or trialled (workflow/trials.js is the consumer since 2026-11-13)
    const unrun = db.prepare(
      `SELECT COUNT(*) AS c FROM synthesized_workflows sw
       WHERE sw.created_at > ? AND NOT EXISTS (SELECT 1 FROM workflow_runs r WHERE r.workflow_id = sw.workflow_id)
         AND COALESCE(sw.trial_status, 'untriaged') IN ('untriaged', 'queued', 'running')`
    ).get(now() - 7 * 86400_000)?.c || 0;
    if (unrun >= maxUnrun()) return { allowed: false, reason: 'unconsumed_backlog', unrun, max: maxUnrun() };
    return { allowed: true, unrun, max: maxUnrun() };
  } catch (e) { return { allowed: true, error: e.message }; }
}

export async function synthesizeWorkflow(goal, { constraints, synthesizedBy = 'system', force = false } = {}) {
  if (!goal || typeof goal !== 'string') throw new Error('goal is required');
  if (!force) {
    const check = checkSynthesisAllowed();
    if (!check.allowed) {
      try { publish('system', 'system.evolution', JSON.stringify({ action: 'workflow_synthesis_refused', reason: check.reason, unrun: check.unrun, goal: goal.slice(0, 160), synthesizedBy })); } catch (_) {}
      return { synthesized: false, reason: check.reason, unrun: check.unrun, max: check.max, note: `${check.unrun} synthesized workflows from the last 7 days have never run; run or delete some before synthesizing more (force:true bypasses)` };
    }
  }

  // autonomous synthesis may only use steps the trial runner can run unattended (no store, code, GPU or commerce records)
  const safeOnly = !force ? `\n\nUse only these node types: ${[...SAFE_NODES].join(', ')}.` : '';
  const prompt = (constraints ? `Goal: ${goal}\n\nConstraints: ${constraints}` : `Goal: ${goal}`) + safeOnly;

  const response = await chatOllama([
    { role: 'system', content: SYNTH_PROMPT },
    { role: 'user', content: prompt },
  ], { priority: 'synthesize', label: `synthesize:${synthesizedBy}` });

  const wf = validateSynthesized(parseSynthResponse(response));
  if (!force) {
    const c = classifyNodes(wf.nodes);
    if (!c.safe) {
      try { publish('system', 'system.evolution', JSON.stringify({ action: 'workflow_synthesis_refused', reason: 'unsafe_steps', steps: c.reasons, goal: goal.slice(0, 160), synthesizedBy })); } catch (_) {}
      return { synthesized: false, reason: 'unsafe_steps', steps: c.reasons, note: 'autonomous workflows may only use steps that are safe to run unattended' };
    }
  }

  const id = randomUUID();
  const t = now();
  db.prepare(
    `INSERT INTO workflows (id, user_id, name, nodes, edges, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id, 'local', wf.name, JSON.stringify(wf.nodes), JSON.stringify(wf.edges), t, t);

  db.prepare(
    `INSERT INTO synthesized_workflows (workflow_id, synthesized_by, goal, node_count, created_at) VALUES (?, ?, ?, ?, ?)`
  ).run(id, synthesizedBy, goal, wf.nodes.length, t);

  try {
    publish('system', 'system.evolution', JSON.stringify({
      action: 'workflow_synthesized',
      workflowId: id,
      name: wf.name,
      nodeCount: wf.nodes.length,
      goal,
      synthesizedBy,
      at: t,
    }));
  } catch (_) {}

  return {
    synthesized: true,
    workflow: { id, name: wf.name, nodeCount: wf.nodes.length, nodes: wf.nodes, edges: wf.edges },
  };
}

export function listSynthesizedWorkflows() {
  return db.prepare(
    `SELECT sw.*, w.name as workflow_name FROM synthesized_workflows sw
     LEFT JOIN workflows w ON sw.workflow_id = w.id
     ORDER BY sw.created_at DESC`
  ).all();
}

export function installSynthesisRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

  app.post('/api/workflows/synthesize', route(async (req, res) => {
    const { goal, constraints } = req.body;
    if (!goal) return res.status(400).json({ error: 'goal required' });
    const result = await synthesizeWorkflow(goal, { constraints, synthesizedBy: 'api', force: req.body?.force !== false }); // operators are not throttled unless they ask to be
    res.status(result.synthesized ? 201 : 409).json(result);
  }));

  app.get('/api/workflows/synthesized', route((_req, res) => {
    res.json({ synthesized: listSynthesizedWorkflows() });
  }));
}

export { NODE_CATALOG, VALID_TYPES };
