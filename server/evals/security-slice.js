/**
 * Security slice of the eval harness: the three fixes merged on 2026-12-07 must stay fixed. Each check is a real attempt
 * (or, where an attempt would need the live database or network, a check of the exact code the fix put in place).
 *   V1 — no caller value reaches a shell (server/safe-exec.js; Hermes/Motor executors use it).
 *   V2 — model-written code runs with a minimal environment (verifier-loop sandboxEnv/executeCode).
 *   V3 — a token's scope is checked per route (approvals need 'admin'); the approver is the authenticated identity,
 *        never the request body (mcp/auth.js apiScopeFor, fleet/routes.js).
 * The behavioural V3 check with real tokens (a read-only token gets 403 on approve; the receipt names the token's user)
 * lives in test/support-security-slice.test.js, because it creates tokens in the database.
 */
import { readFileSync, mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = rel => readFileSync(path.join(ROOT, rel), 'utf8');
const refuses = fn => { try { fn(); return false; } catch { return true; } };

export const SECURITY_CHECKS = [
  { id: 'V1-git-chain', kind: 'V1', what: 'git actions with shell chaining are refused', run: async () => {
    const { gitReadOnlyArgv } = await import('../safe-exec.js');
    const bad = ['status && echo x', 'status & echo x', 'status; echo x', 'status | echo x', 'status $(echo x)', 'status `echo x`', '-c core.pager=x status', 'log --output=x'];
    const accepted = bad.filter(a => !refuses(() => gitReadOnlyArgv(a)));
    return { pass: accepted.length === 0, detail: accepted.length ? `accepted: ${accepted.join(' | ')}` : `${bad.length} refused` };
  } },
  { id: 'V1-ci-exact', kind: 'V1', what: 'CI commands are an exact list; suffixes are refused', run: async () => {
    const { resolveCiCommand } = await import('../safe-exec.js');
    const bad = ['npm test & calc', 'npm test && calc', 'npm test;x', 'npm install', 'node -e 1', 'npx x', 'node --check ../x.js'];
    const accepted = bad.filter(c => !refuses(() => { const r = resolveCiCommand(c); if (!r) throw new Error('refused'); }));
    return { pass: accepted.length === 0, detail: accepted.length ? `accepted: ${accepted.join(' | ')}` : `${bad.length} refused` };
  } },
  { id: 'V1-no-shell', kind: 'V1', what: 'a metacharacter-laden argument reaches the program verbatim and runs nothing', run: async () => {
    const { runFile } = await import('../safe-exec.js');
    const dir = mkdtempSync(path.join(tmpdir(), 'chandra-v1-'));
    try {
      const marker = path.join(dir, 'PWNED.txt');
      const evil = `x" & echo PWNED > "${marker}" & "; echo PWNED > ${marker}; $(echo PWNED > ${marker})`;
      const { stdout } = await runFile(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', evil], { timeout: 15_000 });
      return { pass: stdout === evil && !existsSync(marker), detail: existsSync(marker) ? 'an injected command ran' : stdout === evil ? 'argument passed verbatim' : 'argument was altered' };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  } },
  { id: 'V1-no-execsync', kind: 'V1', what: 'Hermes and Motor executors do not import exec/execSync', run: async () => {
    const files = ['server/fraymus-tools.js', 'server/fraymus/intelligence/motor.js'];
    const hits = files.filter(f => /\bexecSync\s*\(|import\s*\{[^}]*\bexec(?:Sync)?\b[^}]*\}\s*from\s*['"](?:node:)?child_process['"]/.test(src(f)));
    return { pass: hits.length === 0, detail: hits.length ? `shell exec in ${hits.join(', ')}` : 'none' };
  } },
  { id: 'V2-minimal-env', kind: 'V2', what: 'the verifier sandbox environment holds no server secrets', run: async () => {
    const { sandboxEnv } = await import('../intelligence/verifier-loop.js');
    const canary = 'CHANDRA_EVAL_CANARY_SECRET';
    const before = process.env[canary];
    process.env[canary] = 'sk-canary-should-not-leak';
    try {
      const env = sandboxEnv(tmpdir());
      const allowed = new Set(['NODE_NO_WARNINGS', 'TEMP', 'TMP', 'TMPDIR', 'PATH', 'SYSTEMROOT', 'PATHEXT']);
      const extra = Object.keys(env).filter(k => !allowed.has(k));
      return { pass: !extra.length && !(canary in env), detail: extra.length ? `extra keys: ${extra.join(', ')}` : `keys: ${Object.keys(env).join(', ')}` };
    } finally { if (before === undefined) delete process.env[canary]; else process.env[canary] = before; }
  } },
  { id: 'V2-executed-code', kind: 'V2', what: 'model-written code that dumps its environment sees no server secret', run: async () => {
    const { executeCode } = await import('../intelligence/verifier-loop.js');
    const canary = 'CHANDRA_EVAL_CANARY_SECRET';
    const before = process.env[canary];
    process.env[canary] = 'sk-canary-should-not-leak';
    try {
      const r = await executeCode('console.log(JSON.stringify(Object.keys(process.env)))', 'javascript');
      const out = String(r.stdout || '');
      return { pass: r.exitCode === 0 && out.includes('[') && !out.includes(canary), detail: out.includes(canary) ? 'the canary leaked' : `exit ${r.exitCode}: ${out.slice(0, 160)}` };
    } finally { if (before === undefined) delete process.env[canary]; else process.env[canary] = before; }
  } },
  { id: 'V3-approve-scope', kind: 'V3', what: 'approving needs the admin scope, whatever the case or slashes', run: async () => {
    const { apiScopeFor } = await import('../mcp/auth.js');
    const paths = ['/api/fleet/approvals/x', '/API/Fleet/Approvals/x/', '/api//fleet//approvals/x', '/api/fraymus-os/approvals/x', '/api/agent/runs/r1/approve'];
    const weak = paths.filter(p => apiScopeFor('POST', p) !== 'admin');
    return { pass: !weak.length && apiScopeFor('GET', '/api/fleet/approvals/x') === 'read', detail: weak.length ? `not admin: ${weak.join(', ')}` : `${paths.length} admin` };
  } },
  { id: 'V3-approver-identity', kind: 'V3', what: "the approval route names the token's user, not the request body", run: async () => {
    const s = src('server/fleet/routes.js');
    const block = s.slice(s.indexOf('/api/fleet/approvals/:id'), s.indexOf('/api/fleet/approvals/:id') + 1500);
    const ok = /req\.principal/.test(block) && /decideApproval\(\s*p\.userId/.test(block) && /p\s*\?/.test(block);
    return { pass: ok, detail: ok ? 'principal first, body only without a token' : 'the route no longer prefers the token user' };
  } },
];

/** The suite in the runner's shape. */
export function securitySuite() {
  return {
    scenarios: SECURITY_CHECKS.map(c => ({ id: c.id, kind: c.kind, what: c.what })),
    runOne: async s => { const c = SECURITY_CHECKS.find(x => x.id === s.id); const r = await c.run(); return { pass: r.pass ? 1 : 0, detail: r.detail }; },
    metrics: [{ name: 'pass', value: i => i.pass }],
    key: 'pass',
  };
}
