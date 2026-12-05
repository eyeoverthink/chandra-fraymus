/**
 * Clip edits in plain words (pure): "cut the first 3 seconds, slow the end down and fade out" → checked steps →
 * a timeline of source segments. No model and no ffmpeg here.
 *
 * Steps, applied in order to the clip as it stands after the step before:
 *   trim  {from, to}            keep only this part
 *   cut   {from, to}            remove this part
 *   speed {factor, from?, to?}  0.25–4 × on a part (the whole clip when no part is given)
 *   reverse {}                  play backwards
 *   loop  {times}               play 2–6 times
 *   fade  {in?, out?}           seconds of fade from / to black (and silence)
 *   mute  {}                    drop the sound
 *   crop  {format}              centre crop to 16:9, 9:16 or 1:1
 * Times are seconds in the clip as it stands at that step; a negative time counts from the end.
 *
 * The words are read by rules first (parseEdit). Only a clause the rules cannot read goes to a model, and its answer
 * is checked: every number it uses must be in the words (so it cannot invent where something happens), and an edit
 * that depends on what is IN the clip ("the part where she turns") is refused with that reason.
 */

export const STEP_KINDS = ['trim', 'cut', 'speed', 'reverse', 'loop', 'fade', 'mute', 'crop'];
export const FORMATS = ['16:9', '9:16', '1:1'];
export const MAX_STEPS = 12, MAX_SEGMENTS = 40, MAX_OUT_SECONDS = 180, MIN_OUT_SECONDS = 0.3;
const END_SHARE = 0.25, END_MIN = 1.5, END_MAX = 4; // "the end" / "the start" when no length is given: a quarter, 1.5–4 s

const NUM_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, half: 0.5, a: 1, an: 1 };
const num = s => (s == null ? null : NUM_WORDS[String(s).toLowerCase()] ?? Number(String(s).replace(',', '.')));
const TIME = String.raw`(\d+:\d{1,2}(?:\.\d+)?|\d+(?:[.,]\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|half|an?)`;
const UNIT = String.raw`\s*(?:s|secs?|seconds?)?`;
/** "1:05" → 65, "2.5" → 2.5, "three" → 3. */
export function seconds(t) {
  if (t == null) return null;
  const m = String(t).match(/^(\d+):(\d{1,2}(?:\.\d+)?)$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : num(t);
}

/** Pure: one clause in words → steps, or null when the rules cannot read it. */
export function parseClause(raw, duration) {
  const c = String(raw).toLowerCase().replace(/[“”"']/g, '').replace(/\s+/g, ' ').trim();
  if (!c) return [];
  const T = TIME + UNIT, out = [];
  let m;
  const span = (a, b) => [seconds(a), seconds(b)];
  // keep / remove the first or last N seconds
  if ((m = c.match(new RegExp(String.raw`^(?:cut|remove|drop|trim|chop|lose|skip|delete)(?: off| out)? (?:the )?(first|opening|last|final) ${T}`)))) {
    const n = seconds(m[2]); return [/first|opening/.test(m[1]) ? { kind: 'trim', from: n, to: null } : { kind: 'trim', from: 0, to: -n }];
  }
  if ((m = c.match(new RegExp(String.raw`^(?:keep|use|show)(?: only| just)? (?:the )?(first|last) ${T}`)))) {
    const n = seconds(m[2]); return [m[1] === 'first' ? { kind: 'trim', from: 0, to: n } : { kind: 'trim', from: -n, to: null }];
  }
  // shorten / tighten the opening or the ending by N
  if ((m = c.match(new RegExp(String.raw`^(?:shorten|tighten|trim|cut|shave)(?: down)? (?:the )?(opening|start|beginning|intro|ending|end|outro)(?: down)? by ${T}`)))) {
    const n = seconds(m[2]); return [/opening|start|beginning|intro/.test(m[1]) ? { kind: 'trim', from: n, to: null } : { kind: 'trim', from: 0, to: -n }];
  }
  // a part between two times
  const between = String.raw`(?:from |between )?${T}\s*(?:to|-|–|and|until|till)\s*${T}`;
  if ((m = c.match(new RegExp(String.raw`^(?:keep|use|trim(?: it)? to|only keep|just keep|keep only|keep just)(?: the part| the bit| only)? ${between}`)))) {
    const [a, b] = span(m[1], m[2]); return [{ kind: 'trim', from: a, to: b }];
  }
  if ((m = c.match(new RegExp(String.raw`^(?:cut|remove|drop|delete|skip)(?: out)?(?: the part| the bit)? ${between}`)))) {
    const [a, b] = span(m[1], m[2]); return [{ kind: 'cut', from: a, to: b }];
  }
  // speed
  const part = String.raw`(?: (?:for |of |in )?(?:the )?(?:(first|last) ${T}|(start|beginning|end|ending)|${between}))?`;
  const factorOf = s => {
    if (!s) return null;
    if (/half|50 ?%/.test(s)) return 0.5;
    if (/quarter|25 ?%/.test(s)) return 0.25;
    if (/twice|double/.test(s)) return 2;
    if (/triple|three times/.test(s)) return 3;
    const x = s.match(/(\d+(?:[.,]\d+)?)\s*(?:x|×|times)/); return x ? num(x[1]) : null;
  };
  const range = (mm, i) => {
    if (mm[i]) { const n = seconds(mm[i + 1]); return mm[i] === 'first' ? [0, n] : [-n, null]; }
    if (mm[i + 2]) { const n = Math.min(END_MAX, Math.max(END_MIN, +(duration * END_SHARE).toFixed(2))); return /start|beginning/.test(mm[i + 2]) ? [0, n, `"the ${mm[i + 2]}" read as the first ${n} s`] : [-n, null, `"the ${mm[i + 2]}" read as the last ${n} s`]; }
    if (mm[i + 3] != null) return [seconds(mm[i + 3]), seconds(mm[i + 4])];
    return [null, null];
  };
  if ((m = c.match(new RegExp(String.raw`^(?:slow(?: it)? down|slow motion|slo-?mo|slow)(?: the)?${part}(?: (?:to|by|at)? ?(.+))?$`)))) {
    const [from, to, note] = range(m, 1); const f = factorOf(m[6]);
    return [{ kind: 'speed', factor: f && f < 1 ? f : f && f > 1 ? +(1 / f).toFixed(3) : 0.5, from, to, ...(note ? { note } : {}) }];
  }
  if ((m = c.match(new RegExp(String.raw`^(?:speed(?: it)? up|fast forward|faster|make it faster)(?: the)?${part}(?: (?:to|by|at)? ?(.+))?$`)))) {
    const [from, to, note] = range(m, 1); const f = factorOf(m[6]);
    return [{ kind: 'speed', factor: f && f > 1 ? f : 2, from, to, ...(note ? { note } : {}) }];
  }
  if ((m = c.match(/^(?:play(?: it)? (?:at )?|make it )?(half|quarter|double|twice|\d+(?:[.,]\d+)?\s*(?:x|×))(?: the)? speed$/))) return [{ kind: 'speed', factor: factorOf(m[1]) }];
  if ((m = c.match(/^(?:play(?: it)? )?(twice|three times|\d+(?:[.,]\d+)?\s*(?:x|×|times)) (?:as )?(fast|slow(?:er)?)$/))) { const f = factorOf(m[1]); return [{ kind: 'speed', factor: m[2] === 'fast' ? f : +(1 / f).toFixed(3) }]; }
  // the rest
  if (/^(?:reverse(?: it)?|play(?: it)? backwards?|backwards?|rewind effect)$/.test(c)) return [{ kind: 'reverse' }];
  if ((m = c.match(/^(?:loop|repeat)(?: it)?(?: (\w+) times| (twice|three times))?$/))) return [{ kind: 'loop', times: m[2] === 'twice' ? 2 : m[2] ? 3 : m[1] ? num(m[1]) : 2 }];
  if (/^(?:mute(?: it)?|no sound|silence it|remove the (?:sound|audio)|drop the (?:sound|audio)|without sound)$/.test(c)) return [{ kind: 'mute' }];
  if ((m = c.match(new RegExp(String.raw`^fade(?: it)? (in|out|in and out)(?: over ${T})?$`)))) {
    const n = m[2] ? seconds(m[2]) : 1; return [{ kind: 'fade', ...(m[1] !== 'out' ? { in: n } : {}), ...(m[1] !== 'in' ? { out: n } : {}) }];
  }
  if ((m = c.match(/^(?:make it |crop(?: it)?(?: to)? |turn it )?(vertical|portrait|for phones|9:16|square|1:1|widescreen|landscape|16:9)$/))) {
    return [{ kind: 'crop', format: /vertical|portrait|phones|9:16/.test(m[1]) ? '9:16' : /square|1:1/.test(m[1]) ? '1:1' : '16:9' }];
  }
  return out.length ? out : null;
}

/** Pure: split an instruction into clauses ("…, then …", "… and …"). */
export function clauses(text) {
  return String(text).split(/\s*(?:[,;]|\.(?=\s|$)|\bthen\b|\band then\b|\band\b(?! (?:out|a half)\b))\s*/i).map(s => s.trim()).filter(Boolean);
}

/** Pure: the whole instruction by rules. {steps, unread:[clauses], notes}. */
export function parseEdit(text, duration) {
  const steps = [], unread = [], notes = [];
  for (const cl of clauses(text)) {
    if (/^(?:please|pls|can you|could you)$/i.test(cl)) continue;
    const s = parseClause(cl.replace(/^(?:please |can you |could you |and |then )+/i, ''), duration);
    if (s == null) unread.push(cl);
    else for (const x of s) { if (x.note) { notes.push(x.note); delete x.note; } steps.push(x); }
  }
  return { steps, unread, notes };
}

/** Words that point at what happens IN the clip — only eyes could turn those into times. */
const CONTENT = /\b(where|when|while|until|after|before)\b (?!\d)(?!the (?:first|last|start|end|beginning)\b)/i;

/** Model prompt for clauses the rules could not read. */
export function editMessages(text, duration) {
  const system = [
    'You turn a request to edit a video clip into edit steps. You cannot see the clip; you only know its length.',
    `The clip is ${duration.toFixed(2)} seconds long.`,
    'Reply with JSON only: {"steps": [...]} or {"refuse": "why"}.',
    'Step kinds: {"kind":"trim","from":s,"to":s} keep only that part; {"kind":"cut","from":s,"to":s} remove that part; {"kind":"speed","factor":0.25-4,"from":s,"to":s} (from/to optional); {"kind":"reverse"}; {"kind":"loop","times":2-6}; {"kind":"fade","in":s,"out":s}; {"kind":"mute"}; {"kind":"crop","format":"16:9"|"9:16"|"1:1"}.',
    'Times are seconds; a negative time counts back from the end; "to": null means to the end.',
    'Rules: use ONLY numbers that appear in the request (or 0, the clip length, 0.5 and 2 for slow and fast, 1 for a fade). If the request needs to know what happens in the clip (where someone turns, when the car arrives), reply {"refuse": "…"} saying which times are needed. Never guess a time.',
  ].join('\n');
  return [{ role: 'system', content: system }, { role: 'user', content: `Request: ${text}` }];
}

const finite = x => typeof x === 'number' && Number.isFinite(x);
/** Pure: validate and clamp steps. {ok, steps, fixes, reason}. `words` (optional) = the request, for number grounding. */
export function checkSteps(raw, duration, { words = null } = {}) {
  const obj = typeof raw === 'string' ? (() => { try { return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch (_) { return null; } })() : raw;
  if (obj && typeof obj.refuse === 'string') return { ok: false, steps: [], fixes: [], reason: obj.refuse.slice(0, 300) };
  const list = Array.isArray(obj?.steps) ? obj.steps : Array.isArray(obj) ? obj : null;
  if (!list) return { ok: false, steps: [], fixes: [], reason: 'not a list of steps' };
  if (!list.length) return { ok: false, steps: [], fixes: [], reason: 'no edit was asked for' };
  if (list.length > MAX_STEPS) return { ok: false, steps: [], fixes: [], reason: `${list.length} steps; at most ${MAX_STEPS}` };
  const allowed = new Set([0, 0.5, 1, 2, +duration.toFixed(2)]);
  if (words != null) for (const n of String(words).match(/\d+(?:[.,]\d+)?/g) || []) allowed.add(Number(n.replace(',', '.')));
  if (words != null) for (const [w, n] of Object.entries(NUM_WORDS)) if (new RegExp(`\\b${w}\\b`, 'i').test(words)) allowed.add(n);
  const fixes = [], steps = [];
  for (const s of list) {
    if (!s || !STEP_KINDS.includes(s.kind)) return { ok: false, steps: [], fixes, reason: `unknown step ${JSON.stringify(s?.kind ?? s)}` };
    for (const k of ['from', 'to', 'in', 'out', 'factor', 'times']) {
      if (s[k] == null) continue;
      if (!finite(s[k])) return { ok: false, steps: [], fixes, reason: `${s.kind}: ${k} is not a number` };
      if (words != null && !allowed.has(Math.abs(s[k])) && !allowed.has(+(1 / s[k]).toFixed(3)) && !allowed.has(+(duration - Math.abs(s[k])).toFixed(2))) {
        return { ok: false, steps: [], fixes, reason: `${s.kind} uses ${s[k]}, which is not in the request — give the times yourself` };
      }
    }
    const t = { kind: s.kind };
    if (s.kind === 'trim' || s.kind === 'cut') { t.from = s.from ?? 0; t.to = s.to ?? null; }
    if (s.kind === 'speed') {
      t.factor = Math.min(4, Math.max(0.25, s.factor ?? 1)); if (t.factor !== s.factor && s.factor != null) fixes.push(`speed ${s.factor} clamped to ${t.factor}`);
      if (t.factor === 1) { fixes.push('a speed of 1 changes nothing: left out'); continue; }
      t.from = s.from ?? null; t.to = s.to ?? null;
    }
    if (s.kind === 'loop') { t.times = Math.min(6, Math.max(2, Math.round(s.times ?? 2))); if (t.times !== s.times) fixes.push(`loop ${s.times ?? '?'} times → ${t.times}`); }
    if (s.kind === 'fade') { if (s.in) t.in = Math.min(5, Math.max(0.1, s.in)); if (s.out) t.out = Math.min(5, Math.max(0.1, s.out)); if (!t.in && !t.out) { fixes.push('a fade with no length: 1 s out'); t.out = 1; } }
    if (s.kind === 'crop') { if (!FORMATS.includes(s.format)) return { ok: false, steps: [], fixes, reason: `crop to ${s.format}? use 16:9, 9:16 or 1:1` }; t.format = s.format; }
    steps.push(t);
  }
  if (!steps.length) return { ok: false, steps: [], fixes, reason: 'no edit left once the steps were checked' };
  if (words != null) {
    const saysStart = /\b(open(?:ing)?|start|beginning|intro|first)\b/i.test(words), saysEnd = /\b(end(?:ing)?|outro|last|final|close)\b/i.test(words);
    for (const t of steps) {
      const [cutsStart, cutsEnd] = removedSides(t, duration);
      if (saysStart && !saysEnd && cutsEnd && !cutsStart) return { ok: false, steps: [], fixes, reason: 'that answer removes the end of the clip, but the words are about its start' };
      if (saysEnd && !saysStart && cutsStart && !cutsEnd) return { ok: false, steps: [], fixes, reason: 'that answer removes the start of the clip, but the words are about its end' };
    }
  }
  return { ok: true, steps, fixes };
}

/** Which ends of the clip a trim or cut removes: [start, end]. */
function removedSides(t, duration) {
  if (t.kind !== 'trim' && t.kind !== 'cut') return [false, false];
  const a = t.from == null ? 0 : t.from < 0 ? duration + t.from : t.from, b = t.to == null ? duration : t.to < 0 ? duration + t.to : t.to;
  return t.kind === 'trim' ? [a > 0.05, b < duration - 0.05] : [a < 0.05, b > duration - 0.05];
}

/** Pure: does this instruction depend on seeing the clip? (only when the rules could not read it) */
export const needsSeeing = text => CONTENT.test(String(text));

// ── timeline ──────────────────────────────────────────────────────────────────────────────────────────────────
// A clip is a list of source segments {a, b, f} played in order: source seconds a→b at speed f (output length (b-a)/f).

const lenOf = segs => segs.reduce((n, s) => n + (s.b - s.a) / s.f, 0);
const r3 = x => Math.round(x * 1000) / 1000;

/** Output time → resolved [from, to] inside a clip of length L (negative counts from the end, null = the end). */
function resolve(from, to, L) {
  let a = from == null ? 0 : from < 0 ? L + from : from;
  let b = to == null ? L : to < 0 ? L + to : to;
  a = Math.max(0, Math.min(L, a)); b = Math.max(0, Math.min(L, b));
  return [a, b];
}

/** Split the segment list at output time t (no-op at an existing boundary). */
function splitAt(segs, t) {
  const out = []; let pos = 0;
  for (const s of segs) {
    const len = (s.b - s.a) / s.f;
    if (t > pos + 1e-6 && t < pos + len - 1e-6) { const at = s.a + (t - pos) * s.f; out.push({ ...s, b: at }, { ...s, a: at }); }
    else out.push(s);
    pos += len;
  }
  return out;
}
/** The segments whose output span lies inside [a, b]. */
function within(segs, a, b) { let pos = 0; return segs.map(s => { const len = (s.b - s.a) / s.f, inside = pos >= a - 1e-6 && pos + len <= b + 1e-6; pos += len; return inside; }); }

/**
 * Pure: apply checked steps to a clip of `duration` seconds.
 * → {segments, reverse, mute, fade:{in,out}, crop, seconds, fixes} or {error}.
 */
export function buildTimeline(steps, duration) {
  let segs = [{ a: 0, b: duration, f: 1 }];
  const fixes = []; let reverse = false, mute = false, crop = null; const fade = { in: 0, out: 0 };
  for (const s of steps) {
    const L = lenOf(segs);
    if (s.kind === 'trim' || s.kind === 'cut') {
      const [a, b] = resolve(s.from, s.to, L);
      if (b - a < 0.05) return { error: `${s.kind} from ${r3(a)} to ${r3(b)} s is empty (the clip is ${r3(L)} s at that point)` };
      if (s.kind === 'cut' && a < 0.05 && b > L - 0.05) return { error: 'that cut removes the whole clip' };
      segs = splitAt(splitAt(segs, a), b);
      const inside = within(segs, a, b);
      segs = segs.filter((_, i) => (s.kind === 'trim' ? inside[i] : !inside[i]));
      if (s.to != null && (s.to < 0 ? L + s.to : s.to) > L + 0.05) fixes.push(`${s.kind} to ${s.to} s: the clip is only ${r3(L)} s, so it stops at the end`);
    } else if (s.kind === 'speed') {
      const [a, b] = resolve(s.from, s.to, L);
      segs = splitAt(splitAt(segs, a), b);
      const inside = within(segs, a, b);
      segs = segs.map((x, i) => (inside[i] ? { ...x, f: Math.min(4, Math.max(0.25, x.f * s.factor)) } : x));
    } else if (s.kind === 'loop') {
      if (reverse) { segs = [...segs].reverse().map(x => ({ ...x, rev: !x.rev })); reverse = false; }
      segs = Array.from({ length: s.times }, () => segs).flat();
    } else if (s.kind === 'reverse') reverse = !reverse;
    else if (s.kind === 'mute') mute = true;
    else if (s.kind === 'fade') { if (s.in) fade.in = s.in; if (s.out) fade.out = s.out; }
    else if (s.kind === 'crop') crop = s.format;
    if (segs.length > MAX_SEGMENTS) return { error: `the edit makes ${segs.length} pieces; at most ${MAX_SEGMENTS}` };
  }
  segs = segs.filter(x => x.b - x.a > 0.01).map(x => ({ ...x, a: r3(x.a), b: r3(x.b), f: r3(x.f) }));
  const total = r3(lenOf(segs));
  if (total < MIN_OUT_SECONDS) return { error: `the edit leaves ${total} s of clip` };
  if (total > MAX_OUT_SECONDS) return { error: `the edit makes ${total} s; at most ${MAX_OUT_SECONDS}` };
  if (fade.in + fade.out > total) { fixes.push('fades longer than the clip: shortened'); const k = total / (fade.in + fade.out) * 0.9; fade.in = r3(fade.in * k); fade.out = r3(fade.out * k); }
  return { segments: segs, reverse, mute, fade, crop, seconds: total, fixes };
}

/** Pure: atempo filters for a speed factor (each atempo takes 0.5–2). */
export function atempoChain(f) {
  const parts = []; let x = f;
  while (x > 2) { parts.push(2); x /= 2; }
  while (x < 0.5) { parts.push(0.5); x /= 0.5; }
  parts.push(+x.toFixed(4));
  return parts.map(p => `atempo=${p}`).join(',');
}

/** Pure: the ffmpeg filter graph for a timeline. {graph, vOut, aOut|null}. */
export function filterGraph(tl, { w, h, audio }) {
  const withAudio = audio && !tl.mute, lines = [], n = tl.segments.length;
  tl.segments.forEach((s, i) => {
    lines.push(`[0:v]trim=start=${s.a}:end=${s.b},setpts=(PTS-STARTPTS)/${s.f}${s.rev ? ',reverse' : ''}[v${i}]`);
    if (withAudio) lines.push(`[0:a]atrim=start=${s.a}:end=${s.b},asetpts=PTS-STARTPTS,${atempoChain(s.f)}${s.rev ? ',areverse' : ''}[a${i}]`);
  });
  const ins = tl.segments.map((_, i) => `[v${i}]${withAudio ? `[a${i}]` : ''}`).join('');
  lines.push(`${ins}concat=n=${n}:v=1:a=${withAudio ? 1 : 0}[vc]${withAudio ? '[ac]' : ''}`);
  const vf = [], af = [];
  if (tl.reverse) { vf.push('reverse'); af.push('areverse'); }
  if (tl.crop) {
    const [rw, rh] = tl.crop.split(':').map(Number);
    const cw = Math.min(w, Math.round(h * rw / rh)), ch = Math.min(h, Math.round(w * rh / rw));
    vf.push(`crop=${cw - (cw % 2)}:${ch - (ch % 2)}`);
  }
  if (tl.fade.in) { vf.push(`fade=t=in:st=0:d=${tl.fade.in}`); af.push(`afade=t=in:st=0:d=${tl.fade.in}`); }
  if (tl.fade.out) { const st = r3(tl.seconds - tl.fade.out); vf.push(`fade=t=out:st=${st}:d=${tl.fade.out}`); af.push(`afade=t=out:st=${st}:d=${tl.fade.out}`); }
  vf.push('format=yuv420p');
  lines.push(`[vc]${vf.join(',')}[vo]`);
  if (withAudio) lines.push(`[ac]${af.length ? af.join(',') : 'anull'}[ao]`);
  return { graph: lines.join(';'), vOut: '[vo]', aOut: withAudio ? '[ao]' : null };
}

/** Pure: what the steps do, in words, for the reply. */
export function describeSteps(steps) {
  const t = x => (x == null ? 'the end' : x < 0 ? `${-x} s before the end` : `${x} s`);
  return steps.map(s => ({
    trim: () => `keep ${t(s.from)} to ${t(s.to)}`, cut: () => `cut ${t(s.from)} to ${t(s.to)}`,
    speed: () => `${s.factor < 1 ? `slow to ${s.factor}×` : `speed up ${s.factor}×`}${s.from != null || s.to != null ? ` from ${t(s.from ?? 0)} to ${t(s.to)}` : ''}`,
    reverse: () => 'play backwards', loop: () => `loop ${s.times} times`, mute: () => 'no sound',
    fade: () => [s.in ? `fade in ${s.in} s` : '', s.out ? `fade out ${s.out} s` : ''].filter(Boolean).join(' and '), crop: () => `crop to ${s.format}`,
  }[s.kind]())).join('; ');
}
