#!/usr/bin/env node
// Print the link that pairs this browser with Chandra when CHANDRA_UI_PAIRING=1 (gauntlet r6 H-2). Opening it sets the
// HttpOnly page cookie that tokenless admin writes need, then redirects to the same page without the code. It reads
// the per-boot operator secret from data/keys/operator-secret.txt (owner-only), so only the account that runs Chandra
// can print it.
// Gauntlet r8 L-1 (2026-12-08): the link no longer carries the operator secret. It carries a one-time pairing code
// (HMAC of the secret, an expiry and a nonce) that works once, within 5 minutes, and only for this boot.
import { readOperatorSecret, mintPairingCode, PAIR_CODE_TTL_MS } from '../server/local-operator.js';
import { PORT, DATA_DIR } from '../server/config.js';

const secret = readOperatorSecret({ dataDir: DATA_DIR });
if (!secret) {
  console.error('No operator secret found (is the server running, and is this the account that runs it?). Looked in CHANDRA_OPERATOR_SECRET and <data>/keys/operator-secret.txt.');
  process.exit(1);
}
const port = PORT;   // the server's own setting (CHANDRA_PORT, else PORT, else 8787)
console.log(`http://127.0.0.1:${port}/partner/?pair=${encodeURIComponent(mintPairingCode(secret))}`);
console.error(`(works once, within ${Math.round(PAIR_CODE_TTL_MS / 60_000)} minutes; run this again for a new link)`);
