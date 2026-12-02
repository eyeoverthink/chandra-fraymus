/**
 * Kolibri lessons → films: Project NOMAD's Kolibri (Khan Academy and other Learning Equality channels) read over HTTP
 * on the tailnet, and a lesson turned into a flat explainer whose FACTS are the lesson's own teacher-written text.
 *
 * NOMAD runs Kolibri 0.19 on fraymus-home (`nomad_kolibri_2`, published at http://fraymus-home:8310). On 2026-12-01
 * only the channel METADATA was imported (`kolibri manage importchannel network <id>`, 120 MB for Khan Academy
 * English – US, against 67.8 GB with every video): the outline, titles and descriptions are what a film premise needs.
 * Kolibri's content API hides nodes whose files are not on the device; `no_available_filtering=true` shows the whole
 * outline, and it answers without a login.
 *
 * A "lesson" is a topic: its leaves (videos, articles) carry short factual descriptions. Practice sets are skipped —
 * their descriptions are boilerplate ("Check your understanding … practice questions"). A unit (a topic of topics) is
 * read one level deeper. Only GET requests, only to a private or tailnet host.
 *
 * Config: KOLIBRI_URL (http://fraymus-home:8310). Tools: kolibri.lesson_search, kolibri.lesson_read,
 * kolibri.lesson_film. Routes under /api/kolibri.
 */
import { lookup } from 'node:dns/promises';
import { classifyHost } from '../fraymus-os/registry.js';
import { pool } from './kiwix-http.js';
import { createFromRequest } from './make.js';

const clip = (s, n) => String(s ?? '').slice(0, n);
const cap = (v, d, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const TIMEOUT_MS = 15_000;
const ALL = 'no_available_filtering=true';
const NODE_ID = /^[0-9a-f]{32}$/;
const LEAF_KINDS = new Set(['video', 'document', 'html5', 'audio', 'slideshow']);
const BOILERPLATE = /practice questions|check your understanding|apply your understanding|test your (knowledge|understanding)|quiz|unit test/i;
export const FACTS_MAX = 6000;
const stems = s => (String(s).toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => w.length > 2 && !['the', 'and', 'for', 'with'].includes(w)).map(w => w.replace(/(ies|es|s)$/, ''));
const tidy = s => String(s ?? '').replace(/\s+/g, ' ').trim();

export function kolibriConfig(env = process.env) {
  const raw = (env.KOLIBRI_URL || '').trim().replace(/\/+$/, '');
  if (!raw) return { ready: false, problems: ['KOLIBRI_URL is not set'] };
  let url;
  try { url = new URL(raw); } catch { return { ready: false, problems: [`KOLIBRI_URL is not a URL: ${clip(raw, 80)}`] }; }
  if (!/^https?:$/.test(url.protocol)) return { ready: false, problems: ['KOLIBRI_URL must be http or https'] };
  if (url.username || url.password || url.search || url.hash) return { ready: false, problems: ['KOLIBRI_URL must be a plain origin'] };
  if (classifyHost(url.hostname) === 'public' && /^[\d.:[\]]+$/.test(url.hostname)) return { ready: false, problems: [`${url.hostname} is a public address; Kolibri must be on this network`] };
  return { ready: true, problems: [], base: `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`, host: url.hostname };
}

export function kolibriLessons(cfg = kolibriConfig(), { fetchImpl = fetch, resolve = lookup } = {}) {
  let hostChecked = null;
  async function checkHost() {
    if (classifyHost(cfg.host) !== 'public') return;
    const addrs = await resolve(cfg.host, { all: true });
    const pub = addrs.filter(a => classifyHost(a.address) === 'public');
    if (!addrs.length || pub.length) throw new Error(`${cfg.host} resolves to a public address (${pub.map(a => a.address).join(', ')}); Kolibri must be on this network`);
  }
  async function get(path) {
    if (!cfg.ready) throw new Error(cfg.problems.join('; '));
    hostChecked ??= checkHost().catch(e => { hostChecked = null; throw e; });
    await hostChecked;
    const res = await fetchImpl(`${cfg.base}${path}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' });
    const body = await res.text();
    if (!res.ok) throw new Error(`Kolibri answered ${res.status} for ${path.split('?')[0]}`);
    try { return JSON.parse(body); } catch { throw new Error(`Kolibri did not answer JSON for ${path.split('?')[0]}`); }
  }
  const pathOf = n => (n.ancestors || []).map(a => a.title).filter(Boolean);
  const children = async id => (await get(`/api/content/contentnode/?parent=${id}&max_results=80&${ALL}`)).results || [];

  async function channels() {
    return (await get('/api/content/channel/')).map(c => ({ id: c.id, name: c.name, description: clip(tidy(c.description), 300), version: c.version }));
  }

  /** Lessons (topics) for a query: topic hits first, then the topic each leaf hit belongs to. */
  async function search(query, limit = 8) {
    const q = tidy(query);
    if (q.length < 2) return [];
    const d = await get(`/api/content/contentnode_search/?search=${encodeURIComponent(q)}&max_results=40&${ALL}`);
    const out = new Map();
    for (const n of d.results || []) {
      if (n.kind === 'topic') out.set(n.id, { id: n.id, title: n.title, path: pathOf(n), description: clip(tidy(n.description), 300) });
    }
    for (const n of d.results || []) {
      if (n.kind === 'topic' || !n.parent || out.has(n.parent)) continue;
      const anc = n.ancestors || [], parent = anc[anc.length - 1];
      if (parent?.id === n.parent) out.set(parent.id, { id: parent.id, title: parent.title, path: anc.slice(0, -1).map(a => a.title), description: '' });
    }
    // Kolibri also returns the units above a hit ("Middle school biology" for photosynthesis): a lesson whose title
    // names the subject comes first, and between equals the more specific (deeper) one
    const qw = new Set(stems(q));
    const hits = l => stems(l.title).filter(w => qw.has(w)).length;
    return [...out.values()].sort((a, b) => hits(b) - hits(a) || b.path.length - a.path.length).slice(0, cap(limit, 8, 1, 20));
  }

  /** A lesson's outline: its own summary and the descriptions of what it teaches (a unit: one level deeper). */
  async function lesson(id) {
    if (!NODE_ID.test(String(id))) throw Object.assign(new Error('a lesson id is 32 hex characters'), { status: 400 });
    const node = await get(`/api/content/contentnode/${id}/?${ALL}`);
    if (node.kind !== 'topic') throw Object.assign(new Error(`${id} is a ${node.kind}, not a lesson (topic)`), { status: 400 });
    const kids = await children(id);
    const leaf = n => LEAF_KINDS.has(n.kind) || (n.kind === 'exercise' && !BOILERPLATE.test(n.description || '') && !BOILERPLATE.test(n.title || ''));
    const item = n => ({ kind: n.kind, title: tidy(n.title), description: clip(tidy(n.description), 600) });
    const items = kids.filter(leaf).map(item);
    const parts = [];
    const subs = kids.filter(n => n.kind === 'topic').slice(0, 8);
    if (subs.length) {
      const got = await pool(subs, 4, async s => ({ title: tidy(s.title), description: clip(tidy(s.description), 400), items: (await children(s.id)).filter(leaf).map(item).slice(0, 8) }));
      parts.push(...got);
    }
    const channel = (node.ancestors || [])[0]?.title || null;
    return { id: node.id, title: tidy(node.title), path: pathOf(node), channel, description: clip(tidy(node.description), 800), items: items.slice(0, 20), parts, skipped: kids.length - items.length - subs.length };
  }

  return { channels, search, lesson, url: () => cfg.base };
}

/** The lesson as FACTS for the film writer: only the lesson's own words, nothing added. */
export function lessonFacts(l) {
  const lines = [`Lesson: ${l.title}${l.path?.length ? ` (${l.path.slice(1).join(' › ')})` : ''}.`];
  if (l.description) lines.push(l.description);
  for (const it of l.items || []) if (it.description) lines.push(`- ${it.title}: ${it.description}`);
  for (const p of l.parts || []) {
    const said = [p.description, ...p.items.filter(i => i.description).map(i => `${i.title}: ${i.description}`)].filter(Boolean);
    if (said.length) lines.push(`${p.title}:`, ...said.map(s => `- ${s}`));
  }
  let text = lines.join('\n');
  if (text.length > FACTS_MAX) text = text.slice(0, text.lastIndexOf('\n', FACTS_MAX) > 0 ? text.lastIndexOf('\n', FACTS_MAX) : FACTS_MAX);
  return text;
}

/** How much the lesson actually says (characters of description) — a lesson with almost nothing is refused. */
export const lessonSubstance = l => (l.description?.length || 0) + (l.items || []).reduce((a, i) => a + (i.description?.length || 0), 0)
  + (l.parts || []).reduce((a, p) => a + (p.description?.length || 0) + p.items.reduce((b, i) => b + (i.description?.length || 0), 0), 0);
export const MIN_SUBSTANCE = 160;

export function lessonRequest(l, { seconds = 60, look = 'flat' } = {}) {
  const kind = look === 'stick' ? 'stick figure' : 'flat';
  return `a ${seconds} second ${kind} explainer that teaches ${l.title}`;
}

let shared = null;
const lib = () => (shared ??= kolibriLessons(kolibriConfig()));

/** Start a film of a lesson: the request names the subject, the lesson text is the only source the writer gets. */
export async function filmLesson(id, { seconds, look, format, source = 'api', agentId = null } = {}, { library = lib(), create = createFromRequest } = {}) {
  const l = await library.lesson(id);
  const substance = lessonSubstance(l);
  if (substance < MIN_SUBSTANCE) return { accepted: false, reason: 'lesson_too_thin', message: `"${l.title}" says too little (${substance} characters of description) to make a film from it without inventing.`, lesson: l };
  const style = look === 'stick' ? 'stick' : 'flat';
  const secs = cap(seconds, 60, 20, 120);
  const r = await create({
    request: lessonRequest(l, { seconds: secs, look: style }), style, kind: 'video', seconds: secs, format,
    facts: { text: lessonFacts(l), source: `Kolibri: ${l.channel || 'lesson'} › ${l.path.slice(1).concat(l.title).join(' › ')}`, url: `${library.url()}/` },
    source, agentId,
  });
  return { ...r, lesson: { id: l.id, title: l.title, path: l.path, substance } };
}

export async function kolibriStatus() {
  const cfg = kolibriConfig();
  if (!cfg.ready) return { ready: false, problems: cfg.problems };
  try { const ch = await lib().channels(); return { ready: true, url: cfg.base, channels: ch }; }
  catch (e) { return { ready: false, url: cfg.base, problems: [e.message] }; }
}

export function createKolibriTools() {
  return [
    {
      name: 'kolibri.lesson_search', group: 'kolibri', risk: 'safe',
      description: 'Find school lessons (Khan Academy and other offline courses on Project NOMAD\'s Kolibri) about a subject: photosynthesis, fractions, the water cycle, plate tectonics, supply and demand, the French Revolution. Returns lessons with their place in the course. Use kolibri.lesson_read to see what one teaches, kolibri.lesson_film to make an explainer film of it.',
      parameters: { type: 'object', required: ['query'], properties: { query: { type: 'string', description: 'the subject' }, limit: { type: 'integer', description: 'how many lessons (1-20, default 8)' } } },
      execute: async ({ args = {} } = {}) => {
        try { return { lessons: await lib().search(args.query, args.limit) }; } catch (e) { return { error: clip(e.message, 300) }; }
      },
    },
    {
      name: 'kolibri.lesson_read', group: 'kolibri', risk: 'safe',
      description: 'What a Kolibri lesson teaches: its summary and the descriptions of its videos and articles, in the lesson\'s own words. Pass the lesson id from kolibri.lesson_search.',
      parameters: { type: 'object', required: ['id'], properties: { id: { type: 'string', description: 'lesson id (32 hex characters)' } } },
      execute: async ({ args = {} } = {}) => {
        try { const l = await lib().lesson(args.id); return { ...l, facts: lessonFacts(l), next: `To make a film of this lesson, call kolibri.lesson_film with id ${l.id}.` }; } catch (e) { return { error: clip(e.message, 300) }; }
      },
    },
    {
      name: 'kolibri.lesson_film', group: 'kolibri', risk: 'safe', ownsReply: true,
      description: 'Make a narrated explainer film of a school lesson (Khan Academy on Project NOMAD Kolibri). Pass the subject as `topic` ("photosynthesis in organisms", "the water cycle") and the best-matching lesson is filmed in one step, or pass a lesson `id` from kolibri.lesson_search. The film may say only what the lesson itself says. Flat look by default, or stick figures. Returns a job id at once; the film appears on the home screen shelf under Video.',
      parameters: { type: 'object', properties: {
        topic: { type: 'string', description: 'the lesson subject in plain words; the best-matching lesson is used' },
        id: { type: 'string', description: 'or: a lesson id (32 hex characters) from kolibri.lesson_search' },
        seconds: { type: 'integer', description: 'the length the user asked for, in seconds (20-120); leave it out if they named none' },
        look: { type: 'string', description: '"flat" (default) or "stick"' },
        format: { type: 'string', description: 'optional "16:9", "9:16" or "1:1"' },
      } },
      execute: async ({ args = {} } = {}, ctx = {}) => {
        try {
          let id = args.id;
          if (!id && args.topic) { const found = await lib().search(args.topic, 1); if (!found.length) return { accepted: false, replyToUser: `I found no lesson about "${clip(args.topic, 80)}" in Kolibri, so I did not start a film.` }; id = found[0].id; }
          if (!id) return { error: 'pass `topic` (the subject) or `id` (from kolibri.lesson_search)' };
          const r = await filmLesson(id, { seconds: args.seconds, look: args.look, format: args.format, source: 'agent', agentId: ctx?.agent?.id || ctx?.agentId || null });
          if (!r.accepted) return { accepted: false, reason: r.reason, message: r.message, replyToUser: `I did not start a film. ${r.message}` };
          const replyToUser = r.duplicateOf ? `${r.message} It is job ${r.id}, currently ${r.status}.`
            : `I have started a ${r.plan?.seconds || ''} second film of the lesson "${r.lesson.title}" (${r.lesson.path.slice(1).join(' › ')}). Its only source is the lesson's own text. It is not finished yet: it takes a few minutes and will appear in the library ("Made here", under Video). Read it before showing it to anyone. Job ${r.id}.`;
          return { accepted: true, jobId: r.id, status: r.status, lesson: r.lesson, replyToUser };
        } catch (e) { return { error: clip(e.message, 300) }; }
      },
    },
  ];
}

export function installKolibriRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  app.get('/api/kolibri', route(async (_req, res) => res.json(await kolibriStatus())));
  app.get('/api/kolibri/search', route(async (req, res) => {
    try { res.json({ lessons: await lib().search(req.query.q, req.query.limit) }); } catch (e) { res.status(e.status || 502).json({ error: clip(e.message, 300) }); }
  }));
  app.get('/api/kolibri/lessons/:id', route(async (req, res) => {
    try { const l = await lib().lesson(req.params.id); res.json({ ...l, facts: lessonFacts(l), substance: lessonSubstance(l) }); } catch (e) { res.status(e.status || 502).json({ error: clip(e.message, 300) }); }
  }));
  app.post('/api/kolibri/lessons/:id/film', route(async (req, res) => {
    const b = req.body || {};
    try {
      const r = await filmLesson(req.params.id, { seconds: b.seconds, look: b.look, format: b.format, source: 'api' });
      res.status(r.accepted ? 202 : 422).json(r);
    } catch (e) { res.status(e.status || 502).json({ error: clip(e.message, 300) }); }
  }));
}
