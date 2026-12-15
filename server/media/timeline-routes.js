/** HTTP routes for clip timelines. */
import { createTimeline, listTimelines, getTimeline, updateTimeline, deleteTimeline, addClip, updateClip, deleteClip, reorderClips, generateClip, getClip } from './timeline.js';
import { renderTimeline, thumbnailFor } from './timeline-render.js';

const TL = /^tl_[0-9a-f]{10}$/, TC = /^tc_[0-9a-f]{10}$/;

function fail(res, e) {
  if (e.code === 'not_found') return res.status(404).json({ error: e.message });
  if (e.code === 'clips_missing') return res.status(409).json({ error: e.message, clips: e.clips });
  if (e.code === 'no_provider') return res.status(409).json({ error: e.message, ready: e.ready || [] });
  if (['bad_input', 'bad_file', 'bad_order', 'use_inpaint'].includes(e.code)) return res.status(400).json({ error: e.message });
  console.error('[timeline]', e.message);
  return res.status(500).json({ error: 'the timeline action failed' });
}

const guard = (re, param) => (req, res, next) => (re.test(req.params[param]) ? next() : res.status(404).json({ error: 'not found' }));

export function installTimelineRoutes(app) {
  app.get('/api/timelines', (_req, res) => res.json({ timelines: listTimelines() }));
  app.post('/api/timelines', (req, res) => { try { res.status(201).json({ timeline: { ...createTimeline(req.body || {}), clips: [] } }); } catch (e) { fail(res, e); } });

  app.get('/api/timelines/:id', guard(TL, 'id'), (req, res) => {
    const t = getTimeline(req.params.id);
    return t ? res.json({ timeline: t }) : res.status(404).json({ error: 'no such timeline' });
  });
  app.patch('/api/timelines/:id', guard(TL, 'id'), (req, res) => { try { res.json({ timeline: updateTimeline(req.params.id, req.body || {}) }); } catch (e) { fail(res, e); } });
  app.delete('/api/timelines/:id', guard(TL, 'id'), (req, res) => res.json({ deleted: deleteTimeline(req.params.id) }));

  app.post('/api/timelines/:id/clips', guard(TL, 'id'), (req, res) => { try { res.status(201).json({ clip: addClip(req.params.id, req.body || {}) }); } catch (e) { fail(res, e); } });
  app.post('/api/timelines/:id/clips/reorder', guard(TL, 'id'), (req, res) => { try { res.json({ timeline: reorderClips(req.params.id, req.body?.order) }); } catch (e) { fail(res, e); } });
  app.post('/api/timelines/:id/render', guard(TL, 'id'), async (req, res) => { try { res.status(202).json(await renderTimeline(req.params.id)); } catch (e) { fail(res, e); } });

  app.patch('/api/timeline-clips/:id', guard(TC, 'id'), (req, res) => { try { res.json({ clip: updateClip(req.params.id, req.body || {}) }); } catch (e) { fail(res, e); } });
  app.delete('/api/timeline-clips/:id', guard(TC, 'id'), (req, res) => res.json({ deleted: deleteClip(req.params.id) }));
  app.post('/api/timeline-clips/:id/generate', guard(TC, 'id'), async (req, res) => { try { res.status(202).json(await generateClip(req.params.id)); } catch (e) { fail(res, e); } });
  app.get('/api/timeline-clips/:id/thumb', guard(TC, 'id'), async (req, res) => {
    const c = getClip(req.params.id);
    if (!c?.file) return res.status(404).json({ error: 'no video yet' });
    try { res.type('image/jpeg').sendFile(await thumbnailFor(c.file)); } catch { res.status(404).json({ error: 'no thumbnail' }); }
  });
}
