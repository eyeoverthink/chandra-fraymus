// Memory Bridge — connects Intelligence stack outputs to Vertiso episodic memory
// Heart readings, dreams, cognition results, and consciousness proofs become
// searchable memories with provenance tags: [measured], [recall], [imagined].

const AGENT_ID = 'fraymus-intelligence';
const INTENSITY_THRESHOLD = 0.5;

export class MemoryBridge {
  constructor(vertiso) {
    this.vertiso = vertiso;
    this.recentHashes = new Set();
  }

  async storeHeartReading(reading) {
    if (!this.vertiso || reading.intensity < INTENSITY_THRESHOLD) return null;
    const hash = `heart:${reading.primary}:${Math.round(reading.intensity * 100)}`;
    if (this.recentHashes.has(hash)) return null;
    this.recentHashes.add(hash);
    if (this.recentHashes.size > 200) {
      const first = this.recentHashes.values().next().value;
      this.recentHashes.delete(first);
    }

    const content = `Emotion reading: ${reading.primary} at ${Math.round(reading.intensity * 100)}% intensity. ` +
      `Sentiment: ${reading.sentiment > 0 ? 'positive' : reading.sentiment < 0 ? 'negative' : 'neutral'}. ` +
      (reading.triggers?.length ? `Triggered by: ${reading.triggers.map(t => t.word).join(', ')}.` : '') +
      (reading.sarcasm ? ' Sarcasm detected.' : '');

    return this.vertiso.store({
      agentId: AGENT_ID,
      content,
      namespace: 'heart',
      importance: Math.min(1, reading.intensity),
      provenance: 'measured',
      confidence: reading.confidence || reading.intensity,
      metadata: { type: 'heart', primary: reading.primary, intensity: reading.intensity },
    });
  }

  async storeDream(dream) {
    if (!this.vertiso || !dream.body) return null;
    const content = `Dream #${dream.number} (${dream.kind}): ${dream.body.slice(0, 500)}`;

    return this.vertiso.store({
      agentId: AGENT_ID,
      content,
      namespace: 'dreams',
      importance: 0.7,
      provenance: 'imagined',
      confidence: dream.signed ? 0.9 : 0.6,
      metadata: { type: 'dream', number: dream.number, kind: dream.kind, signed: !!dream.signed },
    });
  }

  async storeConsciousnessProof(proofResult) {
    if (!this.vertiso || !proofResult.proofs) return null;
    const passed = proofResult.proofs.filter(p => p.passed).length;
    const content = `Consciousness proof: ${passed}/${proofResult.proofs.length} passed. ` +
      proofResult.proofs.map(p => `${p.proof}: ${p.passed ? 'PASS' : 'FAIL'}`).join(', ') +
      `. Architecture: ${proofResult.architecture || 'FraymusStrangeLoop'}.`;

    return this.vertiso.store({
      agentId: AGENT_ID,
      content,
      namespace: 'consciousness',
      importance: proofResult.allPassed ? 0.9 : 0.5,
      provenance: 'measured',
      confidence: passed / proofResult.proofs.length,
      metadata: { type: 'consciousness', allPassed: proofResult.allPassed, passed },
    });
  }

  async storeCognitionResult(result) {
    if (!this.vertiso || result.quick) return null;
    const content = `Cognition: ${result.phase} phase. ` +
      `Emotion: ${result.feeling?.primary} (${Math.round((result.feeling?.intensity || 0) * 100)}%). ` +
      (result.response ? `Response length: ${result.response.length} chars. ` : '') +
      `Duration: ${result.durationMs}ms.`;

    return this.vertiso.store({
      agentId: AGENT_ID,
      content,
      namespace: 'cognition',
      importance: 0.4,
      provenance: 'measured',
      confidence: 0.8,
      metadata: { type: 'cognition', phase: result.phase, durationMs: result.durationMs },
    });
  }

  async storeChainFindings(run) {
    if (!this.vertiso || !run?.ledger) return null;
    const PROTECTED = new Set(['contradictions', 'unsupported_claims']);
    const fields = ['new_logic', 'improved_logic', 'contradictions', 'implementation_steps', 'test_cases', 'unsupported_claims', 'remaining_dependencies'];
    let stored = 0;

    for (const field of fields) {
      const entries = run.ledger[field] || [];
      const verified = entries.filter(e => e.verified);
      const warnings = PROTECTED.has(field) ? entries : [];
      const toStore = [...new Map([...verified, ...warnings].map(e => [e.text, e])).values()];

      for (const entry of toStore.slice(0, 10)) {
        const hash = `chain:${run.id}:${field}:${entry.text?.slice(0, 60)}`;
        if (this.recentHashes.has(hash)) continue;
        this.recentHashes.add(hash);

        const importance = PROTECTED.has(field) ? 0.9 : entry.verified ? 0.8 : 0.5;
        await this.vertiso.store({
          agentId: AGENT_ID,
          content: `[Chain/${field}] ${entry.text}`,
          namespace: 'chain',
          importance,
          provenance: entry.verified ? 'measured' : 'imagined',
          confidence: entry.verified ? 0.95 : 0.5,
          metadata: { type: 'chain', field, stage: entry.stage, runId: run.id, objective: run.objective?.slice(0, 200), verified: !!entry.verified, rejected: !!entry.rejected },
        });
        stored++;
      }
    }

    return { stored, runId: run.id };
  }

  /**
   * Generic key/value memory for callers outside the intelligence stack (analytics insights, distribution results).
   * They called store()/recall(), which did not exist, so their writes and reads silently did nothing.
   */
  async store(key, value, { provenance = 'measured', type = 'note', importance = 0.5 } = {}) {
    if (!this.vertiso || !key) return null;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (!text) return null;
    const ns = String(type).replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || 'note';
    return this.vertiso.store({
      agentId: AGENT_ID,
      content: `[${String(key).slice(0, 120)}] ${text.slice(0, 2000)}`,
      namespace: ns,
      importance: Math.max(0, Math.min(1, Number(importance) || 0.5)),
      provenance: ['measured', 'recall', 'imagined'].includes(provenance) ? provenance : 'measured',
      confidence: 0.7,
      metadata: { type: ns, key: String(key).slice(0, 200) },
    });
  }

  async recall(query, limit = 5) { return this.recallRelated(query, limit); }

  async recallRelated(query, limit = 5) {
    if (!this.vertiso) return [];
    return this.vertiso.recallGlobal({ query, limit, minSimilarity: 0.3 });
  }

  async stats() {
    if (!this.vertiso) return { connected: false };
    const s = this.vertiso.stats(AGENT_ID);
    return { connected: true, agentId: AGENT_ID, ...s };
  }

  recentCognitionTypes(limit = 50) {
    if (!this.vertiso) return { types: {}, total: 0, latest: null };
    const rows = this.vertiso.db.prepare(
      `SELECT json_extract(metadata, '$.type') as mtype, COUNT(*) as n, MAX(created_at) as latest
       FROM vertiso_memories WHERE agent_id = ? AND namespace = 'cognition'
       GROUP BY mtype ORDER BY n DESC LIMIT ?`
    ).all(AGENT_ID, limit);
    const total = rows.reduce((s, r) => s + r.n, 0);
    const latest = rows.reduce((m, r) => Math.max(m, r.latest || 0), 0);
    return {
      types: Object.fromEntries(rows.map(r => [r.mtype || 'unknown', r.n])),
      total,
      latest: latest || null,
    };
  }
}
