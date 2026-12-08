// Topic clustering and the explainable 0-100 score. Pure and deterministic: no model calls, no clock reads
// (callers pass `now`). Rows are deduped per (source,url), so velocity counts NEW distinct signals by seenAt.
// A topic is a STORY seen across sources: clustering uses the headline (title). topicText (the query / subreddit
// that found the item) is only a fallback for the story text and feeds `fit`.

export const DEFAULT_WEIGHTS = { velocity: 0.25, acceleration: 0.2, spread: 0.2, lead: 0.15, fit: 0.2, saturation: -0.2 };

export const WINDOW_MS = 30 * 60_000;       // "recent" window
export const BASELINE_MS = 6 * 60 * 60_000; // longest span used for the topic's own baseline
export const EARLY_SOURCES = new Set(['reddit', 'bluesky', 'hn']);
export const SATURATION_UPLOADS = 5;        // YouTube uploads at which saturation reaches 1

const STOP_WORDS = `a an the and or but of to in on at by for with from as is are was were be been it its this that these those
 about into over after before up down out off new via vs will can could just not no all any more some
 ship ships shipped shipping release releases released releasing launch launches launched launching announce announces announced
 announcing unveil unveils unveiled drop drops dropped introduces introduced introducing roll rolls rolled rolling now today says say said
 how what why who when where you your we our they their i my me`.split(/\s+/).filter(Boolean);

// Light stemming: plural s/es, -ing, -ed, trailing e (so release/released/releasing meet).
function stem(w) {
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  else if (w.length > 4 && /(s|x|z|ch|sh)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  if (w.length > 3 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}
const STOP = new Set(STOP_WORDS.flatMap(w => [w, stem(w)]));

const tokens = text => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean).map(stem);
const contentTokens = text => [...new Set(tokens(text).filter(w => !STOP.has(w)))];

// Order-independent: the (up to) 3 longest content words, ties alphabetical, then sorted for the key.
export function topicKey(text) {
  let words = contentTokens(text);
  if (!words.length) words = [...new Set(tokens(text))];
  return words.sort((a, b) => b.length - a.length || (a < b ? -1 : 1)).slice(0, 3).sort().join(' ');
}

// Live signals and store history rows go through the same function: title first, then topicText, then the stored key.
const storyText = s => s.title || s.topicText || s.topicKey || '';
const storyTokens = s => { const c = contentTokens(storyText(s)); return c.length ? c : [...new Set(tokens(storyText(s)))]; };
const itemId = s => (s.url != null ? `${s.source}\n${s.url}` : null);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;

// Same story: Jaccard >= 0.5 or >= 3 shared content words.
function sameStory(a, b) {
  const B = new Set(b);
  const shared = a.filter(w => B.has(w)).length;
  if (!shared) return false;
  return shared >= 3 || shared / (a.length + b.length - shared) >= 0.5;
}

// Greedy and deterministic: signals sorted by (seenAt, url, source); each joins the first topic whose seed headline matches.
export function clusterSignals(signals) {
  const list = (signals || []).filter(s => storyText(s)).slice()
    .sort((a, b) => (a.seenAt ?? 0) - (b.seenAt ?? 0) || String(a.url ?? '').localeCompare(String(b.url ?? '')) || String(a.source).localeCompare(String(b.source)));
  const topics = [];
  for (const s of list) {
    const tk = storyTokens(s);
    let t = topics.find(x => sameStory(tk, x.tokens));
    if (!t) { t = { key: topicKey(storyText(s)), label: storyText(s), signals: [], sources: new Set(), firstSeen: Infinity, tokens: tk }; topics.push(t); }
    t.signals.push(s);
    t.sources.add(s.source);
    if (Number.isFinite(s.seenAt) && s.seenAt < t.firstSeen) t.firstSeen = s.seenAt;
  }
  return topics.map(t => ({ ...t, firstSeen: Number.isFinite(t.firstSeen) ? t.firstSeen : null }));
}

export function scoreTopic(topic, history = [], cfg = DEFAULT_WEIGHTS, { niche = '', triggers = [], now = Date.now() } = {}) {
  const w = { ...DEFAULT_WEIGHTS, ...(cfg || {}) };
  const seedTokens = topic.tokens || contentTokens(topic.label);
  // The topic's own signals: its cluster plus any matching history rows, deduped per (source,url).
  const seen = new Set();
  const mine = [];
  for (const s of [...(topic.signals || []), ...(history || []).filter(h => sameStory(storyTokens(h), seedTokens))]) {
    const id = itemId(s);
    if (id) { if (seen.has(id)) continue; seen.add(id); }
    if (Number.isFinite(s.seenAt) && s.seenAt <= now) mine.push(s);
  }

  const winStart = now - WINDOW_MS;
  const recent = mine.filter(s => s.seenAt > winStart).length;
  const prev = mine.filter(s => s.seenAt > winStart - WINDOW_MS && s.seenAt <= winStart).length;
  const older = mine.filter(s => s.seenAt <= winStart && s.seenAt > now - BASELINE_MS);
  const oldest = older.reduce((m, s) => Math.min(m, s.seenAt), winStart);
  const windows = clamp(Math.ceil((winStart - oldest) / WINDOW_MS), 1, BASELINE_MS / WINDOW_MS);
  const baseRate = older.length / windows; // signals per 30-min window, before the recent one

  // Velocity: recent count vs the topic's own baseline (log2 ratio, 3 doublings = full), blended with raw volume.
  const velocity = clamp(0.7 * clamp(Math.log2((recent + 1) / (baseRate + 1)) / 3, 0, 1) + 0.3 * clamp(recent / 10, 0, 1), 0, 1);
  // Acceleration: this window vs the previous one.
  const acceleration = clamp((recent - prev) / (recent + prev + 1), 0, 1);

  const sources = new Set(mine.map(s => s.source));
  const spread = clamp(sources.size / 4, 0, 1);

  const ytUploads = new Set(mine.filter(s => s.source === 'youtube').map((s, i) => s.url ?? `#${i}`)).size;
  const saturation = clamp(ytUploads / SATURATION_UPLOADS, 0, 1);
  const early = [...sources].filter(s => EARLY_SOURCES.has(s)).length;
  const lead = clamp(early / 2, 0, 1) * (1 - saturation);

  // fit: niche + trigger words vs the story words and the queries/subreddits that surfaced it.
  const want = new Set([...contentTokens(niche), ...(triggers || []).flatMap(t => contentTokens(t?.value ?? t))]);
  const have = new Set([...seedTokens, ...mine.flatMap(s => contentTokens(s.topicText))]);
  const fit = want.size ? clamp([...want].filter(x => have.has(x)).length / Math.min(want.size, Math.max(have.size, 1)), 0, 1) : 0;

  const parts = { velocity, acceleration, spread, lead, fit, saturation };
  const raw = 100 * Object.keys(parts).reduce((a, k) => a + (w[k] || 0) * parts[k], 0);
  const out = {};
  for (const k of Object.keys(parts)) out[k] = round(parts[k], 4);
  return { score: round(clamp(raw, 0, 100), 2), parts: out };
}
