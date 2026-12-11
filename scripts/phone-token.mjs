#!/usr/bin/env node
// Phone tokens for the phone bridge (LocalMind). The token is printed once and never written to a file or log.
//   node scripts/phone-token.mjs --name <device> [--days N]   make one and print the LocalMind "Import JSON" block
//   node scripts/phone-token.mjs --list                       name, created, last used, expiry (never the token)
//   node scripts/phone-token.mjs --revoke <id>                delete one
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { createPhoneToken } from '../server/mcp/auth.js';
import { tailnetAddress } from '../server/media/nomad-bridge.js';

migrateWorkspaces(db);
const args = process.argv.slice(2);
const val = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const when = t => (t ? new Date(t).toISOString() : '-');
const USER = 'local';
const PORT = Number(process.env.PHONE_BRIDGE_PORT) || 8798;

if (args.includes('--list')) {
  const rows = db.prepare("SELECT id, name, created_at, last_used, expires_at FROM access_tokens WHERE kind = 'phone' AND user_id = ? ORDER BY created_at DESC").all(USER);
  if (!rows.length) console.log('No phone tokens.');
  for (const r of rows) console.log(`${r.id}  ${r.name}  created ${when(r.created_at)}  last used ${when(r.last_used)}  expires ${when(r.expires_at)}`);
} else if (args.includes('--revoke')) {
  const id = val('--revoke');
  if (!id) { console.error('--revoke needs a token id (see --list)'); process.exit(1); }
  const r = db.prepare("DELETE FROM access_tokens WHERE id = ? AND kind = 'phone' AND user_id = ?").run(id, USER);
  console.log(Number(r.changes) ? `Revoked ${id}.` : `No phone token with id ${id}.`);
  process.exit(Number(r.changes) ? 0 : 1);
} else {
  const name = val('--name');
  if (!name) { console.error('Usage: node scripts/phone-token.mjs --name <device> [--days N] | --list | --revoke <id>'); process.exit(1); }
  const days = val('--days') === undefined ? 365 : Number(val('--days'));
  let made;
  try { made = createPhoneToken(USER, name, days); } catch (e) { console.error(e.message); process.exit(1); }
  // the address the bridge listens on: PHONE_BRIDGE_BIND when set (as server/phone/bridge.js uses it), else the tailnet IP
  const bind = String(process.env.PHONE_BRIDGE_BIND || '').replace(/^\[(.*)\]$/, '$1') || tailnetAddress();
  const host = !bind ? '<tailnet-ip>' : bind.includes(':') ? `[${bind}]` : bind;
  console.log(JSON.stringify({ mcpServers: { chandra: { url: `http://${host}:${PORT}/mcp`, headers: { Authorization: `Bearer ${made.token}` } } } }, null, 2));
  console.error(`\nToken id ${made.id} for "${made.name}", expires ${when(made.expiresAt)}. Shown once; paste it into LocalMind now.`);
  if (!bind) console.error('No tailnet address found on this machine (and PHONE_BRIDGE_BIND is not set): replace <tailnet-ip> yourself.');
}
