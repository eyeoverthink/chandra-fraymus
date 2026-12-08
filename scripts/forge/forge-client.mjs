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

export async function fetchReceipt(id) {
  const get = async (p) => {
    const res = await fetch(`${server()}${p}`, { headers: operatorHeaders() });
    const text = await res.text();
    if (!res.ok) throw new Error(`GET ${p} failed ${res.status}: ${text}`);
    return JSON.parse(text);
  };
  const got = await get(`/api/receipts/${encodeURIComponent(id)}`);
  const key = await get('/api/receipts/key');
  return { receipt: got.receipt, deliverable: got.deliverable, publicKeyHex: key.publicKeyHex ?? key.publicKey ?? key.key };
}
