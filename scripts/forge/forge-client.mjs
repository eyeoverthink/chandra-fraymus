// Posts a forge receipt to the live Chandra server using the operator secret from the live checkout.
import fs from 'node:fs';
import path from 'node:path';

const server = () => process.env.CHANDRA_SERVER || 'http://127.0.0.1:8787';
const liveRoot = () => process.env.CHANDRA_LIVE_ROOT || 'F:/Fraymus-Skill-Lab/chandra-fraymus';

function operatorHeaders() {
  const secret = fs.readFileSync(path.join(liveRoot(), 'data', 'keys', 'operator-secret.txt'), 'utf8').trim();
  return { 'X-Chandra-Operator': secret };
}

export async function postForgeReceipt(body) {
  const res = await fetch(`${server()}/api/forge/receipts`, {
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
