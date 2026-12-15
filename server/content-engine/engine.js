/**
 * Content engine, pieces A + C (2026-12-10): one voice note → a week of grounded drafts in the outbox.
 *
 *   intake   — the voice note is heard with word times (intake.js), or a typed transcript is taken as it is.
 *   hooks    — the local model finds up to 10 hooks, each with `quote`: the exact words of the note it is built on.
 *              A hook is kept only if its quote is in the transcript word for word, it has at most 15 words and it
 *              passes the grounding gate (grounding.js). The quote is located in the word-timed transcript, so a
 *              later piece can cut that stretch of the person's own voice for a short. One retry, told the reasons.
 *   drafts   — 5 weekdays × 8 slots (week-plan.js), one model call per day. Each draft is fitted to its platform's
 *              real limits by code (distribution/social.js fitDraft) and must pass the grounding gate: every number,
 *              name, quotation and link must be in the note. A failing draft is rewritten once, told exactly which
 *              tokens to drop; if it still fails it is NOT saved and the job lists it with the reasons.
 *   outbox   — passing drafts are saved as status 'draft', mode 'engine' (distribution/scheduler.js saveEngineDraft).
 *              NOTHING here posts or publishes; a person approves and posts each one from their own window.
 *   hook log — every kept hook is a row in content_hooks, exported as hooks.csv.
 *
 * Model: the local pool (intelligence/model-pool.js refuses public hosts). A model tag that forwards to a cloud
 * service (`…-cloud`, `:cloud`) is refused here, so a person's voice note never leaves their machines.
 * Voice: data/memory/voice.md (CONTENT_ENGINE_VOICE) when it exists, as rules the model must follow; the job records
 * which version (sha256) was used, or that there was none.
 *
 * createContentEngine({ db, chat, outbox, … }) is the factory; tests pass a scratch db and a stand-in model.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLATFORMS } from '../distribution/shared.js';
import { fitDraft } from '../distribution/social.js';
import { parseJSON } from '../distribution/shared.js';
import { transcriptFacts, groundText, groundDraft, normalize, locateQuote } from './grounding.js';
import { weekDays, planSlots, DAY_SLOTS } from './week-plan.js';
import { transcribeVoiceNote, typedTranscript } from './intake.js';

export const MAX_HOOK_WORDS = 15;
export const HOOKS_WANTED = 10;
const RUNNING = ['queued', 'hearing', 'hooks', 'drafting'];

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS content_engine_jobs (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, source TEXT NOT NULL, attachment_id TEXT, transcript TEXT,
    timing TEXT, engine TEXT, words TEXT, voice TEXT, model TEXT, start_day TEXT,
    hooks INTEGER DEFAULT 0, drafts INTEGER DEFAULT 0, draft_ids TEXT DEFAULT '[]', failed TEXT DEFAULT '[]',
    note TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER, finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_ce_jobs_created ON content_engine_jobs(created_at DESC);
  CREATE TABLE IF NOT EXISTS content_hooks (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL, idx INTEGER NOT NULL, text TEXT NOT NULL, quote TEXT NOT NULL,
    quote_start REAL, quote_end REAL, quote_match TEXT, days TEXT DEFAULT '[]', created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ce_hooks_job ON content_hooks(job_id, idx);
`;

const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const wordCount = s => normalize(s).split(' ').filter(Boolean).length;

/** A model tag that forwards prompts to a hosted service. Pure. */
export const isCloudModel = m => /(^|[-:])cloud($|[-:])/i.test(String(m || ''));

/** The voice rules, read fresh for each job. */
export function readVoice(path) {
  if (!path || !existsSync(path)) return { text: '', ref: 'none (no voice.md yet — drafts use a plain, direct voice)' };
  const raw = readFileSync(path, 'utf8');
  const text = raw.slice(0, 6000).trim();
  return { text, ref: `voice.md sha256:${createHash('sha256').update(raw).digest('hex').slice(0, 16)} (${raw.length} chars)` };
}

const voiceBlock = voice => voice.text
  ? `\nThe person's voice — follow these rules and examples exactly:\n<<<VOICE\n${voice.text}\nVOICE>>>`
  : '\nVoice: plain, direct, first person, no hype words, no emojis unless the person used them.';

const GROUND_RULES = 'Use ONLY what the transcript says. Do not add any number, name, place, company, quotation, link, price, date or claim that is not in it. Never say anything was posted or published.';

/** Prompt: hooks with their source quotes. Pure. */
export function hooksMessages(transcript, voice, problems = []) {
  const system = `You find hooks in a person's own voice note. A hook is a scroll-stopping first line of a post, at most ${MAX_HOOK_WORDS} words, that says something the person actually said.
For each hook give "quote": 5 to 30 words copied EXACTLY, word for word, from the transcript — the words the hook is built on. Take hooks from different parts of the note.
${GROUND_RULES}${voiceBlock(voice)}
Answer JSON only: {"hooks": [{"hook": "...", "quote": "..."}]} with ${HOOKS_WANTED} hooks.`;
  const fix = problems.length ? `\n\nYour last answer had these problems; avoid them:\n${problems.slice(0, 20).map(p => `- ${p}`).join('\n')}` : '';
  return [{ role: 'system', content: system }, { role: 'user', content: `Transcript:\n<<<\n${transcript}\n>>>${fix}` }];
}

const limitsOf = pid => { const p = PLATFORMS[pid]; return `${p.title ? `title at most ${p.title} characters; ` : 'no title (leave "title" empty); '}text at most ${p.text} characters including hashtags; ${p.hashtags ? `at most ${p.hashtags} hashtags` : 'no hashtags'}`; };

/** Prompt: one day's 8 drafts. Pure. */
export function dayMessages(slots, transcript, voice) {
  const list = slots.map(s => `${s.slot}. ${PLATFORMS[s.platform].name} — ${s.what}. Hook: "${s.hook.text}". Limits: ${limitsOf(s.platform)}.`).join('\n');
  const system = `You write ${slots.length} draft posts from a person's own voice note. A person reads, edits and approves each draft before anything is posted.
${GROUND_RULES}
Start each draft with (or build it on) its hook. Each draft must stand alone.${voiceBlock(voice)}
Answer JSON only: {"drafts": [{"slot": 1, "title": "", "text": "...", "hashtags": ["word"]}]} — one entry per slot below.`;
  return [{ role: 'system', content: system }, { role: 'user', content: `Slots:\n${list}\n\nTranscript:\n<<<\n${transcript}\n>>>` }];
}

/** Prompt: rewrite one draft that failed the grounding gate (or was missing). Pure. */
export function rewriteMessages(slot, draft, issues, transcript, voice) {
  const what = draft ? `This draft failed the check:\n<<<\n${[draft.title, draft.text].filter(Boolean).join('\n')}\n>>>\nProblems (remove or replace each one with something the transcript says):\n${issues.map(i => `- ${i.why} (${i.value})`).join('\n')}` : 'There is no draft for this slot yet: write it.';
  const system = `You write ONE draft post for ${PLATFORMS[slot.platform].name}: ${slot.what}. Hook: "${slot.hook.text}". Limits: ${limitsOf(slot.platform)}.
${GROUND_RULES}${voiceBlock(voice)}
Answer JSON only: {"title": "", "text": "...", "hashtags": ["word"]}`;
  return [{ role: 'system', content: system }, { role: 'user', content: `${what}\n\nTranscript:\n<<<\n${transcript}\n>>>` }];
}

/** Why a proposed hook is refused, or [] when it is kept. Pure. */
export function hookProblems(h, facts) {
  const out = [];
  const text = String(h?.hook || h?.text || '').trim(), quote = String(h?.quote || '').trim();
  if (!text) return ['a hook was empty'];
  if (wordCount(text) > MAX_HOOK_WORDS) out.push(`"${text.slice(0, 80)}" has ${wordCount(text)} words (at most ${MAX_HOOK_WORDS})`);
  if (wordCount(quote) < 3) out.push(`"${text.slice(0, 80)}" has no quote of at least 3 words`);
  else if (!facts.norm.includes(normalize(quote))) out.push(`the quote "${quote.slice(0, 80)}" is not word for word in the transcript`);
  for (const i of groundText(text, facts).issues) out.push(`"${text.slice(0, 80)}": ${i.why}`);
  return out;
}

/** Kept hooks from a model reply: problems listed, duplicates dropped, quotes located in the word times. Pure. */
export function pickHooks(reply, facts, words = []) {
  const list = Array.isArray(reply?.hooks) ? reply.hooks : [];
  const kept = [], problems = [], seen = new Set();
  for (const h of list) {
    const p = hookProblems(h, facts);
    if (p.length) { problems.push(...p); continue; }
    const text = String(h.hook || h.text).trim().replace(/^["“]|["”]$/g, ''), key = normalize(text);
    if (seen.has(key)) continue;
    seen.add(key);
    const at = words.length ? locateQuote(words, h.quote) : null;
    kept.push({ text, quote: String(h.quote).trim(), start: at?.start ?? null, end: at?.end ?? null, match: at?.matched || (words.length ? 'not located' : 'no word times') });
  }
  return { kept: kept.slice(0, HOOKS_WANTED), problems };
}

function defaultChat() {
  return async (messages, { label = 'content-engine' } = {}) => {
    const { poolChat, defaultModel } = await import('../intelligence/model-pool.js');
    const { sanitizeOllamaContent } = await import('../fraymus/intelligence/ollama-sanitize.js');
    const model = process.env.CONTENT_ENGINE_MODEL || null;
    const effective = model || defaultModel();
    if (isCloudModel(effective)) throw new Error(`model ${effective} forwards to a hosted service; the content engine only uses local models (set CONTENT_ENGINE_MODEL)`);
    const reply = await poolChat(messages, { ...(model ? { model } : {}), label, priority: 'goal', format: 'json', temperature: 0.6, maxTokens: 3000, timeoutMs: 300_000 });
    return { text: sanitizeOllamaContent(reply), model: effective };
  };
}

export function createContentEngine({
  db, outbox, chat = defaultChat(), hear = transcribeVoiceNote, getAttachment = null,
  voicePath = process.env.CONTENT_ENGINE_VOICE || null, dataDir = null, broadcast = null, now = Date.now,
} = {}) {
  if (!db) throw new Error('createContentEngine needs a db');
  if (!outbox?.saveEngineDraft) throw new Error('createContentEngine needs an outbox with saveEngineDraft');
  db.exec(SCHEMA);
  db.prepare(`UPDATE content_engine_jobs SET status = 'interrupted', error = 'the server stopped while this job ran', finished_at = ? WHERE status IN (${RUNNING.map(() => '?').join(',')})`).run(now(), ...RUNNING);
  const vPath = voicePath || (dataDir ? join(dataDir, 'memory', 'voice.md') : null);

  const jobOut = r => r && ({ ...r, words: undefined, wordCount: parse(r.words, []).length, draft_ids: parse(r.draft_ids, []), failed: parse(r.failed, []) });
  const getJob = id => jobOut(db.prepare('SELECT * FROM content_engine_jobs WHERE id = ?').get(String(id || '')));
  const listJobs = (limit = 20) => db.prepare('SELECT * FROM content_engine_jobs ORDER BY created_at DESC LIMIT ?').all(Math.min(100, Math.max(1, Number(limit) || 20))).map(jobOut);
  const hooksOf = jobId => db.prepare('SELECT * FROM content_hooks WHERE job_id = ? ORDER BY idx').all(String(jobId)).map(h => ({ ...h, days: parse(h.days, []) }));
  const update = (id, fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE content_engine_jobs SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map(k => fields[k]), now(), id);
    try { broadcast?.({ type: 'content-engine', job: getJob(id) }); } catch { /* a dead socket must not stop a job */ }
  };

  async function ask(messages, label) {
    const r = await chat(messages, { label });
    const text = typeof r === 'string' ? r : r?.text;
    return { json: parseJSON(text), model: typeof r === 'string' ? null : r?.model || null };
  }

  /** Validate and queue a job. Throws (status 4xx) on bad input; nothing is queued then. */
  function start({ attachmentId = null, transcript = null, startDate = null } = {}) {
    const days = weekDays(startDate, { now: now() });   // validates startDate
    let source, path = null;
    if (attachmentId) {
      const a = getAttachment?.(String(attachmentId));
      if (!a || !a.path || !existsSync(a.path)) throw bad(`attachment ${attachmentId} not found`, 404);
      if (a.kind !== 'audio' && a.kind !== 'video') throw bad(`attachment ${attachmentId} is ${a.kind}, not a voice note (audio or video)`, 415);
      source = 'voice note'; path = a.path;
    } else if (transcript != null) {
      const t = typedTranscript(transcript);
      if (!t.ok) throw bad(t.reason);
      source = 'typed transcript';
    } else throw bad('give attachmentId (a voice note) or transcript');
    const id = `ce_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    db.prepare(`INSERT INTO content_engine_jobs (id, status, source, attachment_id, start_day, created_at, updated_at) VALUES (?, 'queued', ?, ?, ?, ?, ?)`)
      .run(id, source, attachmentId ? String(attachmentId) : null, days[0].day, now(), now());
    chain = chain.then(() => runJob(id, { path, transcript, days })).catch(() => {});
    return getJob(id);
  }
  let chain = Promise.resolve();

  async function runJob(id, { path, transcript, days }) {
    const failed = [], draftIds = [];
    let model = null;
    try {
      // A — hear
      update(id, { status: 'hearing' });
      const heard = path ? await hear(path) : typedTranscript(transcript);
      if (!heard.ok) throw new Error(heard.reason);
      const voice = readVoice(vPath);
      update(id, { transcript: heard.transcript, timing: heard.timing, engine: heard.engine, words: JSON.stringify(heard.words || []), voice: voice.ref, note: heard.note || null });
      const facts = transcriptFacts(heard.transcript);

      // C1 — hooks (one retry, told why)
      update(id, { status: 'hooks' });
      let r = await ask(hooksMessages(heard.transcript, voice), 'content-engine:hooks');
      model = r.model;
      let { kept, problems } = pickHooks(r.json, facts, heard.words);
      if (kept.length < HOOKS_WANTED) {
        r = await ask(hooksMessages(heard.transcript, voice, problems.length ? problems : [`only ${kept.length} usable hooks; give ${HOOKS_WANTED}`]), 'content-engine:hooks');
        const again = pickHooks(r.json, facts, heard.words);
        const have = new Set(kept.map(h => normalize(h.text)));
        for (const h of again.kept) if (kept.length < HOOKS_WANTED && !have.has(normalize(h.text))) { kept.push(h); have.add(normalize(h.text)); }
        problems = again.problems;
      }
      if (kept.length < days.length) throw new Error(`only ${kept.length} hooks passed the check (need ${days.length}); last problems: ${problems.slice(0, 5).join('; ') || 'none given'}`);
      const hookRows = kept.map((h, idx) => ({ ...h, id: `hook_${randomUUID().replace(/-/g, '').slice(0, 12)}`, idx }));
      const slots = planSlots(hookRows, days);
      for (const h of hookRows) {
        const usedOn = [...new Set(slots.filter(s => s.hook.id === h.id).map(s => s.day))];
        db.prepare(`INSERT INTO content_hooks (id, job_id, idx, text, quote, quote_start, quote_end, quote_match, days, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(h.id, id, h.idx, h.text, h.quote, h.start, h.end, h.match, JSON.stringify(usedOn), now());
      }
      update(id, { hooks: hookRows.length, model });

      // C2 — drafts, one call per day, then the gate and one rewrite per failing draft
      update(id, { status: 'drafting' });
      for (const day of days) {
        const daySlots = slots.filter(s => s.day === day.day);
        let reply = null;
        try { reply = (await ask(dayMessages(daySlots, heard.transcript, voice), 'content-engine:day')).json; }
        catch (e) { reply = null; failed.push({ day: day.day, slot: null, platform: null, issues: [{ kind: 'model', value: '', why: `the day's call failed: ${String(e.message).slice(0, 200)}` }] }); }
        const got = Array.isArray(reply?.drafts) ? reply.drafts : [];
        for (const s of daySlots) {
          const raw = got.find(d => Number(d?.slot) === s.slot) || null;
          let fitted = raw ? fitDraft(raw, s.platform) : null;
          let check = fitted && fitted.text ? groundDraft(fitted, facts) : { ok: false, issues: [] };
          let rewritten = false;
          if (!check.ok) {
            rewritten = true;
            try {
              const again = (await ask(rewriteMessages(s, fitted && fitted.text ? fitted : null, check.issues, heard.transcript, voice), 'content-engine:rewrite')).json;
              fitted = again ? fitDraft(again, s.platform) : null;
              check = fitted && fitted.text ? groundDraft(fitted, facts) : { ok: false, issues: [{ kind: 'empty', value: '', why: 'the rewrite came back empty' }] };
            } catch (e) { check = { ok: false, issues: [{ kind: 'model', value: '', why: `the rewrite failed: ${String(e.message).slice(0, 200)}` }] }; }
          }
          if (!check.ok) { failed.push({ day: s.day, slot: s.slot, platform: s.platform, kind: s.kind, hook: s.hook.text, issues: check.issues.slice(0, 10) }); continue; }
          const d = outbox.saveEngineDraft({
            platform: s.platform, jobId: id, topic: s.hook.text, title: fitted.title || null, text: fitted.text, hashtags: fitted.hashtags,
            writer: `content-engine${model ? ` (${model})` : ''}`, trimmed: fitted.trimmed,
            content: { jobId: id, day: s.day, weekday: s.weekday, readyAt: s.readyAt, slot: s.slot, kind: s.kind, hookId: s.hook.id, hook: s.hook.text,
              clip: s.kind === 'short' && s.hook.start != null ? { start: s.hook.start, end: s.hook.end } : null, grounding: { ok: true, rewritten }, voice: voice.ref },
          });
          draftIds.push(d.id);
        }
        update(id, { drafts: draftIds.length, draft_ids: JSON.stringify(draftIds), failed: JSON.stringify(failed) });
      }
      update(id, { status: 'done', finished_at: now(), drafts: draftIds.length, draft_ids: JSON.stringify(draftIds), failed: JSON.stringify(failed) });
    } catch (e) {
      update(id, { status: 'failed', error: String(e.message).slice(0, 1000), finished_at: now(), drafts: draftIds.length, draft_ids: JSON.stringify(draftIds), failed: JSON.stringify(failed) });
    }
  }

  /** hooks.csv: every kept hook (of one job, or all), with its source quote and where it sits in the voice note. */
  function hooksCsv(jobId = null) {
    const rows = jobId ? db.prepare('SELECT * FROM content_hooks WHERE job_id = ? ORDER BY idx').all(String(jobId))
      : db.prepare('SELECT * FROM content_hooks ORDER BY created_at, job_id, idx').all();
    const cell = v => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const head = ['job_id', 'index', 'hook', 'quote', 'quote_start_s', 'quote_end_s', 'quote_match', 'days', 'created_at'];
    const lines = rows.map(r => [r.job_id, r.idx, r.text, r.quote, r.quote_start, r.quote_end, r.quote_match, parse(r.days, []).join(' '), new Date(r.created_at).toISOString()].map(cell).join(','));
    return [head.join(','), ...lines].join('\r\n') + '\r\n';
  }

  return { start, getJob, listJobs, hooksOf, hooksCsv, idle: () => chain, slotsPerDay: DAY_SLOTS.length };
}
