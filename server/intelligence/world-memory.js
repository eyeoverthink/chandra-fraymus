// Chandra (Yang) — Evidence-Tiered Epistemic World Memory (CRDT Join-Semilattice + Signed `.wasm` Delta Sync)
// Stores verified facts with explicit Evidence Tiers (`T0 < T1 < T2 < T4 < T5`), Thompson Beta utility posteriors,
// and conflict-preserving CRDT merge semantics:
//   - Higher evidence tier ALWAYS dominates lower tier
//   - Equal-tier conflicting claims from distinct signers are NEVER silently dropped — both are kept and marked DISPUTED!
//   - Exports/imports deltas as signed Sovereign `.wasm` Cartridges v2 (`fraymus.memory` section).

import {
  buildCartridgeV2,
  generateCartridgeIdentity,
  verifyCartridgeV2,
} from '../fraymus/encoding/wasm.js';

export const EVIDENCE_TIER_RANK = Object.freeze({ T0: 0, T1: 1, T2: 2, T3: 3, T4: 4, T5: 5 });

function tierRank(tier) {
  return EVIDENCE_TIER_RANK[String(tier || 'T0').toUpperCase()] ?? 0;
}

export class EpistemicWorldMemory {
  constructor({ identity = null } = {}) {
    this.identity = identity || generateCartridgeIdentity('chandra-world-memory');
    this.atoms = new Map(); // key -> atom
  }

  /** Upsert a local observation/fact atom using strict CRDT semilattice rules. */
  upsert({
    key,
    claim,
    value,
    evidence_tier = 'T1',
    cite = null,
    source_fx_id = null,
    updated_at = null,
  } = {}) {
    const k = String(key || '').trim();
    if (!k) throw new Error('Epistemic atom key is required.');
    const incoming = {
      key: k,
      claim: String(claim || ''),
      value,
      evidence_tier: String(evidence_tier || 'T1').toUpperCase(),
      cite: cite || null,
      source_fx_id: source_fx_id || this.identity.fx_id,
      alpha: 1,
      beta: 1,
      updated_at: updated_at || new Date().toISOString(),
      disputed: false,
      conflict_values: [],
    };
    return this._mergeOne(incoming);
  }

  _mergeOne(incoming) {
    const existing = this.atoms.get(incoming.key);
    if (!existing) {
      this.atoms.set(incoming.key, { ...incoming });
      return { action: 'inserted', atom: this.atoms.get(incoming.key) };
    }

    const rOld = tierRank(existing.evidence_tier);
    const rNew = tierRank(incoming.evidence_tier);
    const sameVal = JSON.stringify(existing.value) === JSON.stringify(incoming.value);

    // Higher tier strictly wins and clears prior lower-tier dispute
    if (rNew > rOld) {
      const merged = {
        ...incoming,
        alpha: existing.alpha + (incoming.alpha - 1),
        beta: existing.beta + (incoming.beta - 1),
        disputed: false,
        conflict_values: [],
      };
      this.atoms.set(incoming.key, merged);
      return { action: 'upgraded', atom: merged };
    }

    // Lower tier never overwrites higher tier
    if (rNew < rOld) {
      return { action: 'ignored_lower_tier', atom: existing };
    }

    // Equal tier + agreeing value -> corroborate (boost utility alpha + merge sources)
    if (sameVal) {
      const merged = {
        ...existing,
        alpha: existing.alpha + 1,
        updated_at: incoming.updated_at > existing.updated_at ? incoming.updated_at : existing.updated_at,
        cite: existing.cite || incoming.cite,
      };
      this.atoms.set(incoming.key, merged);
      return { action: 'corroborated', atom: merged };
    }

    // Equal tier + conflicting value -> CRDT conflict-preserving DISPUTED state!
    const conflicts = Array.isArray(existing.conflict_values) ? existing.conflict_values.slice() : [];
    const ensureEntry = (val, fx, cite) => {
      const sig = `${fx}:${JSON.stringify(val)}`;
      if (!conflicts.some((c) => `${c.source_fx_id}:${JSON.stringify(c.value)}` === sig)) {
        conflicts.push({ value: val, source_fx_id: fx, cite: cite || null });
      }
    };
    ensureEntry(existing.value, existing.source_fx_id, existing.cite);
    ensureEntry(incoming.value, incoming.source_fx_id, incoming.cite);

    const disputedAtom = {
      ...existing,
      disputed: true,
      conflict_values: conflicts,
      updated_at: incoming.updated_at > existing.updated_at ? incoming.updated_at : existing.updated_at,
    };
    this.atoms.set(incoming.key, disputedAtom);
    return { action: 'disputed', atom: disputedAtom };
  }

  /** Update Thompson Beta utility posterior when an atom helps (or hurts) a verified task. */
  recordUtility(key, helpful) {
    const a = this.atoms.get(key);
    if (!a) return null;
    if (helpful) a.alpha += 1;
    else a.beta += 1;
    return { key, alpha: a.alpha, beta: a.beta, expected_utility: Number((a.alpha / (a.alpha + a.beta)).toFixed(4)) };
  }

  /** Export all (or filtered) atoms into a signed Sovereign `.wasm` Cartridge v2 delta. */
  exportDeltaWasm({ minTier = 'T1', note = 'Epistemic World Memory CRDT Delta' } = {}) {
    const minRank = tierRank(minTier);
    const list = [...this.atoms.values()].filter((a) => tierRank(a.evidence_tier) >= minRank);
    const payload = {
      protocol: 'FRYM-MEMORY-CRDT/1',
      exporter_fx_id: this.identity.fx_id,
      exported_at: new Date().toISOString(),
      atom_count: list.length,
      atoms: list,
    };
    return buildCartridgeV2({
      dataBytes: Buffer.from(JSON.stringify(payload, null, 2), 'utf8'),
      filename: `world_memory_delta_${Date.now()}.wasm`,
      kind: 'world-memory-crdt',
      declaredActions: ['crdt_memory_merge'],
      note,
      extraSections: { 'fraymus.memory': payload },
      identity: this.identity,
    });
  }

  /** Cryptographically verify and CRDT-merge an incoming `.wasm` memory delta cartridge. */
  importDeltaWasm(wasmBuf, { expectedPublicKeyPem = '' } = {}) {
    const checked = verifyCartridgeV2(wasmBuf, {
      expectedPublicKeyPem,
      allowUntrustedSigner: !expectedPublicKeyPem,
    });
    if (!checked.ok) {
      throw new Error(`Refusing unverified memory delta .wasm: ${checked.error || 'signature invalid'}`);
    }
    const sec = checked.extra_sections['fraymus.memory'];
    if (!sec || !Array.isArray(sec.atoms)) {
      throw new Error('WASM cartridge does not contain a valid fraymus.memory CRDT section.');
    }
    const summary = { inserted: 0, upgraded: 0, corroborated: 0, disputed: 0, ignored_lower_tier: 0 };
    for (const atom of sec.atoms) {
      const r = this._mergeOne(atom);
      summary[r.action] = (summary[r.action] || 0) + 1;
    }
    return {
      ok: true,
      importer_fx_id: this.identity.fx_id,
      remote_fx_id: checked.fx_id,
      total_processed: sec.atoms.length,
      summary,
      disputed_keys: [...this.atoms.values()].filter((a) => a.disputed).map((a) => a.key),
    };
  }

  snapshot() {
    return [...this.atoms.values()].map((a) => ({
      ...a,
      expected_utility: Number((a.alpha / (a.alpha + a.beta)).toFixed(4)),
    }));
  }
}
