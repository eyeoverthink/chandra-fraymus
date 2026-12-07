// Chandra (Yang) — Tier-W Zero-Import WebAssembly Skill Sandbox & FRYM-SKILL/1 Compiler/Verifier
// Zero external dependencies. Runs pure math / formula skills inside `WebAssembly.Instance(mod, {})`
// in < 1ms with ZERO fs, ZERO net, ZERO env imports by mathematical construction.
//
// Also compiles verified formulas into real WebAssembly 1.0 `f64` bytecode, seals them into signed
// Sovereign `.wasm` Cartridges (`FRYM-SKILL/1`), and independently verifies cartridges minted by
// FRAYMUS OS (Yin) or another machine — unlocking true Evidence Tier T5 (cross-signer reproduction)!

import {
  buildCartridgeV2,
  generateCartridgeIdentity,
  parseCartridgeSections,
  verifyCartridgeV2,
} from '../fraymus/encoding/wasm.js';

function uleb128(v) {
  const out = [];
  let n = v >>> 0;
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n !== 0) b |= 0x80;
    out.push(b);
  } while (n !== 0);
  return out;
}

function f64Bytes(val) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, Number(val), true);
  return Array.from(new Uint8Array(buf));
}

function sectionBytes(id, body) {
  return [id, ...uleb128(body.length), ...body];
}

function encodeStr(s) {
  const b = Array.from(new TextEncoder().encode(s));
  return [...uleb128(b.length), ...b];
}

// ── Recursive-Descent Arithmetic Parser -> WebAssembly 1.0 Stack Bytecode (f64) ──
// Supports +, -, *, /, unary -, parentheses, numeric literals, and named parameters (e.g. a, b, x, y, price, pct).

function tokenizeFormula(expr) {
  const tokens = [];
  const s = String(expr || '').trim();
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i++; continue; }
    if ('+-*/()'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < s.length && /[0-9.eE+-]/.test(s[j])) {
        if ((s[j] === '+' || s[j] === '-') && j > i && s[j - 1] !== 'e' && s[j - 1] !== 'E') break;
        j++;
      }
      const num = Number(s.slice(i, j));
      if (!Number.isFinite(num)) throw new Error(`Invalid numeric literal in formula: ${s.slice(i, j)}`);
      tokens.push({ type: 'num', value: num });
      i = j;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let j = i;
      while (j < s.length && /[a-zA-Z0-9_]/.test(s[j])) j++;
      tokens.push({ type: 'ident', value: s.slice(i, j) });
      i = j;
      continue;
    }
    throw new Error(`Unsupported character "${ch}" in formula.`);
  }
  return tokens;
}

/**
 * Compile an arithmetic formula like `price * (1 - pct / 100)` with ordered `params = ['price', 'pct']`
 * into a spec-valid, ZERO-IMPORT WebAssembly 1.0 binary exporting `eval(f64...) -> f64`.
 */
export function compileFormulaToWasm(formula, params = ['x']) {
  const paramList = Array.isArray(params) && params.length > 0 ? params.map(String) : ['x'];
  if (paramList.length > 8) throw new Error('Formula supports at most 8 f64 parameters.');
  const paramIndex = new Map(paramList.map((p, idx) => [p, idx]));
  const tokens = tokenizeFormula(formula);
  if (tokens.length === 0) throw new Error('Empty formula cannot be compiled to WASM.');

  let pos = 0;
  const code = [];
  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++];

  function parseExpr() {
    parseTerm();
    while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      parseTerm();
      code.push(op === '+' ? 0xa0 : 0xa1); // f64.add / f64.sub
    }
  }

  function parseTerm() {
    parseUnary();
    while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/')) {
      const op = consume().value;
      parseUnary();
      code.push(op === '*' ? 0xa2 : 0xa3); // f64.mul / f64.div
    }
  }

  function parseUnary() {
    if (peek()?.type === 'op' && peek().value === '-') {
      consume();
      parseUnary();
      code.push(0x9a); // f64.neg
      return;
    }
    if (peek()?.type === 'op' && peek().value === '+') {
      consume();
      parseUnary();
      return;
    }
    parsePrimary();
  }

  function parsePrimary() {
    const t = peek();
    if (!t) throw new Error('Unexpected end of formula.');
    if (t.type === 'num') {
      consume();
      code.push(0x44, ...f64Bytes(t.value)); // f64.const
      return;
    }
    if (t.type === 'ident') {
      consume();
      if (!paramIndex.has(t.value)) {
        throw new Error(`Unknown identifier "${t.value}" in formula (declared params: [${paramList.join(', ')}]).`);
      }
      code.push(0x20, ...uleb128(paramIndex.get(t.value))); // local.get idx
      return;
    }
    if (t.type === 'op' && t.value === '(') {
      consume();
      parseExpr();
      const close = consume();
      if (!close || close.type !== 'op' || close.value !== ')') {
        throw new Error('Missing closing parenthesis ")" in formula.');
      }
      return;
    }
    throw new Error(`Unexpected token ${JSON.stringify(t)} in formula.`);
  }

  parseExpr();
  if (pos !== tokens.length) {
    throw new Error(`Trailing unexpected token ${JSON.stringify(tokens[pos])} in formula.`);
  }
  code.push(0x0b); // end

  // Build valid WebAssembly 1.0 module: Type, Function, Export("eval"), Code
  const typeBody = [0x01, 0x60, ...uleb128(paramList.length), ...paramList.map(() => 0x7c), 0x01, 0x7c]; // (f64...) -> f64
  const funcBody = [0x01, 0x00];
  const exportBody = [0x01, ...encodeStr('eval'), 0x00, 0x00];
  const fnBody = [0x00, ...code]; // 0 locals
  const codeBody = [0x01, ...uleb128(fnBody.length), ...fnBody];

  const wasm = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...sectionBytes(0x01, typeBody),
    ...sectionBytes(0x03, funcBody),
    ...sectionBytes(0x07, exportBody),
    ...sectionBytes(0x0a, codeBody),
  ]);
  if (!WebAssembly.validate(wasm)) {
    throw new Error('Compiled formula WASM module failed WebAssembly.validate().');
  }
  return wasm;
}

/**
 * Execute an exported function from a ZERO-IMPORT WebAssembly 1.0 binary (Tier-W Sandbox).
 * Strictly rejects any binary containing a WASM Import Section (id === 0x02).
 */
export function runWasmSkillZeroImport(wasmBuf, exportName = 'eval', args = []) {
  const u = wasmBuf instanceof Uint8Array ? wasmBuf : new Uint8Array(wasmBuf);
  if (!WebAssembly.validate(u)) {
    throw new Error('WASM skill binary failed WebAssembly.validate().');
  }
  const sections = parseCartridgeSections(u);
  if (sections.some((s) => s.sectionId === 0x02)) {
    throw new Error('Tier-W security gate rejected WASM binary with non-zero imports.');
  }
  const t0 = performance.now();
  const mod = new WebAssembly.Module(u);
  const inst = new WebAssembly.Instance(mod, {});
  const fn = inst.exports[exportName];
  if (typeof fn !== 'function') {
    throw new Error(`WASM skill does not export function "${exportName}".`);
  }
  const numericArgs = args.map((a) => Number(a));
  const value = fn(...numericArgs);
  const elapsed_ms = Number((performance.now() - t0).toFixed(4));
  return { ok: true, export_name: exportName, args: numericArgs, value, elapsed_ms, sandbox: 'tier-w-zero-import' };
}

/**
 * Pure Hollow-Control check for numeric skill examples: verifies every example matches within epsilon
 * AND ensures no constant stand-in or single-input echo passes all examples!
 */
export function evaluateHollowControl(examples, run1, run2, epsilon = 1e-6) {
  if (!Array.isArray(examples) || examples.length < 2) {
    return { tier: 'T0', why: 'need at least 2 distinct examples for Hollow Control' };
  }
  const close = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= epsilon * Math.max(1, Math.abs(b));
  for (let i = 0; i < examples.length; i++) {
    if (!close(run1[i], examples[i].expect)) {
      return { tier: 'T0', why: `example ${i + 1} failed (got ${run1[i]}, expected ${examples[i].expect})` };
    }
  }
  // Stand-in 1: constant output
  const constantPass = examples.every((ex) => close(examples[0].expect, ex.expect));
  if (constantPass) {
    return { tier: 'T1', why: 'all examples share the same expected value (constant stand-in fools test)' };
  }
  // Stand-in 2: echo any single input argument unchanged
  const argCount = (examples[0].args || []).length;
  for (let p = 0; p < argCount; p++) {
    if (examples.every((ex) => close(Number(ex.args[p]), ex.expect))) {
      return { tier: 'T1', why: `identity echo of arg[${p}] passes all examples` };
    }
  }
  // Determinism check (T4)
  const deterministic = examples.every((_, i) => run1[i] === run2[i]);
  return deterministic
    ? { tier: 'T4', why: 'all examples pass, Hollow Control rejects constant/echo stand-ins, and 2 clean WASM runs agree' }
    : { tier: 'T2', why: 'all examples pass Hollow Control, but second run differed' };
}

/**
 * Compile an adopted/crystallized formula skill into a signed, portable `FRYM-SKILL/1` `.wasm` Cartridge
 * carrying real executable zero-import WASM 1.0 bytecode + `fraymus.route` + `fraymus.evidence` + Ed25519 signature.
 */
export function exportAdoptedSkillToWasm({
  name,
  frame = '',
  formula,
  params = ['x'],
  examples = [],
  identity = null,
  note = '',
} = {}) {
  const codeWasm = compileFormulaToWasm(formula, params);
  const run1 = examples.map((ex) => runWasmSkillZeroImport(codeWasm, 'eval', ex.args).value);
  const run2 = examples.map((ex) => runWasmSkillZeroImport(codeWasm, 'eval', ex.args).value);
  const evidence = evaluateHollowControl(examples, run1, run2);

  if (evidence.tier === 'T0' || evidence.tier === 'T1') {
    throw new Error(`Refusing to export skill "${name}" at tier ${evidence.tier}: ${evidence.why}`);
  }

  const routeSection = {
    protocol: 'FRYM-SKILL/1',
    name: String(name || 'skill'),
    frame: String(frame || ''),
    formula: String(formula),
    params,
    export_name: 'eval',
    sandbox: 'tier-w-zero-import',
  };
  const evidenceSection = {
    protocol: 'FRYM-EVIDENCE/1',
    self_tier: evidence.tier,
    why: evidence.why,
    examples: examples.map((ex, i) => ({ args: ex.args, expect: ex.expect, observed: run1[i] })),
  };

  const built = buildCartridgeV2({
    dataBytes: Buffer.from(JSON.stringify(routeSection, null, 2), 'utf8'),
    filename: `${routeSection.name}.skill.wasm`,
    kind: 'frym-skill',
    declaredActions: ['tier_w_wasm_eval'],
    note: note || `FRYM-SKILL/1 crystallized skill: ${routeSection.name} (${evidence.tier})`,
    codeModuleBytes: codeWasm,
    extraSections: {
      'fraymus.route': routeSection,
      'fraymus.evidence': evidenceSection,
    },
    identity: identity || generateCartridgeIdentity('chandra-skill-forge'),
  });

  return {
    ok: true,
    protocol: 'FRYM-SKILL/1',
    name: routeSection.name,
    tier: evidence.tier,
    why: evidence.why,
    wasm: built.wasm,
    wasm_sha256: built.wasm_sha256,
    bytes: built.bytes,
    fx_id: built.fx_id,
    public_key_pem: built.public_key_pem,
    sections: built.sections,
  };
}

/**
 * Import a `FRYM-SKILL/1` `.wasm` Cartridge (from Yin or a remote peer), verify its Ed25519 signature,
 * enforce zero-import Tier-W isolation, independently re-run EVERY evidence example twice in a fresh WASM
 * instance, and promote cross-signer verified skills to Evidence Tier **T5**!
 */
export function importAndVerifyWasmSkill(wasmBuf, { expectedPublicKeyPem = '', localFxId = '' } = {}) {
  const verified = verifyCartridgeV2(wasmBuf, {
    expectedPublicKeyPem,
    allowUntrustedSigner: !expectedPublicKeyPem,
  });
  if (!verified.ok) {
    return { ok: false, error: verified.error || 'Cartridge cryptographic verification failed', verified };
  }
  if (!verified.has_executable_wasm || !verified.zero_import_safe) {
    return { ok: false, error: 'Cartridge is not a zero-import executable Tier-W WASM skill.' };
  }
  const route = verified.extra_sections['fraymus.route'];
  const evSec = verified.extra_sections['fraymus.evidence'];
  if (!route || !evSec || !Array.isArray(evSec.examples)) {
    return { ok: false, error: 'Cartridge is missing fraymus.route or fraymus.evidence sections.' };
  }

  const exportName = route.export_name || 'eval';
  const run1 = [];
  const run2 = [];
  let totalMs = 0;
  for (const ex of evSec.examples) {
    const r1 = runWasmSkillZeroImport(wasmBuf, exportName, ex.args);
    const r2 = runWasmSkillZeroImport(wasmBuf, exportName, ex.args);
    run1.push(r1.value);
    run2.push(r2.value);
    totalMs += r1.elapsed_ms;
  }

  const localEval = evaluateHollowControl(evSec.examples, run1, run2);
  if (localEval.tier !== 'T4') {
    return { ok: false, tier: localEval.tier, error: `Independent WASM reproduction failed: ${localEval.why}` };
  }

  const crossSigner = Boolean(localFxId && verified.fx_id && verified.fx_id !== localFxId);
  const achievedTier = crossSigner ? 'T5' : 'T4';

  return {
    ok: true,
    protocol: route.protocol || 'FRYM-SKILL/1',
    name: route.name,
    frame: route.frame,
    formula: route.formula,
    params: route.params,
    signer_fx_id: verified.fx_id,
    cross_signer_verified: crossSigner,
    achieved_tier: achievedTier,
    why: crossSigner
      ? `Cross-signer Ed25519 verified (${verified.fx_id} -> ${localFxId}) and independently reproduced in Tier-W WASM`
      : localEval.why,
    examples_reproduced: evSec.examples.length,
    avg_exec_ms: Number((totalMs / Math.max(1, evSec.examples.length)).toFixed(4)),
    relay_hops: verified.relay_hops,
  };
}
