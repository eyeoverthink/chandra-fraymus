// Posts a forge receipt to the live Chandra server using the operator secret from the live checkout.
import fs from 'node:fs';
import path from 'node:path';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** CHANDRA_SERVER, only if it is this PC (127.0.0.1, ::1 or localhost over http/https): the operator secret never leaves the machine. */
export function serverUrl(raw = process.env.CHANDRA_SERVER) {
  const s = raw || 'http://127.0.0.1:8787';
  let u;
  try { u = new URL(s); } catch { throw new Error(`CHANDRA_SERVER ${JSON.stringify(s)} is not a URL`); }
  if (!/^https?:$/.test(u.protocol) || !LOOPBACK.has(u.hostname.toLowerCase()) || u.username || u.password) {
    throw new Error(`CHANDRA_SERVER ${JSON.stringify(s)} is not loopback: the operator secret is only sent to 127.0.0.1, ::1 or localhost`);
  }
  return u.origin;
}
const server = () => serverUrl();
const liveRoot = () => process.env.CHANDRA_LIVE_ROOT || 'F:/Fraymus-Skill-Lab/chandra-fraymus';

function operatorHeaders() {
  const secret = fs.readFileSync(path.join(liveRoot(), 'data', 'keys', 'operator-secret.txt'), 'utf8').trim();
  return { 'X-Chandra-Operator': secret };
}

export async function postForgeReceipt(body) {
  const base = server(); // checked before the secret is read
  const res = await fetch(`${base}/api/forge/receipts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...operatorHeaders() },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`forge receipt POST failed ${res.status}: ${text}`);
  return JSON.parse(text);
}

// Pure shape check for the two server responses; throws on anything missing.
export function exportShape(got, key) {
  if (!got || typeof got.receipt !== 'object' || got.receipt === null) throw new Error('receipt response has no receipt object');
  if (got.deliverable === undefined || got.deliverable === null) throw new Error('receipt response has no deliverable');
  if (!key || typeof key.publicKeyHex !== 'string' || !/^[0-9a-f]{64}$/i.test(key.publicKeyHex)) {
    throw new Error('key response has no valid publicKeyHex (64 hex)');
  }
  return { receipt: got.receipt, deliverable: got.deliverable, publicKeyHex: key.publicKeyHex };
}

export async function fetchReceipt(id) {
  server(); // checked before the secret is read
  const get = async (p) => {
    const res = await fetch(`${server()}${p}`, { headers: operatorHeaders() });
    const text = await res.text();
    if (!res.ok) throw new Error(`GET ${p} failed ${res.status}: ${text}`);
    return JSON.parse(text);
  };
  const got = await get(`/api/receipts/${encodeURIComponent(id)}`);
  const key = await get('/api/receipts/key');
  return exportShape(got, key);
}
