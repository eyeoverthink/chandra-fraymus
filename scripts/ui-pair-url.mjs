#!/usr/bin/env node
// Print the link that pairs this browser with Chandra when CHANDRA_UI_PAIRING=1 (gauntlet r6 H-2). Opening it sets the
// HttpOnly page cookie that tokenless admin writes need, then redirects to the same page without the secret. It reads
// the per-boot operator secret from data/keys/operator-secret.txt (owner-only), so only the account that runs Chandra
// can print it. The link changes every time the server starts.
import { readOperatorSecret } from '../server/local-operator.js';
import { PORT, DATA_DIR } from '../server/config.js';

const secret = readOperatorSecret({ dataDir: DATA_DIR });
if (!secret) {
  console.error('No operator secret found (is the server running, and is this the account that runs it?). Looked in CHANDRA_OPERATOR_SECRET and <data>/keys/operator-secret.txt.');
  process.exit(1);
}
const port = PORT;   // the server's own setting (CHANDRA_PORT, else PORT, else 8787)
console.log(`http://127.0.0.1:${port}/partner/?pair=${encodeURIComponent(secret)}`);
