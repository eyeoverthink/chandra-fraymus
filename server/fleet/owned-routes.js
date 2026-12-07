/**
 * Owned routes — pure learning and matching (no database). The agency's skill-first routing and learned binders
 * (eyeoverthink-agency Phases 10–12), aimed at Chandra's tools.
 *
 * An example is a finished run whose whole job was one tool call: { task, tool, args }. Two examples of the same tool
 * whose tasks differ only in one stretch of words give a FRAME: the shared words, a slot {x} for the stretch, and each
 * argument written as a template over the slot ("a 3d map of {x}"). A new task that fits the frame word for word gets
 * the call with the slot filled from its own words — no value is ever invented.
 */

export const MAX_SLOT_TOKENS = 12;   // a slot binds a value (a place, an address), not a whole request
export const MIN_LITERAL_TOKENS = 2; // a frame must say something of its own besides the slot
export const SHAPE_SHARE = 0.75;     // a slot feature is part of the shape when this share of the examples have it

/** Words with their character spans; lowercase for matching, original text kept for arguments. */
export function tokens(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/[\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*/gu)) out.push({ w: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length });
  return out;
}
const words = (text) => tokens(text).map(t => t.w);
const spanText = (text, toks, i, j) => (j > i ? String(text).slice(toks[i].start, toks[j - 1].end) : '');

/** Longest common prefix and suffix of two word lists that leave both middles non-empty. */
function align(a, b) {
  let p = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0; while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  // both middles must be non-empty; give back shared words until they are
  while (p + s >= Math.min(a.length, b.length) && (p || s)) { if (s) s--; else p--; }
  return { p, s, m1: [p, a.length - s], m2: [p, b.length - s] };
}

/** Express an argument value as a template over the slot text, or null when it does not contain it. */
function argTemplate(value, slot) {
  if (typeof value !== 'string' || !slot) return null;
  const i = value.toLowerCase().indexOf(slot.toLowerCase());
  if (i < 0) return null;
  return { before: value.slice(0, i), after: value.slice(i + slot.length) };
}
const sameTemplate = (a, b) => a && b && a.before.toLowerCase() === b.before.toLowerCase() && a.after.toLowerCase() === b.after.toLowerCase();

/**
 * Try to induce a frame from two examples of the same tool. Returns null with no frame, or
 * { tool, prefix, suffix, templates: {arg: {before, after}}, constants: {arg: value} }.
 */
export function induce(e1, e2) {
  if (!e1 || !e2 || e1.tool !== e2.tool) return null;
  const t1 = tokens(e1.task), t2 = tokens(e2.task), w1 = t1.map(t => t.w), w2 = t2.map(t => t.w);
  const { p, s, m1, m2 } = align(w1, w2);
  if (p + s < MIN_LITERAL_TOKENS) return null;
  if (m1[1] - m1[0] > MAX_SLOT_TOKENS || m2[1] - m2[0] > MAX_SLOT_TOKENS) return null;
  const slot1 = spanText(e1.task, t1, m1[0], m1[1]), slot2 = spanText(e2.task, t2, m2[0], m2[1]);
  if (!slot1 || !slot2 || slot1.toLowerCase() === slot2.toLowerCase()) return null;
  const a1 = e1.args || {}, a2 = e2.args || {};
  const keys = Object.keys(a1).sort();
  if (keys.join() !== Object.keys(a2).sort().join()) return null;
  const templates = {}, constants = {};
  for (const k of keys) {
    const x = argTemplate(a1[k], slot1), y = argTemplate(a2[k], slot2);
    if (x || y) { if (!sameTemplate(x, y)) return null; templates[k] = x; }
    else if (JSON.stringify(a1[k]) === JSON.stringify(a2[k])) constants[k] = a1[k];
    else return null;
  }
  if (!Object.keys(templates).length) return null; // the slot must feed an argument, or the frame learned nothing
  return { tool: e1.tool, prefix: w1.slice(0, p), suffix: w1.slice(w1.length - s), templates, constants };
}

export const frameKey = (f) => `${f.tool}|${f.prefix.join(' ')}|{x}|${f.suffix.join(' ')}|${JSON.stringify(f.templates)}|${JSON.stringify(f.constants)}`;
export const frameText = (f) => [...f.prefix, '{x}', ...f.suffix].join(' ');

/**
 * The shape a frame's slot takes in its examples (agency Phase 11's structural gates): the words every example's slot
 * shares, and how many numbers each holds when they all hold the same count. Measured 2026-12-07: "what is {x}" learned
 * from "17 times 23", "46 times 12"… also took "the capital of Australia" to the calculator — the shape (the word
 * "times", two numbers) tells them apart. Null with fewer than two slots.
 */
export function slotShape(slots) {
  const list = (slots || []).filter(Boolean);
  if (list.length < 2) return null;
  const parts = list.map(s => tokens(s).map(t => t.w));
  const isNum = (w) => /^\d+(?:[.,]\d+)*$/.test(w);
  // a word or a number count belongs to the shape when at least SHAPE_SHARE of the slots have it (all of them with two
  // or three slots): one stray example — "the capital of Australia" under the sums — must not erase the gate
  const need = Math.max(2, Math.ceil(list.length * SHAPE_SHARE));
  const tally = new Map();
  for (const p of parts) for (const w of new Set(p.filter(w => !isNum(w)))) tally.set(w, (tally.get(w) || 0) + 1);
  const words = [...tally].filter(([, c]) => c >= need).map(([w]) => w);
  const counts = new Map();
  for (const p of parts) { const c = p.filter(isNum).length; counts.set(c, (counts.get(c) || 0) + 1); }
  const [top, topN] = [...counts].sort((a, b) => b[1] - a[1])[0];
  const numbers = top > 0 && topN >= need ? top : null;
  return { words, numbers };
}

export function fitsShape(shape, slot) {
  if (!shape) return true;
  const w = tokens(slot).map(t => t.w);
  if (!shape.words.every(x => w.includes(x))) return false;
  if (shape.numbers != null && w.filter(x => /^\d+(?:[.,]\d+)*$/.test(x)).length !== shape.numbers) return false;
  return true;
}

/** If the task fits the frame, the tool call it implies: { tool, args, slot }. Else null. */
export function match(frame, task) {
  const t = tokens(task), w = t.map(x => x.w), { prefix, suffix } = frame;
  const n = w.length - prefix.length - suffix.length;
  if (n < 1 || n > MAX_SLOT_TOKENS) return null;
  for (let i = 0; i < prefix.length; i++) if (w[i] !== prefix[i]) return null;
  for (let i = 0; i < suffix.length; i++) if (w[w.length - suffix.length + i] !== suffix[i]) return null;
  const slot = spanText(task, t, prefix.length, prefix.length + n);
  if (!fitsShape(frame.shape, slot)) return null;
  const args = { ...frame.constants };
  for (const [k, tpl] of Object.entries(frame.templates)) args[k] = `${tpl.before}${slot}${tpl.after}`;
  return { tool: frame.tool, args, slot };
}

/** The frame whose literal words cover most of the task (the most specific). Frames: [{...frame, id}] */
export function bestMatch(frames, task) {
  let best = null;
  for (const f of frames) {
    const m = match(f, task); if (!m) continue;
    const lit = f.prefix.length + f.suffix.length;
    if (!best || lit > best.literal) best = { frame: f, ...m, literal: lit };
  }
  return best;
}

/** Same tool and same arguments (strings compared without case or surrounding space). */
export function sameCall(a, b) {
  if (!a || !b || a.tool !== b.tool) return false;
  const norm = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : JSON.stringify(v));
  const ka = Object.keys(a.args || {}).sort(), kb = Object.keys(b.args || {}).sort();
  return ka.join() === kb.join() && ka.every(k => norm(a.args[k]) === norm(b.args[k]));
}

/** Learn every frame supported by at least `minSupport` examples with different slot values. */
export function learnFrames(examples, { minSupport = 2 } = {}) {
  const byTool = new Map();
  for (const e of examples) { if (!byTool.has(e.tool)) byTool.set(e.tool, []); byTool.get(e.tool).push(e); }
  const frames = new Map();
  for (const list of byTool.values()) {
    const recent = list.slice(-200); // bound the pairwise work per tool
    for (let i = 0; i < recent.length; i++) for (let j = i + 1; j < recent.length; j++) {
      const f = induce(recent[i], recent[j]); if (!f) continue;
      const key = frameKey(f);
      if (!frames.has(key)) frames.set(key, { ...f, key, support: new Set(), slots: new Map(), runs: new Set() });
      const fr = frames.get(key);
      for (const e of [recent[i], recent[j]]) { const m = match(fr, e.task); if (m && sameCall(m, e)) { fr.support.add(m.slot.toLowerCase()); fr.slots.set(m.slot.toLowerCase(), m.slot); if (e.run) fr.runs.add(e.run); } }
    }
  }
  return [...frames.values()].filter(f => f.support.size >= minSupport)
    .map(f => ({ ...f, support: f.support.size, slots: [...f.slots.values()].slice(0, 20), shape: slotShape([...f.slots.values()]), runs: [...f.runs] }));
}

export const MAX_CONSTANT_CHARS = 24;
/** Every string argument either appears in the task word for word, or is a short constant (an enum such as "human"). */
export function grounded(args, task) {
  const t = String(task || '').toLowerCase();
  for (const v of Object.values(args || {})) {
    if (typeof v === 'string' && v.length > MAX_CONSTANT_CHARS && !t.includes(v.trim().toLowerCase())) return false;
    if (v && typeof v === 'object' && !grounded(v, task)) return false;
  }
  return true;
}

/** The words of a task, for exact-wording routes ("Where exactly is…?" asked five times). */
export const taskKey = (task) => tokens(task).map(t => t.w).join(' ');

/**
 * Exact routes: a task worded the same way and answered by the same TOOL at least `minSupport` times, with no example
 * of a different tool for that wording. Differently phrased arguments to the same tool that both worked are not a
 * disagreement; the newest arguments are kept. Returns [{ key, tool, args, support, runs }].
 */
export function learnExact(examples, { minSupport = 2 } = {}) {
  const byKey = new Map();
  for (const e of examples) {
    const k = taskKey(e.task); if (!k) continue;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(e);
  }
  const out = [];
  for (const [key, list] of byKey) {
    if (list.length < minSupport) continue;
    const tool = list[0].tool;
    if (!list.every(e => e.tool === tool)) continue; // the same words led to different tools: not owned
    const last = list[list.length - 1];
    if (!grounded(last.args, last.task)) continue; // a model's own prose is not something the system owns
    out.push({ key, tool, args: last.args, support: list.length, runs: list.map(e => e.run).filter(Boolean) });
  }
  return out;
}
