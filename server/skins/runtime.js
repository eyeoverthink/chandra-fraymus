// Skin runtime: runs a validated skin's beats in order. Gates run rule-first (in listed order), then model gates; a model
// gate never runs after a rule failure and never overrides one. A failed judge forks a new take from the named beat with
// the failure reasons injected, up to maxTakes re-takes (1 + maxTakes takes in all), then the item stays a draft.
import { validateSkin } from './schema.js';
import { capabilityNames, getCapability } from './capabilities.js';
import { mintKeyframe } from './keyframes.js';

// ── tiny whitelist evaluator for `when` (no eval, no Function) ──────────────────────────────────────────────────────
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
function tokenize(src) {
  const out = []; const re = /\s*(?:(\d+(?:\.\d+)?)|("[^"]*"|'[^']*')|([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)|(&&|\|\||>=|<=|==|!=|>|<|!|\(|\)))/y;
  let i = 0;
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    re.lastIndex = i; const m = re.exec(src);
    if (!m) throw new Error(`when: unexpected character at ${i} in "${src}"`);
    if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ t: 'str', v: m[2].slice(1, -1) });
    else if (m[3] !== undefined) out.push({ t: 'id', v: m[3] });
    else out.push({ t: 'op', v: m[4] });
    i = re.lastIndex;
  }
  return out;
}
export function evalWhen(src, env) {
  const toks = tokenize(String(src)); let p = 0;
  const peek = () => toks[p], isOp = v => peek()?.t === 'op' && peek().v === v;
  const lookup = path => {
    const segs = path.split('.');
    if (segs.some(s => FORBIDDEN.has(s))) throw new Error(`when: forbidden name "${path}"`);
    if (!Object.hasOwn(env, segs[0])) throw new Error(`when: unknown name "${segs[0]}"`);
    let v = env[segs[0]];
    for (const s of segs.slice(1)) { v = v !== null && typeof v === 'object' && Object.hasOwn(v, s) ? v[s] : undefined; }
    return v;
  };
  function primary() {
    const t = toks[p++];
    if (!t) throw new Error('when: unexpected end');
    if (t.t === 'num' || t.t === 'str') return t.v;
    if (t.t === 'id') { if (t.v === 'true') return true; if (t.v === 'false') return false; return lookup(t.v); }
    if (t.t === 'op' && t.v === '(') { const v = or(); if (!isOp(')')) throw new Error('when: missing )'); p++; return v; }
    throw new Error(`when: unexpected "${t.v}"`);
  }
  function not() { if (isOp('!')) { p++; return !not(); } return cmp(); }
  function cmp() {
    const a = primary();
    const t = peek();
    if (t?.t === 'op' && ['>=', '<=', '>', '<', '==', '!='].includes(t.v)) {
      p++; const b = primary();
      switch (t.v) {
        case '>=': return a >= b; case '<=': return a <= b; case '>': return a > b; case '<': return a < b;
        case '==': return a === b; default: return a !== b;
      }
    }
    return a;
  }
  function and() { let v = not(); while (isOp('&&')) { p++; const r = not(); v = v && r; } return v; }
  function or() { let v = and(); while (isOp('||')) { p++; const r = and(); v = v || r; } return v; }
  const result = or();
  if (p < toks.length) throw new Error(`when: unexpected "${toks[p].v}"`);
  return !!result;
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const fill = (s, inputs) => String(s).replace(/\{\{\s*inputs\.([A-Za-z_]\w*)\s*\}\}/g, (_, k) => {
  const v = Object.hasOwn(inputs || {}, k) ? inputs[k] : '';
  return Array.isArray(v) ? v.join(', ') : v == null ? '' : String(v);
});

async function runGates(beat, ctxBase) {
  const gates = [...beat.gates.filter(g => g.kind === 'rule'), ...beat.gates.filter(g => g.kind === 'model')];
  const verdicts = []; let ruleFailed = false;
  for (const g of gates) {
    if (g.kind === 'model' && ruleFailed) { verdicts.push({ id: g.id, kind: 'model', pass: false, notRun: true, skipped: true, reasons: [] }); continue; }
    const cap = g.kind === 'model' ? getCapability('model.rubric') : getCapability(g.use);
    const ctx = { ...ctxBase, gate: g, min: g.min, ...(g.kind === 'model' ? { rubric: fill(g.rubric, ctxBase.inputs) } : {}) };
    let r;
    try { r = (await cap(ctx)) || {}; } catch (e) { r = { pass: false, reasons: [`${g.id}: ${e.message}`] }; }
    let pass = r.pass === true && !r.notRun;
    const reasons = Array.isArray(r.reasons) ? [...r.reasons] : [];
    if (g.kind === 'model' && pass && typeof g.min === 'number' && typeof r.score === 'number' && r.score < g.min) { pass = false; reasons.push(`${g.id}: score ${r.score} below ${g.min}`); }
    if (!pass && reasons.length === 0) reasons.push(`${g.id}: ${r.notRun ? 'did not run' : 'failed'}`);
    if (g.kind === 'rule' && !pass) ruleFailed = true;
    verdicts.push({ id: g.id, kind: g.kind, use: g.use, pass, ...(typeof r.score === 'number' ? { score: r.score } : {}), ...(r.notRun ? { notRun: true } : {}), ...(r.blocked ? { blocked: true } : {}), reasons });
  }
  return verdicts;
}

/**
 * Run a skin. Beats run in order; a first beat that returns an array fans out into one item per element (the rest of the
 * beats then run once per item, sequentially). maxTakes counts re-takes: take 1 is the first try, so up to 1 + maxTakes takes.
 */
export async function runSkin(skin, inputs = {}, { onKeyframe, now } = {}) {
  const v = validateSkin(skin, { capabilities: capabilityNames() });
  if (!v.ok) throw new Error(v.errors.join('; '));
  const beats = skin.beats, on = new Set(skin.keyframes?.on || []);
  const keyframes = [];
  const keyframe = (beatId, item, verdicts) => {
    const id = mintKeyframe({ skinId: skin.id, beatId, itemKey: item.key, verdicts, take: item.take, ...(now ? { now } : {}) });
    if (id) { keyframes.push(id); onKeyframe?.(id); }
  };
  const call = (use, ctx) => getCapability(use)(ctx);

  async function runItem(item, startIdx, minFork) {
    let i = startIdx, prev = item.output, score = typeof prev?.score === 'number' ? prev.score : undefined, verdicts = [], reasons = [];
    const snap = new Map(); // prev and score as they were when each beat was reached, restored on a fork
    for (let j = 0; j < startIdx; j++) snap.set(j, { prev: undefined, score: undefined }); // beats run before the item loop
    while (i < beats.length) {
      const beat = beats[i];
      snap.set(i, { prev, score });
      if (beat.when !== undefined) {
        const env = { score, inputs, all_gates_passed: verdicts.length > 0 && verdicts.every(x => x.pass), category_blocked: verdicts.some(x => x.blocked || (x.use === 'judge.blockedCategories' && !x.pass)) };
        if (!evalWhen(beat.when, env)) {
          if (beat.else === 'draft') { item.status = 'draft'; return; }
          i++; continue;
        }
      }
      if (beat.step) {
        const out = await call(beat.step.use, { inputs, prev, item, take: item.take, reasons, beat, step: beat.step });
        prev = out; item.output = out;
        if (typeof out?.score === 'number') score = out.score;
        if (on.has(`${beat.id}.done`)) keyframe(beat.id, item, verdicts);
      }
      if (beat.gates) {
        verdicts = await runGates(beat, { inputs, prev, item, take: item.take, reasons });
        item.verdicts = verdicts;
        if (verdicts.every(x => x.pass)) {
          if (on.has(`${beat.id}.pass`)) keyframe(beat.id, item, verdicts);
        } else {
          reasons = verdicts.filter(x => !x.pass && !x.skipped).flatMap(x => x.reasons);
          const f = beat.onFail, max = f?.maxTakes ?? 2;
          if (f?.action === 'fork_take' && item.take <= max) {
            item.take++;
            const to = Math.max(beats.findIndex(b => b.id === f.from), minFork), s = snap.get(to);
            // validateSkin refuses a later fork target; this guard keeps a skin built around it from crashing the run
            if (!s) { item.status = 'draft'; item.reasons = [...reasons, `fork target ${f.from} not reached`]; return; }
            i = to; ({ prev, score } = s);
            verdicts = []; continue;
          }
          item.status = 'draft'; item.reasons = reasons; return;
        }
      }
      i++;
    }
    item.status = 'done'; item.reasons = [];
  }

  let items = [];
  try {
    const first = beats[0], head = { key: '0', take: 1, status: 'pending', output: undefined, verdicts: [], reasons: [] };
    let startIdx = 0, minFork = 0;
    if (first.step) {
      const out = await call(first.step.use, { inputs, prev: undefined, item: head, take: 1, reasons: [], beat: first, step: first.step });
      if (Array.isArray(out)) {
        items = out.map((o, n) => ({ key: String(o?.id ?? o?.key ?? n), take: 1, status: 'pending', output: o, verdicts: [], reasons: [] }));
        startIdx = 1; minFork = 1;
      } else { head.output = out; items = [head]; startIdx = 1; }
    } else items = [head];
    for (const item of items) {
      try { await runItem(item, startIdx, minFork); }
      catch (e) { item.status = 'failed'; item.reasons = [e.message]; }
    }
  } catch (e) {
    return { status: 'failed', items: [{ key: '0', take: 1, status: 'failed', reasons: [e.message], verdicts: [] }], takes: 1, keyframes, error: e.message };
  }
  const status = items.some(x => x.status === 'failed') ? 'failed' : items.some(x => x.status === 'draft') ? 'draft' : 'done';
  return { status, items, takes: items.reduce((m, x) => Math.max(m, x.take), 1), keyframes };
}
