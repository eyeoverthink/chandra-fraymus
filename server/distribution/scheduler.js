/**
 * The outbox store (2026-12-06).
 *
 * distribution_runs holds one row per platform draft. Status: 'draft' (written, not posted) → 'posted' (a person
 * marked it posted, optionally with the post's link) or 'discarded'. Nothing in this module posts anything; the only
 * way a row becomes 'posted' is markPosted(), called from the panel by a person. Rows written by the old fake
 * publishers ('queued') are relabelled 'not_sent' at start so none of them claims a post.
 *
 * content_calendar holds scheduled entries: 'scheduled' → (due) 'due' while drafts are written → 'drafted', or
 * 'cancelled'. sweepDue() only changes status and writes drafts — it never posts.
 *
 * createOutbox({ db, write, now }) is the factory (tests pass their own db and writer); the module-level functions
 * below use the real database and the model writer.
 */
import { db as realDb } from '../db.js';
import { PLATFORMS, PLATFORM_IDS } from './shared.js';
import { fitDraft, modelWriter, tagLinks } from './social.js';

const SCHEMA = `
    CREATE TABLE IF NOT EXISTS content_calendar (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      format TEXT NOT NULL DEFAULT 'short_video',
      style TEXT,
      platforms TEXT DEFAULT '[]',
      scheduled_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled',
      creation_run_id TEXT,
      distribution_results TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_calendar_sched ON content_calendar(scheduled_at, status);

    CREATE TABLE IF NOT EXISTS distribution_runs (
      id TEXT PRIMARY KEY,
      creation_run_id TEXT,
      platform TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      optimized_content TEXT,
      publish_result TEXT,
      engagement TEXT,
      created_at INTEGER NOT NULL,
      published_at INTEGER,
      last_checked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_distrun_created ON distribution_runs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_distrun_platform ON distribution_runs(platform, created_at DESC);
  `;

// mode/trend/score/receipt_id (2026-12-07, Viral Engine): rows the radar writes are mode 'auto' with the trend, its score
// and the keyframe receipt id. Added with ALTER TABLE ADD COLUMN only when missing; existing rows are not touched.
const RUN_COLUMNS = { content_topic: 'TEXT', title: 'TEXT', draft_text: 'TEXT', source_file: 'TEXT', calendar_id: 'TEXT', writer: 'TEXT', published_url: 'TEXT', trimmed: 'INTEGER DEFAULT 0',
  mode: 'TEXT', trend: 'TEXT', score: 'REAL', receipt_id: 'TEXT' };
const CAL_COLUMNS = { content: 'TEXT', source_file: 'TEXT', draft_ids: 'TEXT', note: 'TEXT' };

const newId = p => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const http = s => { try { const u = new URL(String(s)); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; } };
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** Platforms a request names, checked against the full list. */
export function pickPlatforms(platforms, platform) {
  const list = Array.isArray(platforms) ? platforms : platform ? [platform] : [];
  const ids = [...new Set(list.map(p => String(p).toLowerCase().trim()))];
  const unknown = ids.filter(p => !PLATFORMS[p]);
  if (unknown.length) throw bad(`unknown platform(s): ${unknown.join(', ')} — use one of ${PLATFORM_IDS.join(', ')}`);
  return ids;
}

function cleanFile(file) {
  if (!file || typeof file !== 'object') return null;
  const id = String(file.id || '').slice(0, 300), kind = String(file.kind || '').slice(0, 30);
  if (!id) return null;
  return { kind, id, title: String(file.title || id).slice(0, 200), download: typeof file.download === 'string' && file.download.startsWith('/api/') ? file.download.slice(0, 500) : null };
}

export function createOutbox({ db = realDb, write = modelWriter, now = Date.now } = {}) {
  const init = () => {
    db.exec(SCHEMA);
    for (const [table, cols] of [['distribution_runs', RUN_COLUMNS], ['content_calendar', CAL_COLUMNS]]) {
      const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
      for (const [c, type] of Object.entries(cols)) if (!have.has(c)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${c} ${type}`);
    }
    // the old publishers wrote 'queued' without sending anything: say so
    db.prepare(`UPDATE distribution_runs SET status = 'not_sent' WHERE status IN ('queued', 'pending', 'skipped')`).run();
  };
  init();

  const rowOut = r => r && ({ ...r, source_file: parse(r.source_file, null), trimmed: !!r.trimmed, platformName: PLATFORMS[r.platform]?.name || r.platform, siteUrl: PLATFORMS[r.platform]?.siteUrl || null });
  const calOut = r => r && ({ ...r, platforms: parse(r.platforms, []), draft_ids: parse(r.draft_ids, []), source_file: parse(r.source_file, null), results: parse(r.distribution_results, null) });

  /** Write one draft per platform. Failures are returned per platform and store nothing. */
  async function makeDrafts({ topic, content, file, platforms, platform, calendarId = null, creationRunId = null } = {}) {
    const t = String(topic || '').trim().slice(0, 500), c = String(content || '').trim().slice(0, 8000);
    if (!t && !c) throw bad('give a topic or some content to draft from');
    const ids = pickPlatforms(platforms, platform);
    if (!ids.length) throw bad('choose at least one platform');
    const f = cleanFile(file);
    const drafts = [], failed = [];
    for (const pid of ids) {
      try {
        const d = fitDraft(await write({ topic: t, content: c, file: f }, pid), pid);
        if (!d.text && !d.title) throw new Error('the draft came back empty');
        const id = newId('dist');
        d.text = tagLinks(d.text, id, pid);
        db.prepare(`INSERT INTO distribution_runs (id, creation_run_id, platform, status, optimized_content, publish_result, created_at, content_topic, title, draft_text, source_file, calendar_id, writer, trimmed)
          VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, creationRunId, pid, JSON.stringify({ topic: t, hashtags: d.hashtags }), JSON.stringify({ posted: false, note: 'draft only — a person posts it' }), now(),
            t || c.slice(0, 120), d.title || null, d.text, f ? JSON.stringify(f) : null, calendarId, 'local model', d.trimmed ? 1 : 0);
        drafts.push(getDraft(id));
      } catch (e) {
        failed.push({ platform: pid, error: String(e.message).slice(0, 300) });
      }
    }
    return { drafts, failed, posted: 0, note: 'Drafts only. Nothing was posted: copy each one, open the site, post it yourself, then mark it posted.' };
  }

  const getDraft = id => rowOut(db.prepare(`SELECT * FROM distribution_runs WHERE id = ?`).get(id));

  /** A draft the Viral Engine radar wrote (mode 'auto'). Always status 'draft': nothing here posts. */
  function saveAutoDraft({ platform, trend, score, receiptId = null, title = null, text = '', content = {}, result = {} } = {}) {
    const p = PLATFORMS[platform];
    if (!p) throw bad(`unknown platform: ${String(platform).slice(0, 40)}`);
    const id = newId('dist');
    const body = String(text || '').slice(0, p.text);
    db.prepare(`INSERT INTO distribution_runs (id, creation_run_id, platform, status, optimized_content, publish_result, created_at, content_topic, title, draft_text, writer, trimmed, mode, trend, score, receipt_id)
      VALUES (?, NULL, ?, 'draft', ?, ?, ?, ?, ?, ?, 'viral-engine', 0, 'auto', ?, ?, ?)`)
      .run(id, platform, JSON.stringify(content), JSON.stringify({ posted: false, ...result, note: 'draft only — nothing was posted' }), now(),
        String(trend || '').slice(0, 500), title ? String(title).slice(0, Math.max(p.title || 0, 200)) : null, body, String(trend || '').slice(0, 500),
        Number.isFinite(Number(score)) ? Number(score) : null, receiptId);
    return getDraft(id);
  }

  /** A draft the content engine wrote from a voice note (mode 'engine'). Always status 'draft': nothing here posts;
   *  the text was already fitted to the platform and passed the grounding gate. `content` keeps the job, day, slot,
   *  hook and the grounding result. */
  function saveEngineDraft({ platform, jobId, topic = '', title = null, text = '', hashtags = [], writer = 'content-engine', trimmed = false, content = {} } = {}) {
    const p = PLATFORMS[platform];
    if (!p) throw bad(`unknown platform: ${String(platform).slice(0, 40)}`);
    const body = String(text || '').trim();
    if (!body) throw bad('an engine draft needs text');
    if (body.length > p.text) throw bad(`the draft is ${body.length} characters, over ${p.name}'s ${p.text}`);
    const id = newId('dist');
    db.prepare(`INSERT INTO distribution_runs (id, creation_run_id, platform, status, optimized_content, publish_result, created_at, content_topic, title, draft_text, writer, trimmed, mode)
      VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, 'engine')`)
      .run(id, String(jobId || '').slice(0, 100) || null, platform, JSON.stringify({ ...content, hashtags }), JSON.stringify({ posted: false, note: 'draft only — a person approves and posts it' }), now(),
        String(topic || '').slice(0, 500), title ? String(title).slice(0, Math.max(p.title || 0, 200)) : null, body, String(writer).slice(0, 120), trimmed ? 1 : 0);
    return getDraft(id);
  }

  /** Radar drafts, newest first. */
  const listAuto = ({ limit = 100 } = {}) => db.prepare(`SELECT * FROM distribution_runs WHERE mode = 'auto' ORDER BY created_at DESC LIMIT ?`)
    .all(Math.min(500, Math.max(1, Number(limit) || 100))).map(r => ({ ...rowOut(r), optimized_content: parse(r.optimized_content, null), publish_result: parse(r.publish_result, null) }));

  function listOutbox({ status = null, limit = 100 } = {}) {
    const n = Math.min(500, Math.max(1, Number(limit) || 100));
    const rows = status ? db.prepare(`SELECT * FROM distribution_runs WHERE status = ? ORDER BY created_at DESC LIMIT ?`).all(String(status), n)
      : db.prepare(`SELECT * FROM distribution_runs ORDER BY created_at DESC LIMIT ?`).all(n);
    return rows.map(rowOut);
  }

  /** A person says they posted it. The link is optional; it is stored, never opened or checked. */
  function markPosted(id, { url = null } = {}) {
    const r = db.prepare(`SELECT status FROM distribution_runs WHERE id = ?`).get(String(id));
    if (!r) throw bad('no such draft', 404);
    if (r.status !== 'draft' && r.status !== 'posted') throw bad(`this row is '${r.status}', not a draft`, 409);
    const link = url ? http(url) : null;
    if (url && !link) throw bad('the link must be an http(s) address');
    db.prepare(`UPDATE distribution_runs SET status = 'posted', published_at = COALESCE(published_at, ?), published_url = COALESCE(?, published_url), publish_result = ? WHERE id = ?`)
      .run(now(), link, JSON.stringify({ posted: true, by: 'person', url: link }), String(id));
    return getDraft(String(id));
  }

  function updateDraft(id, { text, title } = {}) {
    const r = getDraft(String(id));
    if (!r) throw bad('no such draft', 404);
    if (r.status !== 'draft') throw bad('only a draft can be edited', 409);
    const p = PLATFORMS[r.platform];
    const nt = text != null ? String(text).slice(0, p.text) : r.draft_text;
    const ti = title != null ? String(title).slice(0, p.title || 0) : r.title;
    db.prepare(`UPDATE distribution_runs SET draft_text = ?, title = ?, writer = 'edited by a person' WHERE id = ?`).run(nt, ti || null, String(id));
    return getDraft(String(id));
  }

  function discard(id) {
    const info = db.prepare(`UPDATE distribution_runs SET status = 'discarded' WHERE id = ? AND status = 'draft'`).run(String(id));
    if (!info.changes) throw bad('no such draft (or it is already posted or discarded)', 404);
    return getDraft(String(id));
  }

  function stats() {
    const count = st => db.prepare(`SELECT COUNT(*) AS c FROM distribution_runs WHERE status = ?`).get(st).c;
    const byPlatform = db.prepare(`SELECT platform, SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) AS drafts, SUM(CASE WHEN status = 'posted' THEN 1 ELSE 0 END) AS posted, COUNT(*) AS total FROM distribution_runs GROUP BY platform ORDER BY total DESC`).all();
    const cal = st => db.prepare(`SELECT COUNT(*) AS c FROM content_calendar WHERE status = ?`).get(st).c;
    return {
      total: db.prepare(`SELECT COUNT(*) AS c FROM distribution_runs`).get().c,
      drafts: count('draft'), posted: count('posted'), discarded: count('discarded'), notSent: count('not_sent'),
      platformsUsed: byPlatform.filter(p => p.posted > 0).length, platformsDrafted: byPlatform.length,
      scheduled: cal('scheduled'), due: cal('due'), byPlatform,
      byStatus: db.prepare(`SELECT status, COUNT(*) AS c FROM distribution_runs GROUP BY status`).all(),
    };
  }

  function schedule({ topic, content, file, platforms, platform, scheduledAt, format, style } = {}) {
    const t = String(topic || '').trim().slice(0, 500);
    if (!t) throw bad('topic required');
    const ids = pickPlatforms(platforms, platform);
    if (!ids.length) throw bad('choose at least one platform');
    const at = Number(scheduledAt);
    if (!Number.isFinite(at) || at <= 0) throw bad('scheduledAt must be a time in milliseconds');
    const id = newId('cal');
    const f = cleanFile(file);
    db.prepare(`INSERT INTO content_calendar (id, topic, format, style, platforms, scheduled_at, status, created_at, content, source_file) VALUES (?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?)`)
      .run(id, t, String(format || 'social_post').slice(0, 50), style ? String(style).slice(0, 100) : null, JSON.stringify(ids), Math.round(at), now(), content ? String(content).slice(0, 8000) : null, f ? JSON.stringify(f) : null);
    return calOut(db.prepare(`SELECT * FROM content_calendar WHERE id = ?`).get(id));
  }

  const listCalendar = (limit = 50) => db.prepare(`SELECT * FROM content_calendar ORDER BY scheduled_at DESC LIMIT ?`).all(Math.min(200, Math.max(1, Number(limit) || 50))).map(calOut);

  function cancel(id) {
    return db.prepare(`UPDATE content_calendar SET status = 'cancelled' WHERE id = ? AND status IN ('scheduled', 'due')`).run(String(id)).changes > 0;
  }

  /** Write the drafts of one calendar entry (used when it falls due, and for a retry). Never posts. */
  async function draftEntry(id) {
    const e = calOut(db.prepare(`SELECT * FROM content_calendar WHERE id = ?`).get(String(id)));
    if (!e) throw bad('no such calendar entry', 404);
    if (e.status === 'cancelled' || e.status === 'drafted') throw bad(`this entry is ${e.status}`, 409);
    db.prepare(`UPDATE content_calendar SET status = 'due', note = 'writing drafts' WHERE id = ?`).run(e.id);
    let out;
    try { out = await makeDrafts({ topic: e.topic, content: e.content, file: e.source_file, platforms: e.platforms, calendarId: e.id }); }
    catch (err) { out = { drafts: [], failed: [{ platform: 'all', error: err.message }] }; }
    const done = out.drafts.length > 0 && !out.failed.length;
    db.prepare(`UPDATE content_calendar SET status = ?, draft_ids = ?, distribution_results = ?, note = ? WHERE id = ?`)
      .run(done ? 'drafted' : 'due', JSON.stringify(out.drafts.map(d => d.id)), JSON.stringify({ failed: out.failed }),
        done ? 'due now: drafts are in the outbox' : `due now: ${out.drafts.length} draft(s) written, ${out.failed.length} failed (${out.failed.map(f => `${f.platform}: ${f.error}`).join('; ').slice(0, 300)})`, e.id);
    return { entry: calOut(db.prepare(`SELECT * FROM content_calendar WHERE id = ?`).get(e.id)), ...out };
  }

  /** Entries whose time has come become 'due' and get their drafts written. Only status changes and drafts. */
  let sweeping = null;
  function sweepDue() {
    if (sweeping) return sweeping;
    const due = db.prepare(`SELECT id FROM content_calendar WHERE status = 'scheduled' AND scheduled_at <= ? ORDER BY scheduled_at`).all(now());
    if (!due.length) return Promise.resolve({ due: 0, results: [] });
    for (const r of due) db.prepare(`UPDATE content_calendar SET status = 'due', note = 'due now: writing drafts' WHERE id = ? AND status = 'scheduled'`).run(r.id);
    sweeping = (async () => {
      const results = [];
      for (const r of due) { try { results.push(await draftEntry(r.id)); } catch (e) { console.error('[distribution] calendar draft:', e.message); results.push({ id: r.id, error: e.message }); } }
      return { due: due.length, results };
    })().finally(() => { sweeping = null; });
    return sweeping;
  }

  return { init, makeDrafts, saveAutoDraft, saveEngineDraft, listAuto, getDraft, listOutbox, markPosted, updateDraft, discard, stats, schedule, listCalendar, cancel, draftEntry, sweepDue };
}

// ── the live outbox (real database, model writer) ──
let live = null;
export const outbox = () => (live ||= createOutbox());
export function initContentCalendar() { outbox(); }

let timer = null;
/** Check the calendar every minute (not under the test runner). Changes status and writes drafts; never posts. */
export function startCalendarSweep(everyMs = Number(process.env.DISTRIBUTION_SWEEP_MS) || 60_000) {
  if (timer || process.env.NODE_TEST_CONTEXT) return;
  timer = setInterval(() => outbox().sweepDue().catch(e => console.error('[distribution] sweep:', e.message)), everyMs);
  timer.unref?.();
}

// names other modules and the agent tools use
export const scheduleContent = args => outbox().schedule(args);
export const listScheduled = limit => outbox().listCalendar(limit);
export const cancelScheduled = id => outbox().cancel(id);
export const listDistributionRuns = limit => outbox().listOutbox({ limit });
export const getDistributionStats = () => outbox().stats();
