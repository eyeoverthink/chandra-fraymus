// Chandra (Yang) — Claim-Compiled Epistemic Grounder for Project NOMAD & Local 4B–8B Models
// Forces small local models into structured `OBS[cite]` / `CALC:` / `ANSWER:` / `UNKNOWN:` claims,
// mechanically verifies every quoted substring against the offline NOMAD reference text, AND evaluates
// every `CALC:` expression inside our Tier-W Zero-Import WebAssembly compiler (`wasm-skill-runner.js`).
// Eliminates fabricated dosages, botched unit conversions, and phantom citations.

import { compileFormulaToWasm, runWasmSkillZeroImport } from '../intelligence/wasm-skill-runner.js';

function normalizeWhitespace(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

/**
 * Build a strict Claim-Compiled grounding system prompt for NOMAD reference pages.
 */
export function buildClaimCompiledSystemNote(best) {
  if (!best?.text) return null;
  return (
    `Reference from offline Project NOMAD library (${best.cite}):\n` +
    `<<<\n${String(best.text).slice(0, 4000)}\n>>>\n` +
    `Respond using verifiable claim blocks:\n` +
    `- OBS[${best.cite}]: "<exact quote copied verbatim from the reference above>"\n` +
    `- CALC: <arithmetic expression> = <numeric result>  (only if math is required)\n` +
    `- ANSWER: <concise grounded answer>\n` +
    `- UNKNOWN: <anything not supported by the reference>\n` +
    `Never invent numbers or quotes that are not verbatim in the reference.`
  );
}

/**
 * Parse `OBS[...]`, `CALC:`, `ANSWER:`, and `UNKNOWN:` lines out of a model reply.
 */
export function parseStructuredClaims(replyText = '') {
  const lines = String(replyText || '').split(/\r?\n/);
  const observations = [];
  const calculations = [];
  const answers = [];
  const unknowns = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const obsMatch = line.match(/^(?:[-*]\s*)?OBS(?:\[([^\]]+)\])?\s*:\s*["“]?(.+?)["”]?\s*$/i);
    if (obsMatch) {
      observations.push({ cite: (obsMatch[1] || '').trim(), quote: obsMatch[2].trim() });
      continue;
    }

    const calcMatch = line.match(/^(?:[-*]\s*)?CALC\s*:\s*([^=]+)=\s*([-+]?\d+(?:\.\d+)?)/i);
    if (calcMatch) {
      calculations.push({ expr: calcMatch[1].trim(), claimed: Number(calcMatch[2]) });
      continue;
    }

    const ansMatch = line.match(/^(?:[-*]\s*)?ANSWER\s*:\s*(.+)$/i);
    if (ansMatch) {
      answers.push(ansMatch[1].trim());
      continue;
    }

    const unkMatch = line.match(/^(?:[-*]\s*)?UNKNOWN\s*:\s*(.+)$/i);
    if (unkMatch) {
      unknowns.push(unkMatch[1].trim());
    }
  }

  return { observations, calculations, answers, unknowns };
}

/**
 * Mechanically verify a model reply against offline NOMAD `sourceText` using substring anchoring
 * + Tier-W Zero-Import WebAssembly evaluation for every `CALC:` expression!
 */
export function verifyClaimedResponse({ sourceText = '', cite = '', replyText = '' } = {}) {
  const normSource = normalizeWhitespace(sourceText).toLowerCase();
  const parsed = parseStructuredClaims(replyText);

  const quoteChecks = parsed.observations.map((o) => {
    const cleanQuote = normalizeWhitespace(o.quote);
    const anchored = cleanQuote.length >= 6 && normSource.includes(cleanQuote.toLowerCase());
    return { cite: o.cite || cite || null, quote: cleanQuote, anchored };
  });

  const calcChecks = parsed.calculations.map((c) => {
    try {
      const wasm = compileFormulaToWasm(c.expr, ['_unused']);
      const res = runWasmSkillZeroImport(wasm, 'eval', [0]);
      const actual = Number(res.value.toFixed(6));
      const tol = Math.max(1e-4, Math.abs(actual) * 1e-3);
      const matches = Math.abs(actual - c.claimed) <= tol;
      return {
        expr: c.expr,
        claimed: c.claimed,
        actual,
        matches,
        ok: matches,
        wasm_exec_ms: res.elapsed_ms,
      };
    } catch (err) {
      return { expr: c.expr, claimed: c.claimed, actual: null, matches: false, ok: false, error: err.message };
    }
  });

  const quotesValid = quoteChecks.length > 0 && quoteChecks.every((q) => q.anchored);
  const calcsValid = calcChecks.every((c) => c.ok);
  const grounded = quotesValid && calcsValid;

  const failures = [];
  for (const q of quoteChecks) {
    if (!q.anchored) failures.push(`Unanchored quote: "${q.quote.slice(0, 80)}"`);
  }
  for (const c of calcChecks) {
    if (!c.ok) failures.push(`CALC mismatch: "${c.expr}" claimed ${c.claimed}, WASM proved ${c.actual ?? c.error}`);
  }
  if (quoteChecks.length === 0) failures.push('No OBS[cite] verbatim observation anchored to source.');

  return {
    ok: grounded,
    evidence_tier: grounded ? 'T1' : 'T0',
    status: grounded ? 'GROUNDED' : 'HALLUCINATION_BLOCKED',
    cite: cite || null,
    quote_checks: quoteChecks,
    calc_checks: calcChecks,
    answers: parsed.answers,
    unknowns: parsed.unknowns,
    failures,
  };
}
