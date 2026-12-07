// WASM container — lightweight (single section), legacy 5-section transmuter, AND Sovereign Cartridge v2 (Yin ↔ Yang wire-compatible)
import crypto from 'node:crypto';
import { WASM_MAGIC, PHI, PHI_SEAL } from '../core/constants.js';
import { sha256hex, concat, bytesToBase64, base64ToBytes } from '../core/crypto.js';
import { isWeakPublicKey } from '../core/identity.js';
import { dnaHypervector } from './dna.js';

const WASM_HEADER_BYTES = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function sha256HexNode(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function rawEd25519PubFromPem(pem) {
  const keyObj = crypto.createPublicKey(pem);
  const spki = keyObj.export({ type: 'spki', format: 'der' });
  return new Uint8Array(spki.subarray(spki.length - 32));
}

export function generateCartridgeIdentity(label = 'chandra-yang') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const public_key_pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const private_key_pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const rawPub = rawEd25519PubFromPem(public_key_pem);
  const public_key_hex = Buffer.from(rawPub).toString('hex');
  const h = sha256HexNode(rawPub).slice(0, 16);
  const fx_id = `FX-${h.slice(0, 4).toUpperCase()}-${h.slice(4, 8).toUpperCase()}-${h.slice(8, 12).toUpperCase()}-${h.slice(12, 16).toUpperCase()}`;
  return { label, fx_id, public_key_hex, public_key_pem, private_key_pem };
}

function u8(arr) { return new Uint8Array(arr); }

function leb128(v) {
  const out = [];
  do {
    let b = v & 0x7f;
    v = Math.floor(v / 128);
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function section(id, body) {
  return concat([u8([id]), u8(leb128(body.length)), body]);
}

function encodeString(s) {
  const b = new TextEncoder().encode(s);
  return concat([u8(leb128(b.length)), b]);
}

// ═══ Lightweight WASM wrap (single fraymus.data section) ═══

export function wrapWasm(payload) {
  const name = new TextEncoder().encode('fraymus.data');
  const nameLen = leb128(name.length);
  const bodyLen = nameLen.length + name.length + payload.length;
  const bodyLenEnc = leb128(bodyLen);
  const out = new Uint8Array(8 + 1 + bodyLenEnc.length + bodyLen);
  out.set([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0], 0);
  let o = 8;
  out[o++] = 0;
  out.set(bodyLenEnc, o); o += bodyLenEnc.length;
  out.set(nameLen, o); o += nameLen.length;
  out.set(name, o); o += name.length;
  out.set(payload, o);
  return out;
}

// ═══ Full 5-section WASM transmuter ═══

function copyrightHash(sha) {
  const bytes = sha.match(/.{2}/g).map((h) => parseInt(h, 16));
  const folded = bytes.reduce((a, b, i) => a ^ (b * (1 + (i % 7))), 0);
  const phiKey = Math.round((PHI * 1e9) % 0xffffff);
  return '0x' + (folded ^ phiKey).toString(16).padStart(8, '0').toUpperCase();
}

export async function genesisBlock0(shaHex, fileName, timestamp) {
  const blockHashHex = await sha256hex(new TextEncoder().encode(`${shaHex}|${timestamp}|${PHI}`));
  return {
    block: 0,
    hash: blockHashHex,
    payload: {
      identity: fileName,
      cortex_signature: shaHex,
      initial_beliefs: ['persistence', 'reversibility', 'phi-harmony'],
    },
    parent: null,
    depth: 0,
    timestamp,
    phi_seal: '0x' + PHI_SEAL.toString(16).toUpperCase(),
  };
}

export function buildWasm(ledger, originalBytes, baselineHex, dnaBytes, genesisJson) {
  const magic = u8([0x00, 0x61, 0x73, 0x6d]);
  const version = u8([0x01, 0x00, 0x00, 0x00]);
  const typeBody = u8([0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f]);
  const funcBody = u8([0x01, 0x00]);
  const exportBody = concat([u8([0x01]), encodeString('execute'), u8([0x00, 0x00])]);
  const code = u8([0x00, 0x20, 0x00, 0x0b]);
  const codeBody = concat([u8([0x01]), u8(leb128(code.length)), code]);

  const baselineBody = concat([encodeString('fraymus.baseline'), new TextEncoder().encode(baselineHex)]);
  const dnaBody = concat([encodeString('fraymus.dna'), dnaBytes]);
  const genesisBody = concat([encodeString('fraymus.genesis'), new TextEncoder().encode(JSON.stringify(genesisJson))]);
  const ledgerBody = concat([encodeString('fraymus.ledger'), new TextEncoder().encode(JSON.stringify(ledger))]);
  const dataB64 = new TextEncoder().encode(bytesToBase64(originalBytes));
  const dataBody = concat([encodeString('fraymus.data'), dataB64]);

  return concat([
    magic, version,
    section(0x01, typeBody), section(0x03, funcBody),
    section(0x07, exportBody), section(0x0a, codeBody),
    section(0x00, baselineBody), section(0x00, dnaBody),
    section(0x00, genesisBody), section(0x00, ledgerBody),
    section(0x00, dataBody),
  ]);
}

export async function decodeWasm(buf) {
  const u = new Uint8Array(buf);
  if (u[0] !== 0x00 || u[1] !== 0x61 || u[2] !== 0x73 || u[3] !== 0x6d) {
    throw new Error('Not a WASM binary');
  }
  let i = 8;
  const sections = {};
  while (i < u.length) {
    const secId = u[i++];
    let len = 0, shift = 0;
    while (i < u.length) {
      const b = u[i++]; len |= (b & 0x7f) << shift; shift += 7;
      if (!(b & 0x80)) break;
    }
    const secEnd = i + len;
    if (secId === 0x00) {
      let nameLen = 0, ns = 0, ni = i;
      while (ni < u.length) {
        const b = u[ni++]; nameLen |= (b & 0x7f) << ns; ns += 7;
        if (!(b & 0x80)) break;
      }
      const name = new TextDecoder().decode(u.subarray(ni, ni + nameLen));
      const payload = u.subarray(ni + nameLen, secEnd);
      if (name.startsWith('fraymus.')) {
        sections[name] = { bytes: payload, text: new TextDecoder().decode(payload) };
      }
    }
    i = secEnd;
  }

  const dataB64 = sections['fraymus.data']?.text ?? null;
  let ledger = null;
  if (sections['fraymus.ledger']) {
    try { ledger = JSON.parse(sections['fraymus.ledger'].text); } catch { ledger = null; }
  }
  const baseline = sections['fraymus.baseline']?.text || null;
  const dna = sections['fraymus.dna']?.bytes || null;
  let genesis = null;
  if (sections['fraymus.genesis']) {
    try { genesis = JSON.parse(sections['fraymus.genesis'].text); } catch { genesis = null; }
  }

  if (!ledger) throw new Error('No fraymus.* DNA marker found');
  const original = dataB64 !== null ? base64ToBytes(dataB64) : null;

  return { ledger, original, baseline, dna, genesis, sectionNames: Object.keys(sections) };
}

export async function verifyWasm(buf) {
  const u = new Uint8Array(buf);
  const magicOk = u[0] === 0x00 && u[1] === 0x61 && u[2] === 0x73 && u[3] === 0x6d;
  const expected = ['fraymus.baseline', 'fraymus.dna', 'fraymus.genesis', 'fraymus.ledger', 'fraymus.data'];
  let parsed;
  try { parsed = await decodeWasm(buf); }
  catch (e) { return { magicOk, valid: false, error: e.message, sections: [], expected }; }

  const present = parsed.sectionNames || [];
  const allPresent = expected.every((n) => present.includes(n));
  let actualSha256 = null;
  if (parsed.original) {
    try { actualSha256 = await sha256hex(parsed.original); } catch { actualSha256 = null; }
  }
  const baselineMatchesActual = !!actualSha256 && actualSha256 === parsed.baseline;
  const sizeMatch = !!parsed.original && typeof parsed.ledger?.size === 'number' && parsed.original.length === parsed.ledger.size;

  return {
    magicOk,
    valid: magicOk && allPresent && baselineMatchesActual && sizeMatch,
    baseline: parsed.baseline,
    actualSha256,
    baselineMatchesActual,
    sizeMatch,
    dnaSize: parsed.dna?.length || 0,
    genesis: parsed.genesis,
    ledger: parsed.ledger,
    expected,
  };
}

export async function transmute(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const sha = await sha256hex(bytes);
  const ext = (file.name.split('.').pop() || 'bin').toLowerCase();
  const timestamp = new Date().toISOString();
  const ledger = {
    original: file.name,
    file_type: ext,
    size: bytes.length,
    sha256: sha,
    copyright_hash: copyrightHash(sha),
    timestamp,
    agent: 'Fraymus/MasterSystem',
    reversible: true,
    data_section: 'fraymus.data',
    sections: ['fraymus.baseline', 'fraymus.dna', 'fraymus.genesis', 'fraymus.ledger', 'fraymus.data'],
    lineage: ['HASH', 'LEDGER', 'BUILD'],
  };
  const dna = dnaHypervector(bytes, sha);
  const genesis = await genesisBlock0(sha, file.name, timestamp);
  const wasm = buildWasm(ledger, bytes, sha, dna, genesis);
  return { wasm, ledger, sha256: sha, size: wasm.length, dna, genesis };
}

export async function decodeWasmFile(file) {
  const buf = await file.arrayBuffer();
  const r = await decodeWasm(buf);
  const sha = r.original ? await sha256hex(r.original) : null;
  return { ...r, sha256: sha };
}

// ═══ Sovereign Cartridge v2 (Yin ↔ Yang Wire-Compatible, Zero Base64 Bloat, Multi-Studio Relay Chain) ═══

function buildCustomSec(name, payloadBytes) {
  const payload = payloadBytes instanceof Uint8Array ? payloadBytes : new TextEncoder().encode(String(payloadBytes));
  const body = concat([encodeString(name), payload]);
  return section(0x00, body);
}

/**
 * Parse every section of a WebAssembly 1.0 binary, preserving repeated custom sections
 * (such as append-only `fraymus.relay` counter-signature chains) and tracking byte offsets.
 */
export function parseCartridgeSections(buf) {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u.length < 8 || u[0] !== 0x00 || u[1] !== 0x61 || u[2] !== 0x73 || u[3] !== 0x6d) {
    throw new Error('Invalid WebAssembly 1.0 header (expected \\0asm v1).');
  }
  const sections = [];
  let pos = 8;
  while (pos < u.length) {
    const startOffset = pos;
    const sectionId = u[pos++];
    let size = 0, shift = 0;
    while (pos < u.length) {
      const b = u[pos++];
      size |= (b & 0x7f) << shift;
      shift += 7;
      if (!(b & 0x80)) break;
      if (shift > 35) throw new Error('ULEB128 overflow in WASM section size.');
    }
    if (pos + size > u.length) throw new Error('Truncated WebAssembly section.');
    const body = u.subarray(pos, pos + size);
    pos += size;
    if (sectionId === 0x00) {
      let nameLen = 0, ns = 0, ni = 0;
      while (ni < body.length) {
        const b = body[ni++];
        nameLen |= (b & 0x7f) << ns;
        ns += 7;
        if (!(b & 0x80)) break;
        if (ns > 35) throw new Error('ULEB128 overflow in custom section name.');
      }
      if (ni + nameLen > body.length) throw new Error('Invalid custom section name length.');
      const name = new TextDecoder().decode(body.subarray(ni, ni + nameLen));
      const payload = body.subarray(ni + nameLen);
      sections.push({ sectionId, name, payload, startOffset, endOffset: pos });
    } else {
      sections.push({ sectionId, name: null, payload: body, startOffset, endOffset: pos });
    }
  }
  return sections;
}

/**
 * Build a Sovereign `.wasm` Cartridge v2 storing raw binary `fraymus.data` (no base64 bloat),
 * optional zero-import executable WASM 1.0 core module, extra `fraymus.*` sections
 * (`fraymus.route`, `fraymus.evidence`, `fraymus.ecs`, `fraymus.source`), and an Ed25519-signed `fraymus.baseline`
 * that is 100% wire-compatible with FRAYMUS OS (`engines/media/wasmTransmuter.js`).
 */
export function buildCartridgeV2({
  dataBytes,
  filename = 'artifact.bin',
  kind = 'artifact',
  declaredActions = [],
  note = '',
  codeModuleBytes = null,
  extraSections = {},
  identity = null,
} = {}) {
  const raw = dataBytes instanceof Uint8Array
    ? dataBytes
    : new TextEncoder().encode(typeof dataBytes === 'string' ? dataBytes : JSON.stringify(dataBytes ?? {}));
  const id = identity || generateCartridgeIdentity('chandra-yang');
  const dataSha = sha256HexNode(raw);
  const ext = (String(filename).split('.').pop() || 'bin').toLowerCase();

  let baseModule = WASM_HEADER_BYTES;
  if (codeModuleBytes) {
    const modU8 = codeModuleBytes instanceof Uint8Array ? codeModuleBytes : new Uint8Array(codeModuleBytes);
    if (!WebAssembly.validate(modU8)) {
      throw new Error('Embedded codeModuleBytes failed WebAssembly.validate().');
    }
    baseModule = modU8;
  }

  const meta = {
    format: 'fraymus-wasm-container-v1',
    cartridge_version: 2,
    filename: String(filename),
    kind: String(kind),
    ext,
    bytes: raw.length,
    data_sha256: dataSha,
    declared_actions: Array.isArray(declaredActions) ? declaredActions.slice(0, 32) : [],
    note: String(note || '').slice(0, 280),
    has_executable_wasm: Boolean(codeModuleBytes),
    extra_sections: Object.keys(extraSections || {}),
    created_at: new Date().toISOString(),
  };
  const metaBuf = Buffer.from(canonicalJson(meta), 'utf8');
  const baselineClaim = {
    fx_id: id.fx_id,
    data_sha256: dataSha,
    meta_sha256: sha256HexNode(metaBuf),
    bytes: raw.length,
    filename: meta.filename,
  };
  const sigHex = crypto
    .sign(null, Buffer.from(canonicalJson(baselineClaim), 'utf8'), crypto.createPrivateKey(id.private_key_pem))
    .toString('hex');
  const baseline = {
    ...baselineClaim,
    public_key_pem: id.public_key_pem,
    signature_hex: sigHex,
  };
  const baselineBuf = Buffer.from(canonicalJson(baseline), 'utf8');

  const chunks = [
    baseModule,
    buildCustomSec('fraymus.meta', metaBuf),
    buildCustomSec('fraymus.data', raw),
  ];
  for (const [secName, secVal] of Object.entries(extraSections || {})) {
    if (!secName.startsWith('fraymus.')) continue;
    const secBytes = secVal instanceof Uint8Array
      ? secVal
      : Buffer.from(typeof secVal === 'string' ? secVal : canonicalJson(secVal), 'utf8');
    chunks.push(buildCustomSec(secName, secBytes));
  }
  chunks.push(buildCustomSec('fraymus.baseline', baselineBuf));

  const wasm = concat(chunks);
  if (!WebAssembly.validate(wasm)) {
    throw new Error('Constructed Cartridge v2 failed WebAssembly.validate().');
  }
  return {
    ok: true,
    wasm,
    wasm_sha256: sha256HexNode(wasm),
    data_sha256: dataSha,
    bytes: wasm.length,
    fx_id: id.fx_id,
    public_key_pem: id.public_key_pem,
    meta,
    sections: parseCartridgeSections(wasm).filter((s) => s.name).map((s) => s.name),
  };
}

/**
 * Verify a Sovereign `.wasm` Cartridge (produced by EITHER FRAYMUS OS Yin or Chandra Yang),
 * enforcing WebAssembly.validate(), Curve25519 small-order torsion guards, SHA-256 digests,
 * Ed25519 baseline signature, AND full append-only `fraymus.relay` counter-signature chain!
 */
export function verifyCartridgeV2(buf, { expectedPublicKeyPem = '', allowUntrustedSigner = true } = {}) {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const wasmValid = WebAssembly.validate(u);
  if (!wasmValid) {
    return { ok: false, wasm_valid: false, error: 'Binary failed WebAssembly.validate().' };
  }
  const sections = parseCartridgeSections(u);
  const byName = new Map();
  const relaySections = [];
  for (const s of sections) {
    if (s.name === 'fraymus.relay') relaySections.push(s);
    else if (s.name) byName.set(s.name, s.payload);
  }
  const metaBuf = byName.get('fraymus.meta');
  const dataBuf = byName.get('fraymus.data');
  const baseBuf = byName.get('fraymus.baseline');
  if (!metaBuf || !dataBuf || !baseBuf) {
    return {
      ok: false,
      wasm_valid: wasmValid,
      error: 'Missing required fraymus.meta / fraymus.data / fraymus.baseline sections.',
      section_names: sections.filter((s) => s.name).map((s) => s.name),
    };
  }

  const meta = JSON.parse(new TextDecoder().decode(metaBuf));
  const baseline = JSON.parse(new TextDecoder().decode(baseBuf));
  const actualDataSha = sha256HexNode(dataBuf);
  const actualMetaSha = sha256HexNode(metaBuf);
  const bytesOk = Number(baseline.bytes) === dataBuf.length;
  const dataOk = actualDataSha === baseline.data_sha256 && actualDataSha === meta.data_sha256 && bytesOk;
  const metaOk = actualMetaSha === baseline.meta_sha256;

  const verifyPem = expectedPublicKeyPem || (allowUntrustedSigner ? String(baseline.public_key_pem || '') : '');
  let sigOk = false;
  let weakKey = false;
  try {
    const rawPub = rawEd25519PubFromPem(verifyPem);
    weakKey = isWeakPublicKey(rawPub);
    if (!weakKey) {
      const claimCanonical = canonicalJson({
        fx_id: baseline.fx_id,
        data_sha256: baseline.data_sha256,
        meta_sha256: baseline.meta_sha256,
        bytes: baseline.bytes,
        filename: baseline.filename,
      });
      sigOk = crypto.verify(
        null,
        Buffer.from(claimCanonical, 'utf8'),
        crypto.createPublicKey(verifyPem),
        Buffer.from(baseline.signature_hex || '', 'hex')
      );
    }
  } catch {
    sigOk = false;
  }

  // Verify every append-only `fraymus.relay` hop sequentially against the exact prefix bytes before it
  const relayHops = [];
  let relayChainOk = true;
  for (let i = 0; i < relaySections.length; i++) {
    const rs = relaySections[i];
    const prefixSha = sha256HexNode(u.subarray(0, rs.startOffset));
    let hopOk = false;
    let hopParsed = null;
    try {
      hopParsed = JSON.parse(new TextDecoder().decode(rs.payload));
      const rawHopPub = rawEd25519PubFromPem(hopParsed.public_key_pem || '');
      const hopWeak = isWeakPublicKey(rawHopPub);
      const claim = canonicalJson({
        prev_wasm_sha256: hopParsed.prev_wasm_sha256,
        fx_id: hopParsed.fx_id,
        note: hopParsed.note,
        at: hopParsed.at,
      });
      const hopSigOk = !hopWeak && crypto.verify(
        null,
        Buffer.from(claim, 'utf8'),
        crypto.createPublicKey(hopParsed.public_key_pem),
        Buffer.from(hopParsed.signature_hex || '', 'hex')
      );
      hopOk = hopSigOk && hopParsed.prev_wasm_sha256 === prefixSha;
    } catch {
      hopOk = false;
    }
    if (!hopOk) relayChainOk = false;
    relayHops.push({
      hop: i + 1,
      fx_id: hopParsed?.fx_id || 'unknown',
      note: hopParsed?.note || '',
      at: hopParsed?.at || null,
      prev_sha_ok: hopParsed?.prev_wasm_sha256 === prefixSha,
      verified: hopOk,
    });
  }

  const hasCodeSection = sections.some((s) => s.sectionId === 0x0a);
  const hasImportSection = sections.some((s) => s.sectionId === 0x02);
  const extraSections = {};
  for (const [k, v] of byName.entries()) {
    if (!['fraymus.meta', 'fraymus.data', 'fraymus.baseline'].includes(k)) {
      const txt = new TextDecoder().decode(v);
      try { extraSections[k] = JSON.parse(txt); } catch { extraSections[k] = { bytes: v.length }; }
    }
  }

  return {
    ok: Boolean(wasmValid && dataOk && metaOk && sigOk && !weakKey && relayChainOk),
    wasm_valid: wasmValid,
    data_sha_ok: dataOk,
    meta_sha_ok: metaOk,
    signature_ok: sigOk,
    weak_key_rejected: weakKey,
    relay_chain_ok: relayChainOk,
    relay_hops: relayHops,
    has_executable_wasm: hasCodeSection,
    zero_import_safe: !hasImportSection,
    fx_id: baseline.fx_id || '',
    public_key_pem: baseline.public_key_pem || '',
    meta,
    data_bytes: dataBuf,
    extra_sections: extraSections,
    wasm_sha256: sha256HexNode(u),
  };
}

/**
 * Append a cryptographically chained `fraymus.relay` counter-signature hop (Multi-Studio Relay Baton).
 * Wire-compatible with `fraymus-os/engines/media/wasmTransmuter.js#cosignRelayWasmCore`.
 */
export function cosignRelayCartridge(buf, { identity = null, note = 'chandra-yang relay hop' } = {}) {
  const existing = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const checked = verifyCartridgeV2(existing, { allowUntrustedSigner: true });
  if (!checked.ok) {
    throw new Error(`Refusing to counter-sign invalid or tampered .wasm cartridge (${checked.error || 'verification failed'}).`);
  }
  const id = identity || generateCartridgeIdentity('chandra-yang');
  const prevSha = sha256HexNode(existing);
  const claim = {
    prev_wasm_sha256: prevSha,
    fx_id: id.fx_id,
    note: String(note || 'relay hop').slice(0, 240),
    at: new Date().toISOString(),
  };
  const sigHex = crypto
    .sign(null, Buffer.from(canonicalJson(claim), 'utf8'), crypto.createPrivateKey(id.private_key_pem))
    .toString('hex');
  const relayPayload = Buffer.from(
    canonicalJson({ ...claim, public_key_pem: id.public_key_pem, signature_hex: sigHex }),
    'utf8'
  );
  const nextWasm = concat([existing, buildCustomSec('fraymus.relay', relayPayload)]);
  if (!WebAssembly.validate(nextWasm)) {
    throw new Error('Counter-signed relay cartridge failed WebAssembly.validate().');
  }
  return {
    ok: true,
    wasm: nextWasm,
    hop_count: checked.relay_hops.length + 1,
    signer_fx_id: id.fx_id,
    prev_wasm_sha256: prevSha,
    new_wasm_sha256: sha256HexNode(nextWasm),
  };
}
