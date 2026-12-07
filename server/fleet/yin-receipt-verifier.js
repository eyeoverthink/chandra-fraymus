// Chandra (Yang) — Zero-Dependency Offline Verifier for FRAYMUS OS (Yin) SVA-ER/1 Receipts
// Independently verifies Ed25519 signatures (from raw 32-byte pubkey hex OR PEM), Curve25519 torsion guards,
// domain-separated SHA-256 Merkle roots (`leaf:` / `node:`), and deliverable digests produced by
// `fraymus-os/engines/media/nomadPortal.js#exportSvaEr1ReceiptCore`.

import crypto from 'node:crypto';
import { isWeakPublicKey } from '../fraymus/core/identity.js';
import { canonicalJson } from '../fraymus/encoding/wasm.js';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function merkleRootHex(leafHashes) {
  if (!Array.isArray(leafHashes) || leafHashes.length === 0) return sha256Hex('empty');
  let level = leafHashes.map((h) => sha256Hex(`leaf:${h}`));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] || left;
      next.push(sha256Hex(`node:${left}:${right}`));
    }
    level = next;
  }
  return level[0];
}

function keyObjFromHexOrPem({ expectedPublicKeyHex = '', expectedPublicKeyPem = '', statement = {} }) {
  if (expectedPublicKeyPem) {
    const obj = crypto.createPublicKey(expectedPublicKeyPem);
    const spki = obj.export({ type: 'spki', format: 'der' });
    return { keyObj: obj, rawPub: new Uint8Array(spki.subarray(spki.length - 32)) };
  }
  const hexKey = String(expectedPublicKeyHex || statement.public_key_hex || '').trim();
  if (/^[0-9a-f]{64}$/i.test(hexKey)) {
    const raw = Buffer.from(hexKey, 'hex');
    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
    return {
      keyObj: crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' }),
      rawPub: new Uint8Array(raw),
    };
  }
  return null;
}

/**
 * Offline cryptographic verifier for SVA-ER/1 receipts minted by FRAYMUS OS (Yin).
 */
export function verifyYinSvaEr1Receipt(
  receipt,
  { expectedPublicKeyHex = '', expectedPublicKeyPem = '', expectedDeliverableSha256 = '' } = {}
) {
  if (!receipt || typeof receipt !== 'object') {
    return { ok: false, outcome: 'invalid', error: 'Receipt object is required.' };
  }
  const spec = String(receipt.spec || receipt.statement?.spec || '').toLowerCase();
  if (spec !== 'sva-er/1') {
    return { ok: false, outcome: 'invalid', error: `Unsupported receipt spec: ${spec}` };
  }

  const statement = receipt.statement;
  if (!statement || typeof statement !== 'object') {
    return { ok: false, outcome: 'invalid', error: 'Missing statement object.' };
  }

  // Recompute domain-separated Merkle root
  const leaves = Array.isArray(receipt.leaf_hashes) ? receipt.leaf_hashes : [];
  const recomputedRoot = merkleRootHex(leaves);
  const merkleOk = leaves.length > 0 ? recomputedRoot === statement.merkle_root : Boolean(statement.merkle_root);

  // Resolve Ed25519 public key and run Curve25519 small-order torsion guard
  const resolvedKey = keyObjFromHexOrPem({ expectedPublicKeyHex, expectedPublicKeyPem, statement });
  if (!resolvedKey) {
    return { ok: false, outcome: 'missing_key', error: 'No Ed25519 public key hex or PEM provided.' };
  }
  let sigOk = false;
  let weakKey = false;
  try {
    weakKey = isWeakPublicKey(resolvedKey.rawPub);
    if (!weakKey) {
      sigOk = crypto.verify(
        null,
        Buffer.from(canonicalJson(statement), 'utf8'),
        resolvedKey.keyObj,
        Buffer.from(String(receipt.signature_hex || ''), 'hex')
      );
    }
  } catch {
    sigOk = false;
  }

  const deliverableOk =
    !expectedDeliverableSha256 ||
    String(statement.deliverable_sha256 || '').toLowerCase() === String(expectedDeliverableSha256).toLowerCase();

  const ok = Boolean(merkleOk && sigOk && !weakKey && deliverableOk);
  return {
    ok,
    outcome: ok ? 'verified' : 'rejected',
    spec: 'sva-er/1',
    issuer_fx_id: statement.fx_id || null,
    merkle_ok: merkleOk,
    recomputed_merkle_root: recomputedRoot,
    signature_ok: sigOk,
    weak_key_rejected: weakKey,
    deliverable_ok: deliverableOk,
    entry_count: Number(statement.entry_count ?? leaves.length),
  };
}
