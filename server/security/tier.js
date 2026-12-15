// Shared by the scanner, SARIF, the fleet tool and the findings store (second review, 2026-12-11).
//
// RULING: a precision filter may never hide a finding. Every finding a filter judges safe stays in the results, in
// SARIF, in the fleet tool and in the dashboard's default list. It moves to the "likely-safe" tier instead: severity
// lowered to low (the original kept), the filter's reason shown, sorted after every other finding. Two blind held-out
// targets showed each filter can be fooled by a plausible-looking guard, so the cost of a wrong filter is a lower
// rank, never a missed vulnerability.
import { RULE_BY_ID } from './rules.js';

export const LIKELY_SAFE = 'likely-safe';

/** The finding moved to the likely-safe tier with the filter's reason. Idempotent. */
export function likelySafe(f, reason) {
  if (f.tier === LIKELY_SAFE) return f;
  const { suppressedBecause, ...rest } = f;
  const originalSeverity = f.severity || RULE_BY_ID.get(f.ruleId)?.severity || 'medium';
  return { ...rest, tier: LIKELY_SAFE, likelySafeBecause: String(reason || suppressedBecause || 'judged likely safe by the precision pass'), originalSeverity, severity: 'low' };
}

export const isLikelySafe = f => f?.tier === LIKELY_SAFE;

/** Secret rules never show the literal: any quoted value, of any length, and key=value pairs are masked. */
export const SECRET_RULE_IDS = new Set(['js/hardcoded-secret', 'js/high-entropy-secret', 'config/hardcoded-credential', 'jwt/weak-secret', 'git/secret-in-history']);
const keep = v => (v.length >= 10 && !v.includes('***') ? `${v.slice(0, 2)}***` : v.includes('***') ? v : '***');
/** Mask a line of code or config. Handles quotes of any kind inside a literal (`'a"b'`), escapes and template text. */
export function maskSecrets(line) {
  let s = String(line || '');
  s = s.replace(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g, (_, q, body) => `${q}${keep(body)}${q}`);
  // an unterminated literal (the line was cut, or the closing quote is on the next line)
  s = s.replace(/(['"`])((?:\\.|[^'"`\\\n])+)$/, (_, q, body) => `${q}${keep(body)}`);
  // key = value / key: value without quotes (env files, YAML, headers)
  s = s.replace(/((?:key|secret|token|password|passwd|pwd|credential|auth)\w*\s*[:=]\s*)(?!['"`])([^\s,;]+)/gi, (_, k, v) => `${k}${keep(v)}`);
  return s.slice(0, 300);
}
export const safeSnippet = (ruleId, snippet) => (SECRET_RULE_IDS.has(ruleId) ? maskSecrets(snippet) : String(snippet || '').slice(0, 300));

/**
 * Round 21 (ruling 5): advisory-severity items are information only. They stay listed (with their tier and reason), but
 * they never lower a HIPAA safeguard's status: a JWT verify without an algorithms list (jsonwebtoken 9 refuses "none"
 * and key confusion by default) and a container image without a pinned version are hardening advice, not a hole.
 * jws.verify, which really does read the algorithm from the token header, is not an advisory.
 */
export const ADVISORY_RULES = new Set(['jwt/no-algorithm-pin', 'iac/unpinned-image']);
export const isAdvisory = f => !!f && (f.tier === 'advisory' || (ADVISORY_RULES.has(f.ruleId) && !/^jws\.verify/.test(String(f.message || ''))));
