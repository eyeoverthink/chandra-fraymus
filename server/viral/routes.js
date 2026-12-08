// /api/viral/*: the radar's topics, the drafts it wrote and its settings. Reads are 'read' scope; every write under
// /api/viral is 'admin' (ADMIN_API_ROUTES in server/mcp/auth.js). There is no posting route: plan 1 never posts.
import { getViralSettings, saveViralSettings, sourceStatus } from './store.js';
import { DEFAULT_SETTINGS, DEFAULT_SOURCES } from './radar.js';
import { outbox as liveOutbox } from '../distribution/scheduler.js';
import { installPackRoutes } from './release-pack.js';

export const TRIGGER_KINDS = Object.freeze(['keyword', 'account', 'competitor', 'subreddit', 'feed']);
const MAX_TRIGGERS = 50;
const bad = msg => Object.assign(new Error(msg), { status: 400 });
const text = (v, name, max) => {
  if (typeof v !== 'string') throw bad(`${name} must be text`);
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (s.length > max) throw bad(`${name} is longer than ${max} characters`);
  return s;
};

/** Check a settings write; fields left out keep their current value. */
export function cleanSettings(body, current = DEFAULT_SETTINGS) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('send a JSON object');
  const out = { ...DEFAULT_SETTINGS, ...current };
  if ('niche' in body) out.niche = text(body.niche, 'niche', 200);
  if ('voice' in body) out.voice = text(body.voice, 'voice', 500);
  // the song-release job the radar's packs play (R7, Vanta gap 3); '' clears it
  if ('release' in body) {
    const r = body.release == null ? '' : text(body.release, 'release', 60);
    if (r && !/^make-[\w-]{4,40}$/.test(r)) throw bad('release must be a song-release job id (make-...) or empty');
    out.release = r;
  }
  if ('threshold' in body) {
    const n = Number(body.threshold);
    if (typeof body.threshold === 'boolean' || body.threshold === null || body.threshold === '' || !Number.isFinite(n) || n < 0 || n > 100) throw bad('threshold must be a number from 0 to 100');
    out.threshold = n;
  }
  if ('triggers' in body) {
    if (!Array.isArray(body.triggers)) throw bad('triggers must be a list');
    if (body.triggers.length > MAX_TRIGGERS) throw bad(`at most ${MAX_TRIGGERS} triggers`);
    out.triggers = body.triggers.map((t, i) => {
      if (!t || typeof t !== 'object') throw bad(`trigger ${i + 1} must be { kind, value }`);
      const kind = String(t.kind ?? t.type ?? '').toLowerCase();
      if (!TRIGGER_KINDS.includes(kind)) throw bad(`trigger ${i + 1}: kind must be one of ${TRIGGER_KINDS.join(', ')}`);
      const value = text(t.value, `trigger ${i + 1} value`, 300);
      if (!value) throw bad(`trigger ${i + 1} has no value`);
      if (kind === 'feed') { let u; try { u = new URL(value); } catch { u = null; } if (!u || !/^https?:$/.test(u.protocol)) throw bad(`trigger ${i + 1}: a feed is an http(s) address`); }
      return { kind, value };
    });
  }
  return out;
}

export function installViralRoutes(app, { getRadar = () => null, enabled = () => false, outbox = liveOutbox, packDeps = {} } = {}) {
  // trend packs on a client's song, on request (release-pack.js): POST/GET /api/viral/packs
  const packs = installPackRoutes(app, { deps: packDeps });
  app.get('/api/viral/radar', (_req, res) => {
    const r = getRadar();
    const view = r ? r.view() : { lastCycle: null, topics: [], sources: [], queue: null };
    res.json({ enabled: !!enabled(), ...view, sourceStatus: DEFAULT_SOURCES.map(s => sourceStatus(s.SOURCE_NAME) || { source: s.SOURCE_NAME, status: 'never run' }) });
  });
  app.get('/api/viral/drafts', (req, res) => {
    res.json({ drafts: outbox().listAuto({ limit: req.query.limit }), note: 'Drafts only. Nothing is posted by the Viral Engine.' });
  });
  app.get('/api/viral/settings', (_req, res) => res.json({ ...DEFAULT_SETTINGS, ...(getViralSettings() || {}) }));
  app.post('/api/viral/settings', (req, res, next) => {
    try { res.json(saveViralSettings(cleanSettings(req.body, { ...DEFAULT_SETTINGS, ...(getViralSettings() || {}) }))); }
    catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); next(e); }
  });
  return { packs };
}
