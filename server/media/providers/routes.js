/** HTTP routes for media providers and media jobs. */
import './adapters/index.js';
import { CAPABILITIES, listProviders } from './registry.js';
import { getJob, listJobs, cancelJob } from './jobs.js';
import { startStep } from './run.js';

const ID_RE = /^mj_[0-9a-f]{12}$/;

/** What a client may see of a job (no paths: inputs keep file names, outputs keep shelf names and URLs). */
export const publicJob = j => j && ({ id: j.id, capability: j.capability, providerId: j.providerId, status: j.status, progress: j.progress, stage: j.stage, input: j.input, output: j.output, error: j.error, parentId: j.parentId, timelineClipId: j.timelineClipId, createdAt: j.createdAt, updatedAt: j.updatedAt });

export function sendStepError(res, e) {
  if (e.code === 'no_provider') return res.status(409).json({ error: e.message, ready: e.ready || [] });
  if (['bad_input', 'bad_file', 'use_inpaint', 'mask_size', 'mask_empty'].includes(e.code)) return res.status(400).json({ error: e.message });
  console.error('[media-providers]', e.message);
  return res.status(500).json({ error: 'the media step could not start' });
}

export function installMediaProviderRoutes(app) {
  app.get('/api/media/providers', async (req, res) => {
    const cap = req.query.capability ? String(req.query.capability) : null;
    if (cap && !CAPABILITIES.includes(cap)) return res.status(400).json({ error: `capability must be one of ${CAPABILITIES.join(', ')}` });
    try { res.json({ providers: await listProviders(cap) }); }
    catch (e) { res.status(500).json({ error: 'provider list failed' }); }
  });

  app.post('/api/media/jobs', async (req, res) => {
    const { capability, providerId, input } = req.body || {};
    try { res.status(202).json(await startStep({ capability: String(capability || ''), providerId: providerId ? String(providerId) : undefined, input: input || {} })); }
    catch (e) { sendStepError(res, e); }
  });

  app.get('/api/media/jobs', (req, res) => {
    const ids = String(req.query.ids || '').split(',').map(s => s.trim()).filter(s => ID_RE.test(s)).slice(0, 50);
    res.json({ jobs: listJobs(ids).map(publicJob) });
  });

  app.get('/api/media/jobs/:id', (req, res) => {
    const j = ID_RE.test(req.params.id) ? getJob(req.params.id) : null;
    if (!j) return res.status(404).json({ error: 'no such job' });
    res.json({ job: publicJob(j) });
  });

  app.post('/api/media/jobs/:id/cancel', (req, res) => {
    const j = ID_RE.test(req.params.id) ? getJob(req.params.id) : null;
    if (!j) return res.status(404).json({ error: 'no such job' });
    res.json({ cancelled: cancelJob(j.id) });
  });
}
