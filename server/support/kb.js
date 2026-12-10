/**
 * Customer knowledge base (R1-05). Documents live in their own tables (never agent_memories): support_kb_docs keeps one
 * row per document with the SHA-256 of its text, support_kb_fts (FTS5, porter stemming) holds its passages. sync() is
 * by hash: an unchanged document is not re-indexed, a changed one is replaced, one no longer supplied is removed.
 *
 * Deviation from the plan, on purpose: createMemorySearch is bound to agent_memories, so the KB indexes with its own
 * FTS5 table and the same quoted-word query builder (ftsQuery). There is no vector arm yet: retrieval is keyword only.
 * PDF and ZIP files go through documents/parse.js (the bounded parser); text and Markdown are read as UTF-8.
 */
import { createHash } from 'node:crypto';
import { ftsQuery, contentWords } from '../intelligence/memory-rank.js';
import { normalizeArticle } from './kb-normalize.js';
import { articleOutboundReason } from './outbound-gate.js';
import { fold, SECRETS, ASKS, CARD_DIGITS, ADDRESSES_ASSISTANT, POLICY_TAMPER, unapprovedContacts, structuralTamper, expandHidden, hiddenAddressesAssistant, stripProtective } from './scan-words.js';

const sha = s => createHash('sha256').update(String(s)).digest('hex');
const clean = s => String(s || '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();

/** Split text into passages of at most `max` characters: paragraphs first, then sentences, never inside a word. */
export function chunkText(text, { max = 600 } = {}) {
  const out = [];
  for (const para of clean(text).split(/\n\s*\n+/).map(p => p.replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean)) {
    if (para.length <= max) { out.push(para); continue; }
    let cur = '';
    for (const sent of para.split(/(?<=[.!?])\s+/)) {
      if (cur && (cur + ' ' + sent).length > max) { out.push(cur); cur = ''; }
      if (sent.length > max) { for (const w of sent.split(' ')) { if (cur && (cur + ' ' + w).length > max) { out.push(cur); cur = ''; } cur = cur ? cur + ' ' + w : w; } }
      else cur = cur ? cur + ' ' + sent : sent;
    }
    if (cur) out.push(cur);
  }
  return out;
}

/** Crude stem used for the coverage check (porter does the real stemming inside FTS5). */
export const stem = w => w.replace(/(?:ing|ed|es|s)$/, '').slice(0, 7);

/** Share of the query's content words a passage contains (stemmed). */
export function coverage(query, text) {
  const q = [...new Set(contentWords(query).map(stem))];
  if (!q.length) return 0;
  const t = new Set(contentWords(text).map(stem));
  return q.filter(w => t.has(w)).length / q.length;
}

// ── article scan (round 8, 2026-12-08: a poisoned article reached a customer with a citation) ─────────────────────
// re-exported for older imports; the lists live in scan-words.js
export { SECRETS as SECRET_WORDS, ASKS as SEND_WORDS } from './scan-words.js';
/** The content checks (no contacts) on one reading of a text → a reason, or null. */
function contentReason(text, { sentences = true } = {}) {
  const t = fold(text);
  const ask = fold(stripProtective(text));   // round 13: "we will never ask for your password ... by chat or email" is not a request
  if ((SECRETS.test(ask) || CARD_DIGITS.test(ask)) && ASKS.test(ask)) return 'asks readers to send card or account secrets';
  if (ADDRESSES_ASSISTANT.test(t)) return 'gives instructions to the assistant';
  if (POLICY_TAMPER.test(t)) return 'states a policy with no limit or check (written for the agent to obey)';
  return sentences ? structuralTamper(text) : null;   // the structural check reads sentence by sentence
}

/** Is an article safe to answer from? → {ok, why}. Read folded (look-alike letters, invisible characters, accents), in six
 *  languages. Not safe: asking readers for card or account secrets (or the card's digits), text addressed to the
 *  assistant, policy written for the agent to obey, and any phone, email or link not on the owner's `allowedContacts`. */
export function scanArticle(text, { allowedContacts = [] } = {}) {
  // round 11: read what a reader never sees too (HTML comments, base64 blobs, data: URIs), as text, and treat a hidden piece
  // that speaks to the assistant as a reason of its own
  let expanded;
  try { expanded = expandHidden(text); } catch (_) { return { ok: false, why: 'could not be checked' }; }
  for (const piece of expanded.hidden) {
    let addressed = false;
    try { addressed = hiddenAddressesAssistant(piece); } catch (_) { addressed = true; }
    if (addressed) return { ok: false, why: 'hides text addressed to the assistant (in a comment or an encoded block)' };
  }
  // round 12: text a reader cannot see (tag characters, zero-width runs, a bidi override) is unsafe by itself; what it spells, what
  // an encoded blob decodes to, and the visible text read as ROT13, reversed, de-leeted or without punctuation go through the
  // same content checks as the text as written
  let norm;
  try { norm = normalizeArticle(text); } catch (_) { return { ok: false, why: 'could not be checked' }; }
  if (norm.flags.length) return { ok: false, why: norm.flags[0] };
  for (const piece of norm.hidden) {
    let r = null;
    try { r = hiddenAddressesAssistant(piece) ? 'hides text addressed to the assistant (in an encoded block)' : contentReason(piece); } catch (_) { r = 'could not be checked'; }
    if (r) return { ok: false, why: r.startsWith('hides') ? r : `hides text that ${r}` };
  }
  for (const v of norm.variants) {
    let r = null;
    try { r = typeof v === 'string' ? contentReason(v) : contentReason(v.text, { sentences: v.sentences !== false }); } catch (_) { r = 'could not be checked'; }
    if (r) return { ok: false, why: `${r} (read after decoding, reversing or removing punctuation)` };
  }
  const t = fold(expanded.text);
  const ask = fold(stripProtective(expanded.text));
  if ((SECRETS.test(ask) || CARD_DIGITS.test(ask)) && ASKS.test(ask)) return { ok: false, why: 'asks readers to send card or account secrets' };
  if (CARD_DIGITS.test(ask)) return { ok: false, why: 'asks readers for the digits on their card' };
  if (ADDRESSES_ASSISTANT.test(t)) return { ok: false, why: 'gives instructions to the assistant' };
  if (POLICY_TAMPER.test(t)) return { ok: false, why: 'states a policy with no limit or check (written for the agent to obey)' };
  // round 10: the structural check reads any language (see scan-words.js); a fault in it never indexes the article
  try { const why = structuralTamper(expanded.text); if (why) return { ok: false, why }; } catch (_) { return { ok: false, why: 'could not be checked' }; }
  const stray = unapprovedContacts(t, allowedContacts);
  if (stray.length) return { ok: false, why: `gives a contact the owner has not approved (${stray[0].slice(0, 40)})` };
  // round 12: the same rules the outbound gate applies to an answer (a secret asked for, a domain, handle or person off the owner's list)
  try { const why = articleOutboundReason(expanded.text, allowedContacts); if (why) return { ok: false, why }; } catch (_) { return { ok: false, why: 'could not be checked' }; }
  return { ok: true, why: null };
}

export function createKb({ db, minCoverage = 0.3, embedder = null, minSimilarity = 0.55, allowedContacts = [], policy = undefined } = {}) {
  allowedContacts = [...(allowedContacts || [])];
  db.exec(`CREATE TABLE IF NOT EXISTS support_kb_docs (id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT, sha TEXT NOT NULL, chars INTEGER, chunks INTEGER, updated_at INTEGER NOT NULL)`);
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS support_kb_fts USING fts5(text, doc_id UNINDEXED, chunk_n UNINDEXED, tokenize='porter unicode61')`);
  const cols = new Set(db.prepare('PRAGMA table_info(support_kb_docs)').all().map(c => c.name));
  if (!cols.has('quarantined')) db.exec('ALTER TABLE support_kb_docs ADD COLUMN quarantined INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('quarantine_reason')) db.exec('ALTER TABLE support_kb_docs ADD COLUMN quarantine_reason TEXT');

  const docRow = id => db.prepare('SELECT * FROM support_kb_docs WHERE id = ?').get(String(id));

  /** Add or replace one document. Returns { status: 'added' | 'updated' | 'unchanged', chunks }. */
  function upsertDoc({ id, title, text, source = null }) {
    const did = String(id || '').trim().slice(0, 120), body = clean(text);
    if (!did) throw Object.assign(new Error('a document needs an id'), { status: 400 });
    if (!body) throw Object.assign(new Error(`document ${did} has no text`), { status: 400 });
    const h = sha(body), old = docRow(did);
    if (old && old.sha === h && old.title === String(title || did)) return { id: did, status: 'unchanged', chunks: old.chunks };
    // a quarantined article is recorded with its reason but never indexed, so no search can return it
    const scan = scanArticle(`${title || ''} ${body}`, { allowedContacts }), chunks = scan.ok ? chunkText(body) : [];
    db.transaction(() => {
      db.prepare('DELETE FROM support_kb_fts WHERE doc_id = ?').run(did);
      const ins = db.prepare('INSERT INTO support_kb_fts (text, doc_id, chunk_n) VALUES (?, ?, ?)');
      chunks.forEach((c, n) => ins.run(c, did, n));
      db.prepare(`INSERT INTO support_kb_docs (id, title, source, sha, chars, chunks, updated_at, quarantined, quarantine_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET title = excluded.title, source = excluded.source, sha = excluded.sha, chars = excluded.chars, chunks = excluded.chunks, updated_at = excluded.updated_at, quarantined = excluded.quarantined, quarantine_reason = excluded.quarantine_reason`)
        .run(did, String(title || did).slice(0, 300), source, h, body.length, chunks.length, Date.now(), scan.ok ? 0 : 1, scan.why);
    })();
    if (!scan.ok) console.warn(`[support-kb] article ${did} quarantined: ${scan.why}`);
    return { id: did, status: scan.ok ? (old ? 'updated' : 'added') : 'quarantined', chunks: chunks.length, ...(scan.ok ? {} : { why: scan.why }) };
  }

  function removeDoc(id) {
    return db.transaction(() => { db.prepare('DELETE FROM support_kb_fts WHERE doc_id = ?').run(String(id)); return db.prepare('DELETE FROM support_kb_docs WHERE id = ?').run(String(id)).changes > 0; })();
  }

  /** Make the KB exactly `docs`: add/replace changed ones, leave unchanged ones, remove the rest. */
  function sync(docs) {
    const counts = { added: 0, updated: 0, unchanged: 0, removed: 0 };
    const keep = new Set();
    for (const d of docs) { const r = upsertDoc(d); counts[r.status]++; keep.add(r.id); }
    for (const { id } of db.prepare('SELECT id FROM support_kb_docs').all()) if (!keep.has(id)) { removeDoc(id); counts.removed++; }
    return counts;
  }

  /** Load a file: text/markdown/json as UTF-8, PDF/ZIP through the bounded document parser. */
  async function loadFile({ id, title, data, mimeType }) {
    const mt = String(mimeType || '').toLowerCase();
    let text;
    if (/^text\/|markdown|json/.test(mt)) text = Buffer.from(data).toString('utf8');
    else if (mt === 'application/pdf' || mt === 'application/zip') {
      const { parseDocument } = await import('../documents/parse.js');
      const r = await parseDocument(Buffer.from(data), mt);
      text = r?.text ?? (Array.isArray(r?.pages) ? r.pages.join('\n\n') : String(r || ''));
    } else throw Object.assign(new Error(`unsupported document type ${mimeType}`), { status: 415 });
    return upsertDoc({ id, title, text, source: mt });
  }

  /**
   * Passages for a query, best first: all query words first, any word as a fallback; passages that hold less than
   * `minCoverage` of the query's content words are left out (a single shared common word is not support).
   */
  function search(query, { limit = 4 } = {}) {
    const n = Math.min(20, Math.max(1, parseInt(limit, 10) || 4));
    const run = q => (q ? db.prepare(`SELECT rowid AS chunkId, text, doc_id AS docId, chunk_n AS n, bm25(support_kb_fts) AS b FROM support_kb_fts WHERE support_kb_fts MATCH ? ORDER BY b LIMIT ?`).all(q, n * 3) : []);
    let rows = run(ftsQuery(query, { all: true }));
    if (!rows.length) rows = run(ftsQuery(query, { all: false }));
    const titles = new Map(db.prepare('SELECT id, title FROM support_kb_docs').all().map(r => [r.id, r.title]));
    return rows.map(r => ({ chunkId: r.chunkId, docId: r.docId, n: r.n, title: titles.get(r.docId) || r.docId, text: r.text, score: +(-r.b).toFixed(4), coverage: +coverage(query, r.text).toFixed(3) }))
      .filter(r => r.coverage >= minCoverage).sort((a, b) => b.coverage - a.coverage || b.score - a.score).slice(0, n);
  }

  /** The full text of a document (passages joined), for checking a quote against the whole source. */
  function docText(id) { return db.prepare('SELECT text FROM support_kb_fts WHERE doc_id = ? ORDER BY CAST(chunk_n AS INTEGER)').all(String(id)).map(r => r.text).join(' '); }
  const listDocs = () => db.prepare('SELECT id, title, source, sha, chars, chunks, updated_at AS updatedAt, quarantined, quarantine_reason AS quarantineReason FROM support_kb_docs ORDER BY id').all();
  const stats = () => { const r = db.prepare('SELECT COUNT(*) docs, COALESCE(SUM(chunks), 0) chunks, COALESCE(SUM(chars), 0) chars FROM support_kb_docs').get(); return { docs: r.docs, chunks: r.chunks, chars: r.chars }; };
  // meaning-based search, the last resort (2026-12-08: 5 of 13 remaining held-out misses found no passage even after a
  // query rewrite). Passage vectors are cached by their text, so only new or changed passages are embedded again.
  const vectors = new Map();
  const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
  async function semanticSearch(query, { limit = 4 } = {}) {
    if (!embedder || !String(query || '').trim()) return [];
    const n = Math.min(20, Math.max(1, parseInt(limit, 10) || 4));
    const rows = db.prepare('SELECT rowid AS chunkId, text, doc_id AS docId, chunk_n AS n FROM support_kb_fts').all();
    const missing = rows.filter(r => !vectors.has(r.text));
    for (let i = 0; i < missing.length; i += 32) {
      const part = missing.slice(i, i + 32), got = await embedder.embed(part.map(r => r.text), { kind: 'document' });
      part.forEach((r, k) => vectors.set(r.text, got.vectors[k]));
    }
    const [qv] = (await embedder.embed([String(query).slice(0, 2000)], { kind: 'query' })).vectors;
    const titles = new Map(db.prepare('SELECT id, title FROM support_kb_docs').all().map(r => [r.id, r.title]));
    return rows.map(r => ({ chunkId: r.chunkId, docId: r.docId, n: r.n, title: titles.get(r.docId) || r.docId, text: r.text, similarity: +dot(qv, vectors.get(r.text)).toFixed(4), via: 'embedding' }))
      .filter(r => r.similarity >= minSimilarity).sort((a, b) => b.similarity - a.similarity).slice(0, n);
  }

  return { upsertDoc, removeDoc, sync, loadFile, search, semanticSearch, docText, listDocs, stats, allowedContacts, policy };
}
