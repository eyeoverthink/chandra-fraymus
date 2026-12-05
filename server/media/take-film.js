/**
 * A camera take (the JSON a walkable city's "Save take" button downloads) → a film, in one call.
 * Why (2026-12-05): Vaughn recorded a take in Union Square, attached it on the home screen and asked for a video;
 * the agent read it as "a complex data structure" and summarised the numbers, because nothing told it what a take is
 * and the two steps (render the take's colour/clay/depth passes, then repaint them with Wan Fun Control) were two
 * routes no agent was given. Now: attachments recognise a take, this tool does both steps, and the still seconds at
 * the start and end of a take (before the walker moved and after they stopped) are trimmed off.
 */
import { readFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { checkTake, startTakeRender, getTakeJob } from './take-render.js';
import { startFromTake, lookJob } from './looks/index.js';

const MAX_FILM_SECONDS = 30;
const jobs = new Map();

/** Is this parsed JSON a Chandra take? */
export const isTake = o => !!o && typeof o === 'object' && o.kind === 'chandra-take' && Array.isArray(o.frames);

/** The site a take was recorded in, from its `page` ("/sites/union-square-cb5c13/" → "union-square-cb5c13"). */
export const takeSite = take => (String(take?.page || '').match(/^\/?sites\/([a-z0-9][a-z0-9-]{0,80})\/?$/) || [])[1] || null;

/**
 * The part of a take where the camera moves: from half a second before the first change of position or direction to
 * half a second after the last. Returns {start, seconds} in take time (seconds from its first sample).
 */
export function activeSpan(take, { pad = 0.5, eps = 1e-3 } = {}) {
  const F = take.frames, t0 = F[0][0];
  const moved = (a, b) => [1, 2, 3, 4, 5].some(k => Math.abs(a[k] - b[k]) > eps);
  let first = -1, last = -1;
  for (let i = 1; i < F.length; i++) if (moved(F[i], F[i - 1])) { if (first < 0) first = i - 1; last = i; }
  const end = F[F.length - 1][0] - t0;
  if (first < 0) return { start: 0, seconds: Math.min(end, 5), still: true };
  const start = Math.max(0, F[first][0] - t0 - pad), stop = Math.min(end, F[last][0] - t0 + pad);
  return { start: +start.toFixed(2), seconds: +(stop - start).toFixed(2), still: false };
}

function readTake({ attachment, take }) {
  if (take) return typeof take === 'string' ? JSON.parse(take) : take;
  const row = db.prepare(`SELECT name, path FROM fraymus_os_attachments WHERE id = ?`).get(String(attachment || ''));
  if (!row || !existsSync(row.path)) throw Object.assign(new Error(`no attachment "${attachment}"`), { status: 404 });
  let o; try { o = JSON.parse(readFileSync(row.path, 'utf8')); } catch (_) { throw Object.assign(new Error(`${row.name} is not JSON`), { status: 400 }); }
  return o;
}

const view = j => j && { id: j.id, status: j.status, stage: j.stage, site: j.site, span: j.span, render: j.renderId, film: j.filmId, result: j.result, error: j.error, createdAt: j.createdAt };
export const takeFilmJob = id => view(jobs.get(id));

/** Render a take's passes, then film them. Returns at once with a job id. */
export function startTakeFilm({ attachment = null, take = null, prompt, site = null, start = null, seconds = null, format = '16:9', series = null, cast = null, look = null, source = 'api' }) {
  const t = readTake({ attachment, take });
  if (!isTake(t)) throw Object.assign(new Error('this is not a Chandra camera take (its "kind" is not "chandra-take")'), { status: 400 });
  const checked = checkTake(t);
  if (checked.error) throw Object.assign(new Error(checked.error), { status: 400 });
  const slug = site || takeSite(t);
  if (!slug) throw Object.assign(new Error('the take does not say which world it was recorded in (no "page"); pass site'), { status: 400 });
  const what = String(prompt || '').trim();
  if (what.length < 3) throw Object.assign(new Error('say what the film should look like (prompt): the place, the light, the style'), { status: 400 });
  const span = activeSpan(checked.take);
  const from = start != null ? Math.max(0, Number(start) || 0) : span.start;
  const secs = Math.max(1, Math.min(MAX_FILM_SECONDS, Number(seconds) || span.seconds));
  const render = startTakeRender({ site: slug, take: t, aspect: format, passes: ['color', 'clay', 'depth'], source });
  const job = { id: `takefilm-${randomUUID().slice(0, 8)}`, status: 'running', stage: 'rendering the take (colour, clay, depth)', site: slug, span: { start: from, seconds: +secs.toFixed(2), trimmedStill: start == null && !span.still }, renderId: render.id, filmId: null, result: null, error: null, createdAt: Date.now() };
  jobs.set(job.id, job);
  while (jobs.size > 100) jobs.delete(jobs.keys().next().value);
  (async () => {
    for (;;) {
      const r = getTakeJob(render.id);
      if (!r) throw new Error('the take render was lost (server restarted?)');
      if (r.status === 'error') throw new Error(`the take could not be rendered: ${r.error}`);
      if (r.status === 'completed') break;
      job.stage = `rendering the take: ${Math.round((r.progress || 0) * 100)}%`;
      await new Promise(res => setTimeout(res, 2000));
    }
    job.stage = 'filming the take (Wan Fun Control on fraymus-home)';
    const film = startFromTake({ take: render.id, prompt: what, start: from, seconds: secs, format, series, cast, look, source });
    job.filmId = film.id;
    for (;;) {
      const f = lookJob(film.id);
      if (!f) throw new Error('the film job was lost (server restarted?)');
      if (f.status === 'error') throw new Error(f.error);
      if (f.status === 'done') { job.result = f.result; break; }
      job.stage = `filming: ${f.stage}`;
      await new Promise(res => setTimeout(res, 3000));
    }
    job.status = 'done'; job.stage = 'done';
  })().catch(e => { job.status = 'error'; job.error = String(e.message).slice(0, 400); });
  return view(job);
}

export function createTakeFilmTools() {
  return [
    { name: 'world.film_take', group: 'studio', risk: 'safe', ownsReply: true,
      description: 'Make a video from a camera take: a .json file recorded with the R key in a walkable world or city (its "kind" is "chandra-take"). Give the attachment id and what the film should look like. Chandra replays the take in its world (colour, clay and depth passes), trims the still seconds at the start and end, then repaints it with Wan 2.2 Fun Control on fraymus-home so the film follows the take\'s camera path. Takes 5–25 minutes. Returns a job id.',
      parameters: { type: 'object', properties: {
        attachment: { type: 'string', maxLength: 64, description: 'The attachment id of the take .json' },
        prompt: { type: 'string', minLength: 3, maxLength: 600, description: 'What the film should look like: place, light, weather, style (e.g. "realistic San Francisco street at dusk, rain, cinematic")' },
        seconds: { type: 'integer', minimum: 1, maximum: 30, description: 'Only if the person asked for a length; otherwise the moving part of the take is used' },
        format: { type: 'string', enum: ['16:9', '9:16', '1:1'] },
        series: { type: 'string', maxLength: 60, description: 'A series bible id, if the person named one' },
      }, required: ['attachment', 'prompt'], additionalProperties: false },
      execute: async ({ args }) => {
        const j = startTakeFilm({ ...args, source: 'agent' });
        return { ...j, replyToUser: `Making a film from your camera take in /sites/${j.site}/: ${j.span.seconds} s from ${j.span.start} s into the take${j.span.trimmedStill ? ' (the still moments at the start and end are left out)' : ''}. First the take is replayed in the world, then repainted on fraymus-home; this takes 5–25 minutes. It is not finished yet — job ${j.id}.` };
      } },
    { name: 'world.film_take_status', group: 'studio', risk: 'safe',
      description: 'Progress and result of a film made from a camera take (world.film_take).',
      parameters: { type: 'object', properties: { id: { type: 'string', maxLength: 40 } }, required: ['id'], additionalProperties: false },
      execute: async ({ args }) => { const j = takeFilmJob(args.id); if (!j) throw new Error('no such job (jobs are kept until a restart)'); return j; } },
  ];
}

export function installTakeFilmRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message }) : next(e)));
  app.post('/api/worlds/takes/film', route((req, res) => res.status(202).json(startTakeFilm(req.body || {}))));
  app.get('/api/worlds/takes/film/:id', route((req, res) => { const j = takeFilmJob(req.params.id); if (!j) return res.status(404).json({ error: 'no such job' }); res.json(j); }));
}
