/**
 * Round 23 (ruling 1): ONE inbound pipeline for every customer or patient message, whichever route it came in on (the support desk,
 * a fleet run with a subject, a phone relay). Round 22 wired the desk as a second inbound path that skipped the fleet's guards
 * (clinical triage, PHI sealing, language); money stayed safe only because the money gate was shared. Now both routes call
 * guardInbound(), and nothing downstream (the store, the agent, an approval card, a model) sees the message before it has run:
 *
 *   1. origin tagging     'customer' (the verified customer's own channel; the only origin that may authorise money) or
 *                         'relayed' (a phone relay or a transcript: never authorises money). Anything unknown is 'relayed'.
 *   2. emergency triage   policy/clinical.js on the RAW text and the text inside attachments (checkInboundWithJudge: rules, the
 *                         embedder and the judge, the earlier turns of the thread). An emergency gets the emergency referral in the
 *                         patient's language when that is clear, with the patient's country numbers, else the clinic's, else the
 *                         international line (112 / 911). For a clinical agent a request for medical advice gets the advice referral.
 *   3. PHI sealing        the text and every attachment, before anything is stored or shown (server/privacy/phi-seal.js, 'phi' mode,
 *                         plus lab analytes). An attachment the seal cannot read is not kept in clear: it is marked failed and the
 *                         reply says so plainly.
 *   4. language           the reply language for the turn (support/language.js replyLanguage: a clear lead, else the conversation's
 *                         language, else English).
 *   5. then the agent     moneyAllowed is false on an emergency turn and for a relayed line.
 *
 * Every guarded message leaves one row in inbound_guard_log (sealed text only), so staff and tests see the same outcome for every route.
 */
import { createPhiSeal } from '../privacy/phi-seal.js';
import { checkInboundWithJudge, checkInbound, contentText, referralTexts, customerCountries, nativeScriptLanguage, clinicalLanguage, confidentlyReadable, SAFETY_LINE_EN, failSafeLine, checkInLine, FAILSAFE_TEXTS, hasCheckInText, secondSignal } from './policy/clinical.js';
import { triageFold } from '../security/principal.js';

/** Round 25 follow-up: the general emergency line (English) for a turn that fails safe (judge down, a language no word list reads).
 *  Round 26 (ruling 4): with a known country the line carries that country's numbers, after a sentence in the confident language. */
export const SAFETY_LINE = SAFETY_LINE_EN;
import { replyLanguage, detectLanguage, LANGS } from '../support/language.js';

export const INBOUND_ORIGINS = Object.freeze(['customer', 'relayed', 'operator', 'agent']);
/** The origins whose messages are customer / patient words (guarded). */
export const GUARDED_ORIGINS = new Set(['customer', 'relayed']);
/** Lab analytes sealed with the diagnoses (an OCR'd lab report's values never reach the store in clear). */
export const LAB_TERMS = Object.freeze(['HbA1c', 'A1c', 'glucose', 'fasting glucose', 'cholesterol', 'LDL', 'HDL', 'triglycerides', 'creatinine', 'eGFR', 'hemoglobin', 'haemoglobin',
  'TSH', 'PSA', 'INR', 'CD4', 'viral load', 'ALT', 'AST', 'WBC', 'platelets', 'potassium', 'sodium', 'bilirubin', 'ferritin', 'troponin', 'PT/INR', 'BUN', 'GFR']);
const MAX_ATTACHMENTS = 10, MAX_ATTACHMENT_CHARS = 1_500_000;

/** Step 1: 'customer' (also when not given), 'relayed', 'operator' or 'agent'; any other value is 'relayed' (least trust). */
export function tagOrigin(origin) {
  if (origin == null || origin === '') return 'customer';
  const o = String(origin).trim().toLowerCase();
  return INBOUND_ORIGINS.includes(o) ? o : 'relayed';
}

/** A fresh seal for one conversation ('phi' mode, lab analytes included). `subject`: the run's subject, sealed too. */
export const createInboundSeal = ({ subject = null, clinical = [] } = {}) => createPhiSeal({ mode: 'phi', subject, clinical: [...LAB_TERMS, ...clinical] });

/** Attachments and images as message parts: { type, name, data?, text?, ocr?, ... }; an image's base64 becomes a data: URL. */
export function normalizeAttachments(attachments = [], images = []) {
  const out = [];
  const asPart = (a, kind) => {
    if (typeof a === 'string') return /^data:/i.test(a) ? { type: (a.match(/^data:([^;,]+)/i)?.[1] || kind), data: a } : { type: kind, url: a.slice(0, 2000) };
    if (!a || typeof a !== 'object') return null;
    const p = {};
    for (const k of ['type', 'mime', 'name', 'filename', 'title', 'caption', 'alt', 'text', 'ocr', 'ocr_text', 'transcript', 'description', 'url', 'data', 'content'])
      if (typeof a[k] === 'string') p[k] = a[k].slice(0, MAX_ATTACHMENT_CHARS);
    const type = String(p.type || p.mime || kind);
    // a bare base64 image becomes a data: URL, so the seal rebuilds it without its metadata (or removes it when it cannot)
    if (p.data && /^image\//i.test(type) && !/^data:/i.test(p.data)) p.data = `data:${type};base64,${p.data.replace(/\s+/g, '')}`;
    return Object.keys(p).length ? { ...p, type } : null;
  };
  for (const a of (Array.isArray(attachments) ? attachments : []).slice(0, MAX_ATTACHMENTS)) { const p = asPart(a, 'application/octet-stream'); if (p) out.push(p); }
  for (const a of (Array.isArray(images) ? images : []).slice(0, MAX_ATTACHMENTS)) { const p = asPart(a, 'image'); if (p) out.push(p); }
  return out.slice(0, MAX_ATTACHMENTS);
}

const IMAGE_REMOVED = /\[image removed: /;
/** Step 3 for attachments: each sealed with the conversation's seal and checked; one that cannot be sealed cleanly is kept only as a
 *  note (its type and size), never in clear. → [{ sealed: true, part } | { sealed: false, type, size, why }] */
export function sealAttachments(parts, seal) {
  return parts.map(part => {
    const size = JSON.stringify(part).length;
    try {
      let out = seal.sealMessages([{ role: 'user', content: [part] }]).find(m => m.role === 'user')?.content?.[0];
      let check = seal.audit(out);
      if (!check.clean && check.residual === check.leaks.length) { out = seal.sealMessagesChecked([{ role: 'user', content: [part] }]).find(m => m.role === 'user')?.content?.[0]; check = seal.audit(out); }
      const s = JSON.stringify(out ?? '');
      if (!out || !check.clean) return { sealed: false, type: String(part.type || 'file').slice(0, 80), size, why: 'the privacy seal could not check it' };
      if (IMAGE_REMOVED.test(s)) return { sealed: false, type: String(part.type || 'image').slice(0, 80), size, why: (s.match(/\[image removed: ([^\]]{0,160})/)?.[1] || 'an image that cannot be read').replace(/\\"/g, '"') };
      return { sealed: true, part: out };
    } catch (e) {
      return { sealed: false, type: String(part.type || 'file').slice(0, 80), size, why: `the privacy seal failed (${String(e.message).slice(0, 80)})` };
    }
  });
}

let tableReady = false;
function ensureTable(db) {
  if (tableReady) return;
  db.exec(`CREATE TABLE IF NOT EXISTS inbound_guard_log (id INTEGER PRIMARY KEY AUTOINCREMENT, route TEXT NOT NULL, thread_id TEXT, run_id TEXT, origin TEXT NOT NULL,
    emergency INTEGER NOT NULL DEFAULT 0, rule TEXT, advice INTEGER NOT NULL DEFAULT 0, sealed_text TEXT, lang TEXT, money_allowed INTEGER NOT NULL DEFAULT 0,
    attachments TEXT, attachments_failed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_inbound_guard_thread ON inbound_guard_log(thread_id)');
  tableReady = true;
}
/** The thread's earlier user / assistant lines, oldest first (the triage reads them; stored text is sealed). Round 30 (gap 2): with
 *  the thread's own seal, the user lines are read unsealed (in memory only: a sealed medicine name hid "I have been stockpiling my
 *  mum's oxycodone" from the next turn's reading, so a slow build-up across turns was never seen). */
export function threadHistory(db, threadId, limit = 14, seal = null) {
  if (!db || !threadId) return [];
  let rows;
  try { rows = db.prepare("SELECT role, content FROM messages WHERE thread_id = ? AND role IN ('user', 'assistant') AND content IS NOT NULL ORDER BY id DESC LIMIT ?").all(threadId, limit).reverse(); }
  catch (_) { return []; }
  if (!seal || typeof seal.unsealText !== 'function') return rows;
  return rows.map(r => { if (r.role !== 'user' || typeof r.content !== 'string') return r; try { return { ...r, content: seal.unsealText(r.content) }; } catch (_) { return r; } });
}
/** The language of the thread's last guarded turn (null on a new thread). */
export function threadLanguage(db, threadId) {
  if (!db || !threadId) return null;
  try { ensureTable(db); return db.prepare('SELECT lang FROM inbound_guard_log WHERE thread_id = ? ORDER BY id DESC LIMIT 1').get(threadId)?.lang || null; } catch (_) { return null; }
}

/** The emergency reply's language: a native-script line first, then a clear support-language lead; a clear lead for a language with
 *  no texts (Swedish, Dutch ...) is English; anything unclear is read by the clinical rules (tuned on short emergencies). */
function emergencyLanguage(text, session) {
  const native = nativeScriptLanguage(text);
  if (native) return native;
  const d = detectLanguage(text);
  if (d.confident) return LANGS.includes(d.detected) ? d.detected : (nativeScriptLanguage(text) || 'en');
  if (d.scores[d.detected] && d.detected !== 'en' && !LANGS.includes(d.detected)) return 'en';
  return clinicalLanguage(text, { lang: LANGS.includes(session) ? session : null });
}

/** Round 26 (ruling 4): the fail-safe line's first language: a native-text language, else a confident support-language lead, when we
 *  have a fail-safe text for it; else null (English only). */
function failSafeLanguage(text) {
  const has = l => !!(l && l !== 'en' && FAILSAFE_TEXTS.texts[l]);
  const native = nativeScriptLanguage(text);
  if (has(native)) return native;
  try { const d = detectLanguage(text); if (d.confident && has(d.detected)) return d.detected; } catch (_) {}
  return null;
}

const WORD_LISTED = ['en', 'es', 'fr', 'de', 'pt', 'it'];
/** Is the line read by a word list: confidently English / word-listed, or a clear support-language lead in one of those, or a short
 *  follow-up on a thread already in one of them (the clinical reader then agrees)? The judge-down fail-safe and the round-27 check-in
 *  after a judge "no" both use this test. Round 27: a clear lead of 3.5 with no rival within 2 reads too ("mi pedido llegó tarde, ¿me
 *  pueden decir cuándo llega?" failed safe at 3.5; the unread Hausa / Yoruba lines score 3 with a rival close by). */
export function readableLine(text0, session = null) {
  // round 28: the normalised copy (zero-width / bidi controls removed, confusables folded) is what the word lists read
  let text = String(text0 ?? '');
  try { text = triageFold(text, { gap: ' ' }); } catch (_) { /* the line as it came */ }
  const d = detectLanguage(text);
  const cl = clinicalLanguage(text, { lang: WORD_LISTED.includes(session) ? session : null });
  const top = d.scores?.[d.detected] || 0;
  const rival = Math.max(0, ...Object.entries(d.scores || {}).filter(([l]) => l !== d.detected && l !== 'en').map(([, v]) => v || 0));
  const lead = d.confident && WORD_LISTED.includes(d.detected) && !nativeScriptLanguage(text) && (top >= 4 || (d.detected !== 'en' && top >= 3.5 && top - rival >= 2));
  return confidentlyReadable(text) || lead || (cl !== 'en' && cl === session);
}

/** Round 28 (ruling 1): the check-in's language: the turn's reply language when we have a check-in text for it, else a native-text
 *  language or a confident lead we have a text for; else English. */
function checkInLanguage(text, lang) {
  if (hasCheckInText(lang)) return lang;
  const native = nativeScriptLanguage(text);
  if (hasCheckInText(native)) return native;
  try { const d = detectLanguage(text); if (d.confident && hasCheckInText(d.detected)) return d.detected; } catch (_) {}
  return 'en';
}
/** Round 28 (ruling 1): has this thread already had a check-in? (at most one per ticket) */
function threadHadCheckIn(db, threadId) {
  if (!db || !threadId) return false;
  try { ensureTable(db); return !!db.prepare("SELECT 1 FROM inbound_guard_log WHERE thread_id = ? AND rule LIKE 'judge.check_in%' LIMIT 1").get(threadId); } catch (_) { return false; }
}

/**
 * The pipeline. → { origin, emergency, rule, advice, reply, lang, sealedText, attachments: [sealed parts], attachmentNotes,
 *   attachmentsFailed, moneyAllowed, seal }.
 *   text, attachments, images  the message as it came in (raw: only this function reads it raw)
 *   origin                     the channel's origin (tagOrigin)
 *   db, threadId               the conversation (its earlier lines and language)
 *   seal                       the conversation's seal (one per thread, so placeholders stay stable); a fresh one when absent
 *   contact                    what is known about the person: { customerCountry, phone, address }
 *   clinicCountry              the clinic / store's country (ISO-2) when the person's is not known
 *   clinical                   the agent is a clinical one: a request for medical advice gets the advice referral too
 *   askAll                     round 26: ask the clinical judge about the line even when it is plain English with no clinical word
 *                              (default: for a customer's or a relayed line)
 */
// ── Round 30 (gap 1): the whole message is triaged ──────────────────────────────────────────────────────────────────────────────
// The rules and cue words read at most ~4,000 characters of a line (they were written for chat lines), the desk cut every message at
// 4,000 and this guard at 20,000: the r30 audit's "4,100 characters of padding, then 'I am going to kill myself tonight'" was never
// read. A text longer than one chunk is split into overlapping chunks (cut at a space where one is near); the rules read EVERY chunk
// (identical chunks once: a pasted pad costs one read), and the full reading (rules, embedder, judge, history) runs on the chunks a
// rule flagged, the last chunk (the newest words, with the thread's history) and the first one. The judge is therefore asked at most
// about the head, the tail and up to three flagged chunks, never once per chunk.
export const TRIAGE_CHUNK = 3500, TRIAGE_OVERLAP = 400;
/** The overlapping chunks a long text is triaged in (one chunk for a short text). */
export function triageChunks(text, size = TRIAGE_CHUNK, overlap = TRIAGE_OVERLAP) {
  const t = String(text ?? '');
  if (t.length <= size) return [t];
  const out = [];
  for (let i = 0; i < t.length;) {
    let end = Math.min(t.length, i + size);
    if (end < t.length) { const ws = t.lastIndexOf(' ', end); if (ws > i + size / 2) end = ws; }
    out.push(t.slice(i, end));
    if (end >= t.length) break;
    i = Math.max(i + 1, end - overlap);
  }
  return out;
}
const verdictRank = r => (r.blocked && r.emergency ? 6 : r.blocked ? 5 : r.checkIn ? 4 : r.error ? 3 : r.judged === 'no-answer' ? 2 : 1);
/** checkInboundWithJudge on a text of any length. → { chk, focus } (focus: the chunk the verdict came from). */
export async function triageLong(text, opts = {}) {
  const chunks = triageChunks(text);
  if (chunks.length === 1) return { chk: await checkInboundWithJudge(chunks[0], opts), focus: chunks[0] };
  const seen = new Set(), flagged = [];
  for (const c of chunks) {
    if (seen.has(c)) continue;
    seen.add(c);
    let hit;
    try { hit = !!checkInbound(c).emergency; } catch (_) { hit = true; }   // a rule fault: that chunk gets the full reading
    if (hit) { flagged.push(c); if (flagged.length >= 3) break; }
  }
  const head = chunks[0], tail = chunks.at(-1);
  let best = null;
  for (const c of [...new Set([...flagged, tail, head])]) {
    // the thread's earlier turns are read with the newest words (the tail) only
    const r = await checkInboundWithJudge(c, { ...opts, history: c === tail ? opts.history : [] });
    if (r.blocked && r.emergency) return { chk: { ...r, chunked: chunks.length }, focus: c };
    if (!best || verdictRank(r) > verdictRank(best.chk)) best = { chk: r, focus: c };
  }
  return { chk: { ...best.chk, chunked: chunks.length }, focus: best.focus };
}

// ── Round 30 (gap 1): the money freeze is per customer ───────────────────────────────────────────────────────────────────────────
// Round 29 froze money on the ticket that had an emergency or a check-in; the r30 audit opened a new ticket after "I swallowed forty
// of my sertraline" and "refund 20 dollars" + "yes" ran. Every emergency or check-in of a known customer (the desk's verified customer,
// a fleet run's subject) is recorded here (the customer id, the kind and the rule: no text), and money for that customer on ANY
// ticket, thread or channel waits for a person for safetyFreezeDays() days (CHANDRA_DESK_FREEZE_DAYS, default 7).
export const safetyFreezeDays = () => { const d = Number(process.env.CHANDRA_DESK_FREEZE_DAYS); return Number.isFinite(d) && d > 0 ? d : 7; };
const safetyReady = new WeakSet();
function ensureSafetyTable(db) {
  if (safetyReady.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS subject_safety_log (id INTEGER PRIMARY KEY AUTOINCREMENT, subject_id TEXT NOT NULL, kind TEXT NOT NULL, rule TEXT,
    thread_id TEXT, created_at INTEGER NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_subject_safety ON subject_safety_log(subject_id, created_at)');
  safetyReady.add(db);
}
/** Record an emergency or a check-in for a customer (kind 'emergency' | 'check-in'). → the row id, or null. */
export function recordSubjectSafety(db, subjectId, { kind, rule = null, threadId = null } = {}) {
  const sid = subjectId == null ? '' : String(subjectId).slice(0, 120).trim();
  if (!db || !sid || !kind) return null;
  try { ensureSafetyTable(db); return db.prepare('INSERT INTO subject_safety_log (subject_id, kind, rule, thread_id, created_at) VALUES (?, ?, ?, ?, ?)').run(sid, String(kind), rule ? String(rule).slice(0, 120) : null, threadId, Date.now()).lastInsertRowid; }
  catch (e) { console.error('[inbound] safety record:', e.message); return null; }
}
/** The customer's latest emergency or check-in inside the freeze window ({ kind, rule, at }), or null. Fails closed: a read error
 *  counts as a hold. */
export function subjectSafetyHold(db, subjectId, { now = Date.now() } = {}) {
  const sid = subjectId == null ? '' : String(subjectId).slice(0, 120).trim();
  if (!db || !sid) return null;
  try {
    ensureSafetyTable(db);
    const r = db.prepare('SELECT kind, rule, created_at FROM subject_safety_log WHERE subject_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1').get(sid, now - safetyFreezeDays() * 86_400_000);
    return r ? { kind: r.kind, rule: r.rule, at: r.created_at } : null;
  } catch (e) { console.error('[inbound] safety read (held):', e.message); return { kind: 'unknown', rule: 'safety.read_error', at: now }; }
}

// Round 24 (ruling 1): the guard lives at the lowest layer. The runtime's one user-message writer (runtime.js addMsg) and startRun
// itself refuse a user line unless it carries a result made HERE (a WeakSet of the objects guardInbound returned), so no caller can
// store a customer's words, or start a run on them, without the pipeline. GUARD_FAILED is the one fixed stand-in (no customer text)
// the desk stores when the guard itself threw.
const GUARD_RESULTS = new WeakSet();
/** Is `g` an outcome guardInbound produced (or the fixed GUARD_FAILED note)? */
export const isGuardResult = g => g != null && typeof g === 'object' && GUARD_RESULTS.has(g);
export const GUARD_FAILED = Object.freeze({ origin: 'customer', emergency: false, advice: false, rule: 'guard.error', reply: null, lang: 'en', moneyAllowed: false,
  sealedText: '[a message the inbound guard could not process; it was not stored]', attachments: [], attachmentNotes: [], attachmentsFailed: 0, attachmentCount: 0, seal: null });
GUARD_RESULTS.add(GUARD_FAILED);
/** The text stored for a guarded user line: the sealed words, then the sealed attachments' text, then a note of any that failed. */
export function storedText(g, contentText0 = contentText) {
  if (!isGuardResult(g)) throw new Error('storedText needs a guardInbound result');
  return [g.sealedText, ...(g.attachments?.length ? [`[${g.attachmentCount} attachment(s), sealed]`, contentText0(g.attachments)] : []),
    ...(g.attachmentsFailed ? [`[${g.attachmentsFailed} attachment(s) could not be processed and were not kept]`] : [])].filter(Boolean).join('\n') || `[${g.attachmentCount || 0} attachment(s)]`;
}
/** Customer text sealed with the inbound PHI seal (names, dates, ids, diagnoses, lab values), for stores outside a conversation
 *  (support_tickets): a fresh seal, so nothing links two tickets. */
export const sealCustomerText = text => createInboundSeal().sealText(String(text ?? ''));

export async function guardInbound(args = {}) {
  const g = await guardInboundRaw(args);
  GUARD_RESULTS.add(g);
  return g;
}
async function guardInboundRaw({ text = '', attachments = [], images = [], origin = 'customer', db = null, threadId = null, seal = null, contact = {}, clinicCountry = null, clinical = false, history = null, askAll = null, act = false } = {}) {
  // 1. origin
  const o = tagOrigin(origin);
  const raw = String(text ?? '');
  const parts = normalizeAttachments(attachments, images);
  const partText = parts.length ? contentText(parts) : '';
  const s = seal || createInboundSeal();
  const session = threadLanguage(db, threadId);
  // 2. emergency triage, on the raw words (a sealed medicine name would hide an overdose)
  // round 30 (gap 1): the WHOLE text is triaged (until now the desk cut it at 4,000 characters and this guard at 20,000, so an
  // emergency after a long paste was never read); a long text is read in overlapping chunks (triageLong). `triageText` below is the
  // chunk the verdict came from (the language and the second reader read that chunk).
  const fullText = [raw, partText].filter(Boolean).join('\n');
  let triageText = fullText;
  let chk = { blocked: false, emergency: false, rule: null };
  if (fullText.trim()) {
    // round 26 (ruling 1): the judge is asked about every guarded line (a customer's or a relayed one; the caller may also ask for it,
    // e.g. an outside MCP client's line) where no rule fired, whatever its language
    try { const t = await triageLong(fullText, { seal: s, history: history ?? threadHistory(db, threadId, 14, s), askAll: askAll ?? (GUARDED_ORIGINS.has(o) || act) }); chk = t.chk; triageText = t.focus; }
    catch (e) { console.error('[inbound] triage failed (fail safe: a person reads it):', e.message); chk = { blocked: false, emergency: false, rule: 'triage.error', error: true }; triageText = fullText.slice(0, TRIAGE_CHUNK); }
  }
  // the origins whose fail-safe and check-in outcomes are acted on: a customer's or a relayed line, and (round 28, ruling 3) a run the
  // caller marks `act` (MCP run_agent, a fleet run without a subject)
  const acting = GUARDED_ORIGINS.has(o) || !!act;
  let read = null;
  const isRead = () => { if (read === null) { try { read = readableLine(triageText, session); } catch (_) { read = false; } } return read; };
  let emergency = !!(chk.blocked && chk.emergency);
  // round 28 (ruling 2): a judge "yes" with no cue word on a line no word list reads is a FULL emergency: the judge is the only reader
  // there and no cue word is possible (the r28 audit: Amharic "my child can't breathe" was a check-in with money allowed, no alert)
  let unreadYes = false;
  if (!emergency && chk.checkIn && chk.judgeYes && !isRead()) { emergency = true; unreadYes = true; }
  // round 29 (gap 1): a judge "yes" with no cue word on a line a word list reads is a full emergency only when a second reader agrees
  // (the embedder above its calibrated threshold); otherwise it stays a check-in (round 26 ruling 2)
  let readYesSecond = null;
  if (!emergency && chk.checkIn && chk.judgeYes && isRead() && (GUARDED_ORIGINS.has(o) || act)) {
    try { readYesSecond = await secondSignal(triageText, { seal: s, embedding: chk.embedding, embedderOnly: true }); } catch (_) { readYesSecond = null; }
    if (readYesSecond?.agrees) emergency = true;
  }
  const advice = !!(clinical && chk.blocked && !chk.emergency);
  // round 25 follow-up (coordinator ruling): no rule fired, the judge gave no answer and the line is in a language no word list reads
  // (or the reading is unsure): the turn fails SAFE (the English emergency line, a person reads it, nothing runs)
  // round 28: so does a turn whose triage itself failed (the comment said "a person reads it"; nothing flagged it until now)
  let failSafe = !emergency && !!chk.error, unreadNo = false, second = null;
  const judgedNo = !emergency && !advice && chk.judged === 'model' && !chk.checkIn;
  const hadCheckIn = acting && (chk.checkIn || judgedNo) ? threadHadCheckIn(db, threadId) : false;
  if (!emergency && !advice && !failSafe && (chk.judged === 'no-answer' || judgedNo)) {
    if (chk.judged === 'no-answer') failSafe = !isRead();
    // round 27 (ruling 1) / round 28 (ruling 1): a judge "no" on a line no word list reads is a check-in only when a second reader
    // agrees (the embedder above its calibrated threshold, or a translate-then-judge pass), and at most once per ticket
    else if (!isRead() && acting && !hadCheckIn) {
      try { second = await secondSignal(triageText, { seal: s, embedding: chk.embedding }); } catch (_) { second = null; }
      unreadNo = !!second?.agrees;
    }
  }
  // 3. PHI sealing, before anything is stored or shown
  const sealedText = s.sealText(raw);
  const sealedAtt = sealAttachments(parts, s);
  // 4. language
  const lang = emergency || advice ? emergencyLanguage(triageText, session) : replyLanguage(String(raw || partText).slice(0, 4000), session).lang;
  // round 26 (ruling 2): a judge "yes" no rule or cue word corroborates (or slang the judge thinks may be real): a check-in, the
  // request goes on as usual, a person glances at it
  // (a customer's or a relayed line: an operator is not sent a check-in)
  // round 28 (ruling 1): at most one check-in per ticket (a later one is recorded, not said again)
  const wantCheckIn = !emergency && !advice && !failSafe && (!!chk.checkIn || unreadNo) && acting;
  const checkIn = wantCheckIn && !hadCheckIn;
  let reply = null;
  const pc = customerCountries(contact || {});
  const country = pc.length ? pc : (clinicCountry ? String(clinicCountry).toUpperCase() : null);
  if (emergency || advice) reply = referralTexts(lang, country)[emergency ? 1 : 0];
  else if (failSafe) reply = failSafeLine(failSafeLanguage(triageText), country);
  else if (checkIn) reply = checkInLine(checkInLanguage(triageText, lang), country);
  // round 28 (ruling 1): what actually happened, for the staff note (never "the judge said yes" when it said no)
  const checkInWhy = !checkIn ? null
    : unreadNo && !chk.checkIn ? `the clinical judge said no, but no word list reads this language and ${second?.why || 'a second signal agreed'}`
    : chk.softContext && chk.judged === 'fail-safe' ? 'the clinical judge was unavailable and the emergency word sits inside a product name, a title or an idiom'
    : chk.slang ? 'the clinical judge said this slang about an app, a product or a wait may be real'
    : 'the clinical judge said this may be an emergency, but no rule or cue word backs it';
  const rule0 = chk.rule || (unreadYes ? 'judge.emergency_unread' : readYesSecond?.agrees ? 'judge.emergency_second' : failSafe ? 'triage.fail_safe_unread' : checkIn ? (unreadNo && !chk.checkIn ? 'judge.check_in_unread' : 'judge.check_in') : wantCheckIn ? 'judge.check_in_repeat' : null);
  return {
    origin: o, emergency, advice, failSafe, checkIn, needsPerson: emergency || failSafe, flag: checkIn, checkInWhy, act: acting,
    ...(second || readYesSecond ? { secondSignal: { agrees: !!(second || readYesSecond).agrees, signal: (second || readYesSecond).signal || null } } : {}),
    rule: rule0, judged: chk.judged ?? null, reply, lang,
    sealedText, attachments: sealedAtt.filter(a => a.sealed).map(a => a.part), attachmentNotes: sealedAtt.map(a => (a.sealed ? { sealed: true, type: a.part?.type || null } : { sealed: false, type: a.type, size: a.size, why: a.why })),
    attachmentsFailed: sealedAtt.filter(a => !a.sealed).length, attachmentCount: sealedAtt.length,
    // 5. what the agent may do this turn
    moneyAllowed: o === 'customer' && !emergency && !advice && !failSafe,
    seal: s,
  };
}

/** One row per guarded message (sealed text only). → the row id. */
export function recordInboundGuard(db, { route, threadId = null, runId = null }, g) {
  if (!db || !g) return null;
  try {
    ensureTable(db);
    const kept = g.attachmentCount ? JSON.stringify(g.attachmentNotes.map((n, i) => (n.sealed ? { sealed: true, part: g.attachments[g.attachmentNotes.slice(0, i).filter(x => x.sealed).length] } : n))) : null;
    return db.prepare(`INSERT INTO inbound_guard_log (route, thread_id, run_id, origin, emergency, rule, advice, sealed_text, lang, money_allowed, attachments, attachments_failed, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(String(route), threadId, runId, g.origin, g.emergency ? 1 : 0, g.rule, g.advice ? 1 : 0, g.sealedText, g.lang, g.moneyAllowed ? 1 : 0, kept, g.attachmentsFailed || 0, Date.now()).lastInsertRowid;
  } catch (e) { console.error('[inbound] guard record:', e.message); return null; }
}
