// Chandra (Yang) — Dissolving Yin-Yang Walkie-Talkie MCP Client ("PTT-MCP")
// Zero external dependencies (Node built-in Ed25519, X25519, HKDF-SHA256, AES-256-GCM, SHA-256, WebAssembly).
// Wire-compatible with FRAYMUS OS (Yin) `engines/media/walkieTunnel.js`.
//
// Security Properties:
//   - Validates WebAssembly.validate() and Curve25519 small-order torsion guard (`isWeakPublicKey`)
//   - Executes Yin's embedded zero-import WebAssembly `allow_turn(seq, max_turns)` guard directly from the cartridge
//   - Derives ephemeral AES-256-GCM key via X25519 ECDH + HKDF-SHA256(salt=pair_id, info="fraymus-ptt-mcp-v1")
//   - Every Push-to-Talk (PTT) turn is Ed25519-signed, AES-256-GCM encrypted with AAD=`${pairId}:${seq}:${prevRatchet}`,
//     and forward-ratcheted via `SHA-256(canonical_reply)`
//   - Auto-dissolves on matching deliverable SHA-256 ACK, turn exhaustion, TTL expiry, or manual DISSOLVE:
//     zeroizes RAM session key (`Buffer.fill(0)`), clears ephemeral private PEMs, and permanently tombstones `pair_id`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isWeakPublicKey } from '../fraymus/core/identity.js';
import { canonicalJson, parseCartridgeSections } from '../fraymus/encoding/wasm.js';

const GENESIS_RATCHET = '0'.repeat(64);
const activeYangSessions = new Map();
const memoryTombstones = new Map();

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function rawEd25519PubFromPem(pem) {
  const spki = crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' });
  return new Uint8Array(spki.subarray(spki.length - 32));
}

function deriveSessionKey(privPem, peerPubPem, pairId) {
  const shared = crypto.diffieHellman({
    privateKey: crypto.createPrivateKey(privPem),
    publicKey: crypto.createPublicKey(peerPubPem),
  });
  return Buffer.from(
    crypto.hkdfSync('sha256', shared, Buffer.from(pairId, 'utf8'), Buffer.from('fraymus-ptt-mcp-v1'), 32)
  );
}

function aesGcmEncrypt(keyBuf, plaintextStr, aadStr) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  cipher.setAAD(Buffer.from(aadStr, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintextStr, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString('hex'), ct: ct.toString('base64'), tag: tag.toString('hex') };
}

function aesGcmDecrypt(keyBuf, box, aadStr) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, Buffer.from(box.iv, 'hex'));
  decipher.setAAD(Buffer.from(aadStr, 'utf8'));
  decipher.setAuthTag(Buffer.from(box.tag, 'hex'));
  const pt = Buffer.concat([decipher.update(Buffer.from(box.ct, 'base64')), decipher.final()]);
  return pt.toString('utf8');
}

function persistTombstone(tombstoneFile, pairId, record) {
  memoryTombstones.set(pairId, record);
  if (!tombstoneFile) return;
  try {
    fs.mkdirSync(path.dirname(tombstoneFile), { recursive: true });
    let all = {};
    if (fs.existsSync(tombstoneFile)) {
      try { all = JSON.parse(fs.readFileSync(tombstoneFile, 'utf8')); } catch { all = {}; }
    }
    all[pairId] = record;
    fs.writeFileSync(tombstoneFile, JSON.stringify(all, null, 2), 'utf8');
  } catch { /* non-fatal */ }
}

function isTombstoned(tombstoneFile, pairId) {
  if (memoryTombstones.has(pairId)) return memoryTombstones.get(pairId);
  if (tombstoneFile && fs.existsSync(tombstoneFile)) {
    try {
      const all = JSON.parse(fs.readFileSync(tombstoneFile, 'utf8'));
      if (all[pairId]) {
        memoryTombstones.set(pairId, all[pairId]);
        return all[pairId];
      }
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * Generate a fresh ephemeral Yang keypair bundle (Ed25519 signing + X25519 key agreement).
 * Share ONLY `publicBundle` with Yin when minting a two-party Walkie-Talkie pair so Yin never sees Yang's private keys.
 */
export function generateYangEphemeralKeys() {
  const sign = crypto.generateKeyPairSync('ed25519');
  const dh = crypto.generateKeyPairSync('x25519');
  const yangSignPub = sign.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const yangSignPriv = sign.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const yangDhPub = dh.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const yangDhPriv = dh.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    publicBundle: { yangSignPub, yangDhPub },
    privateBundle: { yangSignPriv, yangDhPriv },
  };
}

/**
 * Inspect, cryptographically verify, and instantiate the embedded WASM turn-guard inside a Yin `.wasm` Walkie-Talkie cartridge.
 */
export function inspectWalkieCartridge(wasmBuf, { expectedStudioPubPem = '' } = {}) {
  const u = wasmBuf instanceof Uint8Array ? wasmBuf : new Uint8Array(wasmBuf);
  if (!WebAssembly.validate(u)) {
    throw new Error('Walkie-Talkie cartridge failed WebAssembly.validate().');
  }
  const sections = parseCartridgeSections(u);
  if (sections.some((s) => s.sectionId === 0x02)) {
    throw new Error('Walkie-Talkie cartridge rejected: non-zero WebAssembly imports detected.');
  }
  const byName = new Map(sections.filter((s) => s.name).map((s) => [s.name, s.payload]));
  const pttBuf = byName.get('fraymus.ptt');
  const baseBuf = byName.get('fraymus.baseline');
  if (!pttBuf || !baseBuf) {
    throw new Error('Cartridge is missing fraymus.ptt or fraymus.baseline sections.');
  }

  const ptt = JSON.parse(new TextDecoder().decode(pttBuf));
  const baseline = JSON.parse(new TextDecoder().decode(baseBuf));
  const actualPttSha = sha256Hex(pttBuf);
  if (actualPttSha !== baseline.ptt_sha256) {
    throw new Error('Cartridge fraymus.ptt SHA-256 mismatch (tampered).');
  }

  const studioPem = expectedStudioPubPem || String(baseline.public_key_pem || '');
  const rawStudioPub = rawEd25519PubFromPem(studioPem);
  if (isWeakPublicKey(rawStudioPub)) {
    throw new Error('Studio Ed25519 key rejected by Curve25519 small-order torsion guard.');
  }
  const claimCanon = canonicalJson({
    pair_id: baseline.pair_id,
    fx_id: baseline.fx_id,
    ptt_sha256: baseline.ptt_sha256,
  });
  const sigValid = crypto.verify(
    null,
    Buffer.from(claimCanon, 'utf8'),
    crypto.createPublicKey(studioPem),
    Buffer.from(baseline.signature_hex || '', 'hex')
  );
  if (!sigValid) {
    throw new Error('Cartridge Ed25519 studio signature verification failed.');
  }

  // Also check pinned Yin signing public key for torsion weakness
  const rawYinSign = rawEd25519PubFromPem(ptt.pinned_yin_sign_pub);
  if (isWeakPublicKey(rawYinSign)) {
    throw new Error('Pinned Yin Ed25519 key rejected by torsion guard.');
  }

  // Instantiate embedded zero-import WebAssembly turn-guard (`allow_turn(seq, max_turns)`)
  const mod = new WebAssembly.Module(u);
  const inst = new WebAssembly.Instance(mod, {});
  if (typeof inst.exports.allow_turn !== 'function') {
    throw new Error('Cartridge missing executable WebAssembly export `allow_turn(seq, max_turns)`.');
  }
  const turnGuardProbed = inst.exports.allow_turn(1, ptt.max_turns) === 1 && inst.exports.allow_turn(ptt.max_turns + 1, ptt.max_turns) === 0;

  return {
    ok: true,
    pair_id: ptt.pair_id,
    label: ptt.label,
    studio_fx_id: baseline.fx_id,
    allowed_tools: ptt.allowed_tools || [],
    max_turns: Number(ptt.max_turns) || 8,
    expires_at: ptt.expires_at,
    dissolve_on_doc_sha256: ptt.dissolve_on_doc_sha256 || null,
    pinned_yin_sign_pub: ptt.pinned_yin_sign_pub,
    pinned_yin_dh_pub: ptt.pinned_yin_dh_pub,
    yang_sign_pub: ptt.yang_sign_pub,
    yang_dh_pub: ptt.yang_dh_pub,
    wasm_turn_guard_valid: turnGuardProbed,
    allowTurn: (seq, max) => inst.exports.allow_turn(seq | 0, max | 0) === 1,
  };
}

/**
 * Dial / activate a Yang Walkie-Talkie session from Yin's verified `.wasm` cartridge + Yang's ephemeral private keys.
 */
/**
 * Gauntlet r8 CodeQL js/request-forgery #118 (2026-12-08): the Yin endpoint comes from the dial request body
 * (yin_endpoint_url), and fetch() POSTed to it as given, so a caller could aim the server at loopback, the LAN or a
 * cloud metadata address. Now: http(s) only, no credentials in the URL; an origin the owner listed in
 * CHANDRA_WALKIE_PEERS (comma-separated, e.g. a Yin on the LAN) is reached directly with redirects refused; anything else
 * goes through publicFetch (public addresses only, checked per hop, DNS-pinned).
 */
export function walkieEndpoint(raw) {
  let u; try { u = new URL(String(raw || '')); } catch { throw new Error('yin_endpoint_url is not a URL'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('yin_endpoint_url must be http(s)');
  if (u.username || u.password) throw new Error('yin_endpoint_url must not carry credentials');
  return u.origin + u.pathname.replace(/\/+$/, '');
}
const walkiePeers = (env = process.env) => String(env.CHANDRA_WALKIE_PEERS || '').split(',').map(s => { try { return new URL(s.trim()).origin; } catch { return null; } }).filter(Boolean);
export async function postToYin(endpoint, payload) {
  const url = new URL(`${walkieEndpoint(endpoint)}/api/walkie/frame`);
  const body = JSON.stringify(payload), headers = { 'content-type': 'application/json' };
  // gauntlet r9 CodeQL #485: the direct (non-publicFetch) request is built from the OWNER's configured origin string,
  // not from the caller's URL, so the host it reaches is never request data; only the path comes from the caller.
  const peer = walkiePeers().find(o => o === url.origin);
  if (peer) {
    const res = await fetch(new URL(url.pathname, peer), { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(15_000) });
    return { ok: res.ok, status: res.status, text: await res.text().catch(() => '') };
  }
  const { publicFetch } = await import('../safe-fetch.js');
  return publicFetch(url.href, { method: 'POST', headers, body, timeoutMs: 15_000, maxBytes: 4_000_000 });
}

export function dialWalkieCartridge({
  wasmBuf,
  yangPrivateBundle,
  yinEndpointUrl = '',
  expectedStudioPubPem = '',
  tombstoneFile = '',
} = {}) {
  const inspected = inspectWalkieCartridge(wasmBuf, { expectedStudioPubPem });
  const prior = isTombstoned(tombstoneFile, inspected.pair_id);
  if (prior) {
    throw new Error(`Walkie-Talkie ${inspected.pair_id} is permanently DISSOLVED (${prior.reason}). Dial refused.`);
  }
  const expiresMs = Date.parse(inspected.expires_at);
  if (!Number.isFinite(expiresMs) || Date.now() > expiresMs) {
    throw new Error(`Walkie-Talkie ${inspected.pair_id} cartridge has expired.`);
  }
  if (!yangPrivateBundle?.yangSignPriv || !yangPrivateBundle?.yangDhPriv) {
    throw new Error('yangPrivateBundle ({ yangSignPriv, yangDhPriv }) is required to dial encrypted Walkie-Talkie.');
  }

  // Verify Yang private key actually matches the cartridge's bound `yang_sign_pub`
  const derivedYangSignPub = crypto
    .createPublicKey(crypto.createPrivateKey(yangPrivateBundle.yangSignPriv))
    .export({ type: 'spki', format: 'pem' })
    .toString();
  if (derivedYangSignPub.trim() !== String(inspected.yang_sign_pub || '').trim()) {
    throw new Error('Yang signing private key does not match the cartridge bound yang_sign_pub.');
  }

  const sessionKey = deriveSessionKey(yangPrivateBundle.yangDhPriv, inspected.pinned_yin_dh_pub, inspected.pair_id);
  const session = {
    pair_id: inspected.pair_id,
    label: inspected.label,
    studio_fx_id: inspected.studio_fx_id,
    yinEndpointUrl: yinEndpointUrl ? walkieEndpoint(yinEndpointUrl) : '',
    allowed_tools: inspected.allowed_tools,
    max_turns: inspected.max_turns,
    turn_seq: 0,
    ratchet_hash: GENESIS_RATCHET,
    expires_at: expiresMs,
    dissolve_on_doc_sha256: inspected.dissolve_on_doc_sha256,
    pinned_yin_sign_pub: inspected.pinned_yin_sign_pub,
    yang_sign_priv: yangPrivateBundle.yangSignPriv,
    sessionKey,
    allowTurn: inspected.allowTurn,
    tombstoneFile,
    dissolved: false,
    history: [],
  };
  activeYangSessions.set(session.pair_id, session);
  return {
    ok: true,
    pair_id: session.pair_id,
    label: session.label,
    allowed_tools: session.allowed_tools,
    max_turns: session.max_turns,
    turns_remaining: session.max_turns,
    expires_at: inspected.expires_at,
    wasm_turn_guard_valid: inspected.wasm_turn_guard_valid,
  };
}

/**
 * Dissolve Yang's side of the Walkie-Talkie immediately: zero-fill RAM AES-256-GCM key, erase private PEMs, and tombstone `pair_id`.
 */
export function dissolveYangSession({ pairId, reason = 'yang_operator_dissolve', matchedDocSha256 = '' } = {}) {
  const s = activeYangSessions.get(pairId);
  const tombstoneFile = s?.tombstoneFile || '';
  const turnsCompleted = s?.turn_seq || 0;
  if (s && !s.dissolved) {
    s.dissolved = true;
    s.sessionKey.fill(0);
    s.yang_sign_priv = '';
  }
  activeYangSessions.delete(pairId);
  const record = {
    pair_id: pairId,
    role: 'yang',
    dissolved_at: new Date().toISOString(),
    reason,
    matched_doc_sha256: matchedDocSha256 || null,
    turns_completed: turnsCompleted,
  };
  persistTombstone(tombstoneFile, pairId, record);
  return { ok: true, dissolved: true, ...record };
}

/**
 * Construct an encrypted, Ed25519-signed, hash-ratcheted Push-to-Talk request frame on Yang's side.
 */
export function buildEncryptedYangFrame({ pairId, toolName = '', toolArgs = {}, docContent = '', docName = '' } = {}) {
  const s = activeYangSessions.get(pairId);
  if (!s || s.dissolved) throw new Error(`Yang Walkie-Talkie ${pairId} is not active or already dissolved.`);
  if (Date.now() > s.expires_at) {
    dissolveYangSession({ pairId, reason: 'ttl_expired' });
    throw new Error(`Yang Walkie-Talkie ${pairId} expired and dissolved.`);
  }
  const nextSeq = s.turn_seq + 1;
  if (!s.allowTurn(nextSeq, s.max_turns)) {
    dissolveYangSession({ pairId, reason: 'wasm_turn_guard_exhausted' });
    throw new Error(`Yang Walkie-Talkie ${pairId} blocked by embedded WASM allow_turn(${nextSeq}, ${s.max_turns}) and dissolved.`);
  }
  if (toolName && !s.allowed_tools.includes(toolName)) {
    throw new Error(`Tool "${toolName}" is outside cartridge allowlist [${s.allowed_tools.join(', ')}].`);
  }

  const docSha = docContent ? sha256Hex(String(docContent)) : null;
  const payload = {
    pair_id: pairId,
    turn_seq: nextSeq,
    prev_ratchet: s.ratchet_hash,
    tool: toolName || null,
    arguments: toolArgs || {},
    doc_name: docName || null,
    doc_sha256: docSha,
    doc_content: docContent ? String(docContent).slice(0, 64_000) : null,
  };
  const canon = canonicalJson(payload);
  const yang_signature_hex = crypto
    .sign(null, Buffer.from(canon, 'utf8'), crypto.createPrivateKey(s.yang_sign_priv))
    .toString('hex');
  const aad = `${pairId}:${nextSeq}:${s.ratchet_hash}`;
  const wire_box = aesGcmEncrypt(s.sessionKey, canon, aad);

  return {
    pair_id: pairId,
    turn_seq: nextSeq,
    aad,
    wire_box,
    yang_signature_hex,
    sent_doc_sha256: docSha,
  };
}

/**
 * Decrypt and verify Yin's encrypted reply box, advance the forward SHA-256 hash-ratchet,
 * and auto-dissolve Yang if a matching deliverable passed through both sides or turns reached max_turns.
 */
export function verifyYinEncryptedReply({ pairId, turnSeq, replyBox, yinSignatureHex, sentDocSha256 = null } = {}) {
  const s = activeYangSessions.get(pairId);
  if (!s || s.dissolved) throw new Error(`Yang Walkie-Talkie ${pairId} is not active or already dissolved.`);
  const aad = `${pairId}:${turnSeq}:${s.ratchet_hash}:reply`;
  const replyCanon = aesGcmDecrypt(s.sessionKey, replyBox, aad);
  const yinPub = crypto.createPublicKey(s.pinned_yin_sign_pub);
  const sigOk = crypto.verify(null, Buffer.from(replyCanon, 'utf8'), yinPub, Buffer.from(yinSignatureHex || '', 'hex'));
  if (!sigOk) {
    throw new Error('Yin Ed25519 reply signature verification failed.');
  }
  const reply = JSON.parse(replyCanon);
  if (reply.pair_id !== pairId || reply.turn_seq !== turnSeq) {
    throw new Error('Yin reply pair_id or turn_seq mismatch.');
  }

  // Advance forward ratchet
  s.turn_seq = turnSeq;
  s.ratchet_hash = sha256Hex(replyCanon);
  s.history.push({ turn_seq: turnSeq, tool: reply.tool, received_doc_sha256: reply.received_doc_sha256, ratchet: s.ratchet_hash });

  let dissolution = null;
  const docMatchedBothSides =
    Boolean(sentDocSha256) &&
    reply.received_doc_sha256 === sentDocSha256 &&
    (!s.dissolve_on_doc_sha256 || s.dissolve_on_doc_sha256 === sentDocSha256);

  if (docMatchedBothSides) {
    dissolution = dissolveYangSession({ pairId, reason: 'matching_doc_delivered', matchedDocSha256: sentDocSha256 });
  } else if (turnSeq >= s.max_turns) {
    dissolution = dissolveYangSession({ pairId, reason: 'final_turn_completed' });
  }

  return {
    ok: true,
    pair_id: pairId,
    turn_seq: turnSeq,
    turns_remaining: dissolution ? 0 : s.max_turns - turnSeq,
    ratchet_hash: s.ratchet_hash,
    reply,
    dissolved: Boolean(dissolution),
    dissolution,
  };
}

/**
 * Full high-level Push-to-Talk turn over HTTP (or custom transport callback) to a live Yin FRAYMUS OS host.
 */
export async function sendWalkieTurn({
  pairId,
  toolName = '',
  toolArgs = {},
  docContent = '',
  docName = '',
  transportFn = null,
} = {}) {
  const s = activeYangSessions.get(pairId);
  if (!s || s.dissolved) throw new Error(`Yang Walkie-Talkie ${pairId} is not active or already dissolved.`);
  const frame = buildEncryptedYangFrame({ pairId, toolName, toolArgs, docContent, docName });

  let response;
  if (typeof transportFn === 'function') {
    response = await transportFn(frame);
  } else {
    if (!s.yinEndpointUrl) throw new Error('No yinEndpointUrl configured and no transportFn supplied.');
    const res = await postToYin(s.yinEndpointUrl, {
      pair_id: frame.pair_id,
      turn_seq: frame.turn_seq,
      wire_box: frame.wire_box,
      yang_signature_hex: frame.yang_signature_hex,
    });
    if (!res.ok) throw new Error(`Yin Walkie-Talkie HTTP ${res.status}: ${String(res.text || '').slice(0, 240)}`);
    try { response = JSON.parse(res.text); } catch { throw new Error('Yin Walkie-Talkie answered with something that is not JSON'); }
  }

  return verifyYinEncryptedReply({
    pairId,
    turnSeq: frame.turn_seq,
    replyBox: response.reply_box,
    yinSignatureHex: response.yin_signature_hex,
    sentDocSha256: frame.sent_doc_sha256,
  });
}

export function listYangWalkieSessions() {
  const active = [];
  for (const s of activeYangSessions.values()) {
    active.push({
      pair_id: s.pair_id,
      label: s.label,
      studio_fx_id: s.studio_fx_id,
      allowed_tools: s.allowed_tools,
      turn_seq: s.turn_seq,
      max_turns: s.max_turns,
      turns_remaining: Math.max(0, s.max_turns - s.turn_seq),
      ratchet_hash: s.ratchet_hash,
      expires_at: new Date(s.expires_at).toISOString(),
    });
  }
  return {
    ok: true,
    active_count: active.length,
    dissolved_count: memoryTombstones.size,
    active,
    dissolved: [...memoryTombstones.values()].slice(-20),
  };
}
