/**
 * Provider secrets. Config files name the environment variable that holds a key (`keyEnv`); the value is read here,
 * on the server, at call time. `redact` strips anything secret-shaped from text before it is stored, logged or sent to
 * the browser: configured key values and their variable names, bearer tokens, key/token query values and whole URLs
 * (a provider URL can carry a key or a private host).
 */

const sources = new Set();

/** Add a function that returns the env variable names currently configured as provider keys. */
export function registerSecretSource(fn) { sources.add(fn); }

export function keyFor(instance) {
  const name = instance?.keyEnv;
  if (!name) return null;
  const v = process.env[name];
  return v ? String(v) : null;
}

function configuredNames() {
  const names = new Set();
  for (const fn of sources) { try { for (const n of fn() || []) if (n) names.add(String(n)); } catch {} }
  return [...names];
}

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function redact(text, extra = []) {
  let s = String(text ?? '');
  const names = configuredNames();
  // values first (longest first so a key that contains another is removed whole), then the names
  const values = [...names.map(n => process.env[n]).filter(v => v && v.length >= 4), ...extra.filter(v => v && String(v).length >= 4)]
    .map(String).sort((a, b) => b.length - a.length);
  for (const v of values) s = s.split(v).join('[redacted]');
  for (const n of names.sort((a, b) => b.length - a.length)) s = s.replace(new RegExp(`\\b${escape(n)}\\b`, 'g'), '[redacted]');
  s = s.replace(/https?:\/\/[^\s"'<>)\]]+/gi, '[redacted]');
  s = s.replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [redacted]');
  s = s.replace(/\b(key|token|api_key|apikey|access_token|secret)=([^\s&"',;]+)/gi, '$1=[redacted]');
  return s;
}
