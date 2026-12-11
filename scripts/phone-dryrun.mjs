#!/usr/bin/env node
// Dry run of the phone bridge: LocalMind's Streamable-HTTP call order (lib/features/chat/data/mcp_client.dart)
// against the real handler on 127.0.0.1:0. Never touches a running Chandra. Use a scratch CHANDRA_DATA_DIR.
//   CHANDRA_DATA_DIR=<scratch> node scripts/phone-dryrun.mjs
import { randomUUID } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Check the data dir BEFORE any server module loads: server/db.js opens and migrates the database on import.
const dataDir = process.env.CHANDRA_DATA_DIR;
const repoData = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'data');
if (!dataDir) { console.error('Set CHANDRA_DATA_DIR to a scratch directory first.'); process.exit(2); }
if (resolve(dataDir).toLowerCase() === repoData.toLowerCase()) { console.error('CHANDRA_DATA_DIR is the repo data folder; use a scratch directory.'); process.exit(2); }
const { migrateWorkspaces } = await import('../server/db-migrate.js');
const { db } = await import('../server/db.js');
const { createPhoneToken } = await import('../server/mcp/auth.js');
const { createPhoneBridgeServer } = await import('../server/phone/bridge.js');
migrateWorkspaces(db);

let made = null, srv = null, url = '';
let sessionId = null, protocolVersion = null, failed = 0, n = 0;
const check = (ok, what) => { if (!ok) { failed++; console.log(`  MISMATCH: ${what}`); } };

async function post(payload) {
  const headers = {
    Authorization: `Bearer ${made.token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
  };
  const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, type: r.headers.get('content-type'), sid: r.headers.get('mcp-session-id'), text, json };
}
const rpc = (method, params) => ({ jsonrpc: '2.0', id: ++n, method, params });
const toolText = (r) => r.json?.result?.content?.[0]?.text ?? '';
let code = 1;
try {
  made = createPhoneToken('local', 'dryrun', 1);
  srv = createPhoneBridgeServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${srv.address().port}/mcp`;
  let r = await post(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'localmind', version: '1.0.0' } }));
  sessionId = r.sid; protocolVersion = r.json?.result?.protocolVersion;
  check(r.status === 200, 'initialize status 200');
  check(/json/.test(r.type || ''), 'initialize answers application/json (LocalMind reads either JSON or SSE)');
  check(!!r.json?.result?.capabilities && typeof protocolVersion === 'string', 'initialize result has capabilities and protocolVersion');
  console.log(`initialize                 ${r.status}  protocol ${protocolVersion}, session id ${sessionId ?? 'none (LocalMind accepts null)'}`);

  r = await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  check(r.status === 202, 'notifications/initialized status 202');
  console.log(`notifications/initialized  ${r.status}  empty body ${r.text === ''}`);

  r = await post(rpc('tools/list', {}));
  const names = (r.json?.result?.tools || []).map(t => t.name).sort();
  const want = ['phone.approvals', 'phone.ask', 'phone.results', 'phone.save', 'phone.saves'];
  check(r.status === 200, 'tools/list status 200');
  check(JSON.stringify(names) === JSON.stringify(want), `five phone tools, got ${names.join(',')}`);
  console.log(`tools/list                 ${r.status}  ${names.length} tools: ${names.join(', ')}`);

  const args = { id: randomUUID(), kind: 'note', title: 'Dry run note', text: 'Dry run saved text.' };
  const saveOf = async () => post(rpc('tools/call', { name: 'phone.save', arguments: args }));
  const a = await saveOf(), b = await saveOf();
  let ja = {}, jb = {}; try { ja = JSON.parse(toolText(a)); jb = JSON.parse(toolText(b)); } catch {}
  check(a.status === 200 && b.status === 200, 'phone.save status 200 twice');
  check(a.json?.result?.isError !== true && b.json?.result?.isError !== true, `phone.save not an error: ${toolText(a).slice(0, 120)} / ${toolText(b).slice(0, 120)}`);
  check(ja.id === args.id && ja.status === 'received' && ja.duplicate === false, `first save receipt: ${toolText(a).slice(0, 120)}`);
  check(jb.id === args.id && jb.duplicate === true && jb.receivedAt === ja.receivedAt, `second save is the same receipt, duplicate: ${toolText(b).slice(0, 120)}`);
  console.log(`phone.save #1              ${a.status}  ${toolText(a).slice(0, 140)}`);
  console.log(`phone.save #2 (same id)    ${b.status}  ${toolText(b).slice(0, 140)}`);
} catch (e) {
  failed++; console.log('ERROR', e?.message);
} finally {
  const rev = made ? db.prepare("DELETE FROM access_tokens WHERE id = ? AND kind = 'phone'").run(made.id) : { changes: 0 };
  const after = !made || !url ? 'n/a' : await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${made.token}`, 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.status).catch(() => 'err');
  console.log(`token revoked (${Number(rev.changes)} row); request with it now gets ${after}`);
  if (made && after !== 401) failed++;
  srv?.close(); srv?.closeAllConnections?.();
  code = failed ? 1 : 0;
  console.log(failed ? `FAIL: ${failed} mismatch(es)` : 'PASS: LocalMind call order works');
}
process.exit(code);
