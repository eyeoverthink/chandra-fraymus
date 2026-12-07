/**
 * Clearance — a `clearance.json` beside every finished song: what made it, from which seed, the hashes of the files
 * delivered, a lyric originality self-check, and a signed SVA-ER/1 receipt over all of it (Chandra's own receipt key,
 * server/fleet/receipts.js — read API only: signingKey, publicKey, verifyReceipt).
 *
 * Why (R3 audit 2026-12-07, client 6 D5): clearability was unproven — no record of model, seed or lineage, no
 * originality check, nothing a label could verify. What this proves and what it does not:
 *   proves   — these exact files (SHA-256) and this lineage record were signed by this Chandra, with the seed and model
 *              named, and the lyrics shared no run of `n` words with any other song in the local index beyond `maxShare`.
 *   does not — that the model's training data is clear (ACE-Step's is unaudited), or that the melody is original (an
 *              audio fingerprint against a catalogue needs the label's catalogue). Both are said in the file itself.
 */
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';
import { mintSvaEr1 } from '@eyeoverthink/sva-gate/receipt';
import { signingKey, publicKey, verifyReceipt } from '../fleet/receipts.js';

const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const wordsOf = s => String(s || '').toLowerCase().replace(/\[[^\]]*\]/g, ' ').match(/[a-z0-9][a-z0-9']*/g)?.map(w => w.replace(/'/g, '')) || [];

/** The set of `n`-word runs in a text (section tags dropped). Pure. */
export function ngrams(text, n = 5) {
  const w = wordsOf(text), out = new Set();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' '));
  return out;
}

/**
 * Lyric originality against a local index of other lyrics ([{ id, lyrics }]): the share of this song's distinct
 * `n`-grams found in each other text. A chorus repeated inside the song counts once. Pure.
 * @returns {{ ok, n, maxShare, against, worst: { id, share, examples } | null, method }}
 */
export function lyricOriginality(lyrics, index = [], { n = 5, maxShare = 0.2 } = {}) {
  const mine = ngrams(lyrics, n);
  if (!mine.size) return { ok: true, n, maxShare, against: 0, ngrams: 0, worst: null, method: `no ${n}-word runs to compare (instrumental or very short lyrics)` };
  let worst = null, against = 0;
  for (const other of index) {
    if (!other?.lyrics) continue; against++;
    const theirs = ngrams(other.lyrics, n), shared = [...mine].filter(g => theirs.has(g));
    const share = shared.length / mine.size;
    if (!worst || share > worst.share) worst = { id: other.id, share: +share.toFixed(3), examples: shared.slice(0, 3) };
  }
  return { ok: !worst || worst.share <= maxShare, n, maxShare, against, ngrams: mine.size, worst,
    method: `distinct ${n}-word runs of the lyrics looked up in ${against} other lyric text${against === 1 ? '' : 's'} on this machine; at most ${Math.round(maxShare * 100)} % may be shared with any one` };
}

/**
 * Build and sign the clearance of one song.
 * @param song      { id, title }
 * @param files     [{ path, role }] — the delivered files (master WAV, MP3, AAC, cut-downs…); each is hashed
 * @param lineage   the lineage record (object) or the path of lineage.json
 * @param index     [{ id, lyrics }] other lyrics on this machine, for the originality check
 * @returns the clearance object (write it as clearance.json)
 */
export function buildClearance({ song, model, seed = null, files = [], lineage = null, lyrics = '', instrumental = false, recall = null, index = [], sfx = null, now = new Date() }) {
  const hashed = files.filter(f => f?.path && existsSync(f.path)).map(f => { const b = readFileSync(f.path); return { name: basename(f.path), role: f.role || null, bytes: b.length, sha256: sha256(b) }; });
  const lineageBytes = lineage == null ? null : typeof lineage === 'string' && existsSync(lineage) ? readFileSync(lineage) : Buffer.from(JSON.stringify(lineage));
  const lineageSha256 = lineageBytes ? sha256(lineageBytes) : null;
  const originality = instrumental ? { ok: true, method: 'instrumental: no lyrics' } : lyricOriginality(lyrics, index.filter(x => x.id !== song.id));
  const rSan = { kind: 'music.clearance', songId: String(song.id), title: song.title || null, model: model?.name || String(model || ''), seed: seed ?? null,
    lineageSha256, files: hashed.map(f => ({ name: f.name, sha256: f.sha256 })), lyricsOriginal: !!originality.ok, lyricsWorstShare: originality.worst?.share ?? 0,
    lyricRecall: recall ?? null };
  const ts = now.toISOString();
  const events = [
    { kind: 'song.composed', ts, actor: 'chandra', data: { model: rSan.model, seed: rSan.seed, lineageSha256 } },
    { kind: 'song.delivered', ts, actor: 'chandra', data: { files: rSan.files } },
    { kind: 'lyrics.originality', ts, actor: 'chandra', data: { ok: !!originality.ok, against: originality.against ?? 0, worstShare: rSan.lyricsWorstShare, n: originality.n ?? null } },
  ];
  if (sfx) events.push({ kind: 'sfx.provenance', ts, actor: 'chandra', data: { synthesized: true, note: String(sfx).slice(0, 200) } });
  const { receipt, deliverable } = mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `clearance_${song.id}`, rSan, events, keypair: signingKey(), issuedAt: ts });
  return {
    spec: 'chandra-clearance/1', madeAt: ts, song: { id: song.id, title: song.title || null },
    model: { name: rSan.model, licence: model?.licence || null, trainingData: model?.trainingData || 'not audited: the model\'s training data is not known to be cleared' },
    seed: rSan.seed, lineageSha256, files: hashed, lyrics: { instrumental: !!instrumental, recall, originality },
    sfx: sfx ? { synthesized: true, note: sfx } : null,
    notProven: ['that the model\'s training data is cleared', 'that the melody is original (no audio fingerprint against a catalogue was run)'],
    receipt, deliverable, publicKey: publicKey(),
  };
}

/**
 * Check a clearance: the receipt is intact and signed by this Chandra, its statement is the clearance's own, and (when
 * `dir` holds the files) every file still hashes to what was signed. Never throws.
 */
export function verifyClearance(clearance, { dir = null } = {}) {
  try {
    const v = verifyReceipt(clearance.receipt, clearance.deliverable);
    const signed = JSON.parse(clearance.deliverable);
    const problems = [];
    if (!v.ok) problems.push(`receipt: ${v.reason || v.outcome}`);
    if (signed.songId !== String(clearance.song?.id)) problems.push('the signed statement names another song');
    const byName = new Map((signed.files || []).map(f => [f.name, f.sha256]));
    if (dir) for (const f of clearance.files || []) {
      const p = `${dir}/${f.name}`; if (!existsSync(p)) { problems.push(`${f.name} is missing`); continue; }
      if (sha256(readFileSync(p)) !== byName.get(f.name)) problems.push(`${f.name} has changed since it was signed`);
    }
    return { ok: problems.length === 0, problems, receipt: { ok: v.ok, outcome: v.outcome, deliverable: v.deliverable } };
  } catch (e) { return { ok: false, problems: [e.message], receipt: null }; }
}
