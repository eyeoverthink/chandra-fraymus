import React, { useState, useEffect } from 'react';

const card = { background: '#12121a', border: '1px solid #222', borderRadius: 8, padding: 16, marginBottom: 12 };
const btn = { padding: '6px 14px', borderRadius: 6, border: '1px solid #333', background: '#1a1a2e', color: '#a78bfa', cursor: 'pointer', fontSize: 12 };
const input = { padding: '6px 10px', borderRadius: 6, border: '1px solid #333', background: '#0d0d14', color: '#ccc', fontSize: 12, flex: 1 };
const label = { fontSize: 11, color: '#666', marginBottom: 4, display: 'block' };

async function api(url, opts) {
  const r = await fetch(url, opts);
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`HTTP ${r.status}: ${text.slice(0, 160) || 'empty reply'}`); }
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}
const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function AgentSelect({ value, onChange, agents, width }) {
  if (!agents.length) return <input style={{ ...input, width }} value={value} onChange={e => onChange(e.target.value)} />;
  const ids = agents.some(a => a.id === value) ? agents : [{ id: value, name: value }, ...agents];
  return (
    <select style={{ ...input, width }} value={value} onChange={e => onChange(e.target.value)}>
      {ids.map(a => <option key={a.id} value={a.id}>{a.name && a.name !== a.id ? `${a.name} (${a.id})` : a.id}</option>)}
    </select>
  );
}

export default function VertisoPanel({ wsEvent }) {
  const [agents, setAgents] = useState([]);
  const [error, setError] = useState(null);
  const [history, setHistory] = useState(null);
  const [realMetrics, setRealMetrics] = useState(null);
  const [busy, setBusy] = useState(null);
  const [memStats, setMemStats] = useState(null);
  const [rsiStatus, setRsiStatus] = useState(null);
  const [storeAgent, setStoreAgent] = useState('concierge');
  const [storeContent, setStoreContent] = useState('');
  const [recallAgent, setRecallAgent] = useState('concierge');
  const [recallQuery, setRecallQuery] = useState('');
  const [memories, setMemories] = useState([]);
  const [evolveAgent, setEvolveAgent] = useState('concierge');
  const [genome, setGenome] = useState(null);
  const [reflection, setReflection] = useState(null);
  const [result, setResult] = useState(null);

  const load = () => {
    api('/api/vertiso/stats').then(setMemStats).catch(e => setError(`Memory stats: ${e.message}`));
    api('/api/rsi/status').then(setRsiStatus).catch(e => setError(`RSI status: ${e.message}`));
  };
  useEffect(() => {
    load();
    api('/api/fleet/agents').then(d => setAgents((d.agents || []).map(a => ({ id: a.id, name: a.name })))).catch(e => setError(`Agent list: ${e.message}`));
  }, []);
  // the agent's real outcome stats (judged goal executions, last 7 days) are the only honest source for Evolve
  useEffect(() => {
    setRealMetrics(null);
    api(`/api/goal-executor/quality/${encodeURIComponent(evolveAgent)}`).then(setRealMetrics).catch(e => setRealMetrics({ error: e.message }));
  }, [evolveAgent]);
  const guard = (name, fn) => async () => {
    setBusy(name); setError(null);
    try { await fn(); } catch (e) { setError(`${name}: ${e.message}`); } finally { setBusy(null); }
  };
  useEffect(() => {
    if (wsEvent?.type && ['memory', 'rsi', 'v3'].includes(wsEvent.type)) load();
  }, [wsEvent]);

  const doStore = guard('Store', async () => {
    if (!storeContent.trim()) return;
    setResult(await post('/api/vertiso/store', { agentId: storeAgent, content: storeContent }));
    setStoreContent('');
    load();
  });

  const doRecall = guard('Recall', async () => {
    if (!recallQuery.trim()) return;
    const data = await post('/api/vertiso/recall', { agentId: recallAgent, query: recallQuery, limit: 8 });
    setMemories(data.memories || []);
  });

  // Two of the four fitness inputs have a real source: completion rate and mean judged quality of this agent's goal
  // executions. The other two (tool efficiency, memory use) are not measured anywhere, so they are not sent; the RSI
  // engine then scores them at its neutral 0.5 and the panel says so.
  const enoughData = realMetrics && !realMetrics.error && realMetrics.n >= 3 && realMetrics.mean != null;
  const doEvolve = guard('Evolve', async () => {
    if (!enoughData) throw new Error('not enough measured outcomes for this agent yet');
    const metrics = { taskCompletion: realMetrics.completionRate, responseQuality: realMetrics.mean };
    setResult(await post('/api/rsi/evolve', { agentId: evolveAgent, metrics }));
    load();
    setHistory((await api(`/api/rsi/history/${encodeURIComponent(evolveAgent)}`)).history || []);
  });

  const doReflect = guard('Reflect', async () => {
    setReflection(await post('/api/rsi/reflect', { agentId: evolveAgent }));
  });

  const doGetGenome = guard('Genome', async () => {
    setGenome(await api(`/api/rsi/genome/${encodeURIComponent(evolveAgent)}`));
  });

  const doHistory = guard('History', async () => {
    setHistory((await api(`/api/rsi/history/${encodeURIComponent(evolveAgent)}`)).history || []);
  });

  return (
    <div style={{ padding: 24, maxWidth: 900 }}>
      <h2 style={{ color: '#a78bfa', fontSize: 20, marginBottom: 8 }}>Vertiso Memory + RSI</h2>
      <p style={{ color: '#666', fontSize: 12, marginBottom: 8 }}>Vector-similarity episodic memory & recursive self-improvement for all agents</p>
      <p style={{ color: '#888', fontSize: 12, marginBottom: 16 }}>
        The Vertiso store is separate from the agent memories agents recall from (about 12,000 notes): it holds only what the intelligence stack
        and this panel write, so its count is not the system's whole memory. To browse the notes agents actually use, open the Memory Browser panel
        (Detail Drawer, "Memory").
      </p>
      {error && <div style={{ color: '#f87171', fontSize: 12, marginBottom: 12 }}>{error}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 20 }}>
        <div style={card}>
          <div style={{ color: '#a78bfa', fontSize: 13, fontWeight: 600, marginBottom: 8 }}>Memory Stats</div>
          {memStats ? (
            <>
              <div style={{ color: '#ccc', fontSize: 24, fontWeight: 700 }}>{memStats.totalMemories}</div>
              <div style={{ color: '#666', fontSize: 11 }}>total memories · {memStats.totalConsolidations} consolidations</div>
              {Object.entries(memStats.byAgent || {}).sort((x, y) => y[1] - x[1]).map(([a, n]) => (
                <div key={a} style={{ color: '#888', fontSize: 11, marginTop: 4 }}>{a}: {n} memories</div>
              ))}
            </>
          ) : <div style={{ color: '#555' }}>Loading...</div>}
        </div>
        <div style={card}>
          <div style={{ color: '#a78bfa', fontSize: 13, fontWeight: 600, marginBottom: 8 }}>RSI Status</div>
          {rsiStatus ? (
            <>
              <div style={{ color: '#ccc', fontSize: 24, fontWeight: 700 }}>{rsiStatus.totalGenerations}</div>
              <div style={{ color: '#666', fontSize: 11 }}>generations · {rsiStatus.totalImprovements} improvements</div>
              {(rsiStatus.agents || []).map(a => (
                <div key={a.agentId} style={{ color: '#888', fontSize: 11, marginTop: 4 }}>
                  {a.agentId}: gen {a.generation}, fitness {a.bestFitness?.toFixed(3)}
                </div>
              ))}
            </>
          ) : <div style={{ color: '#555' }}>Loading...</div>}
        </div>
      </div>

      <div style={card}>
        <div style={{ color: '#a78bfa', fontSize: 13, fontWeight: 600, marginBottom: 12 }}>Store Memory</div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
          <div>
            <span style={label}>Agent ID</span>
            <AgentSelect width={160} agents={agents} value={storeAgent} onChange={setStoreAgent} />
          </div>
          <div style={{ flex: 1 }}>
            <span style={label}>Content</span>
            <input style={input} value={storeContent} onChange={e => setStoreContent(e.target.value)} placeholder="Memory to store..." onKeyDown={e => e.key === 'Enter' && doStore()} />
          </div>
          <div style={{ alignSelf: 'flex-end' }}><button style={btn} onClick={doStore}>Store</button></div>
        </div>
      </div>

      <div style={card}>
        <div style={{ color: '#a78bfa', fontSize: 13, fontWeight: 600, marginBottom: 12 }}>Recall (Semantic Search)</div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
          <div>
            <span style={label}>Agent ID</span>
            <AgentSelect width={160} agents={agents} value={recallAgent} onChange={setRecallAgent} />
          </div>
          <div style={{ flex: 1 }}>
            <span style={label}>Query</span>
            <input style={input} value={recallQuery} onChange={e => setRecallQuery(e.target.value)} placeholder="Search memories..." onKeyDown={e => e.key === 'Enter' && doRecall()} />
          </div>
          <div style={{ alignSelf: 'flex-end' }}><button style={btn} onClick={doRecall}>Recall</button></div>
        </div>
        {memories.length > 0 && (
          <div style={{ marginTop: 8 }}>
            {memories.map((m, i) => (
              <div key={i} style={{ padding: 8, background: '#0d0d14', borderRadius: 6, marginBottom: 6, fontSize: 12 }}>
                <div style={{ color: '#a78bfa', fontWeight: 600 }}>Score: {m.score} · Sim: {m.similarity}</div>
                <div style={{ color: '#ccc', marginTop: 4 }}>{m.content}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div style={card}>
        <div style={{ color: '#a78bfa', fontSize: 13, fontWeight: 600, marginBottom: 12 }}>Recursive Self-Improvement</div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <div>
            <span style={label}>Agent ID</span>
            <AgentSelect width={200} agents={agents} value={evolveAgent} onChange={setEvolveAgent} />
          </div>
          <div style={{ alignSelf: 'flex-end', display: 'flex', gap: 6 }}>
            <button style={{ ...btn, opacity: enoughData ? 1 : 0.4 }} disabled={!enoughData || !!busy} onClick={doEvolve}>Evolve</button>
            <button style={btn} disabled={!!busy} onClick={doReflect}>Reflect</button>
            <button style={btn} disabled={!!busy} onClick={doGetGenome}>Genome</button>
            <button style={btn} disabled={!!busy} onClick={doHistory}>History</button>
          </div>
        </div>
        <div style={{ fontSize: 11, color: '#888', marginBottom: 12 }}>
          {!realMetrics ? 'Reading this agent\'s measured outcomes...'
            : realMetrics.error ? <span style={{ color: '#f87171' }}>Could not read outcomes: {realMetrics.error}</span>
            : realMetrics.n == null || realMetrics.n === 0 ? 'No judged goal executions for this agent in the last 7 days, so Evolve is off: a generation is only recorded from measured results.'
            : <>Evolve will record a generation from this agent&apos;s last {realMetrics.n} judged goal executions (7 days): completion {(realMetrics.completionRate * 100).toFixed(0)}%, mean quality {Number(realMetrics.mean).toFixed(2)}.
                Tool efficiency and memory use are not measured anywhere, so the engine scores them at its neutral 0.5.{!enoughData && ' Needs at least 3 outcomes.'}</>}
        </div>

        {history && (
          <div style={{ padding: 8, background: '#0d0d14', borderRadius: 6, marginBottom: 8 }}>
            <div style={{ color: '#a78bfa', fontSize: 11, fontWeight: 600, marginBottom: 4 }}>Generations ({history.length})</div>
            {history.length === 0 && <div style={{ color: '#555', fontSize: 11 }}>No generations recorded for this agent.</div>}
            {history.map(h => (
              <div key={h.id} style={{ color: '#888', fontSize: 11, marginTop: 4 }}>
                gen {h.generation} · fitness {Number(h.fitness).toFixed(3)} · {new Date(h.created_at).toLocaleString()}
                {(h.mutations || []).length > 0 && ` · ${(h.mutations || []).map(m => `${m.key} ${m.before}→${m.after}`).join(', ')}`}
              </div>
            ))}
          </div>
        )}

        {genome && (
          <div style={{ padding: 8, background: '#0d0d14', borderRadius: 6, marginBottom: 8 }}>
            <div style={{ color: '#a78bfa', fontSize: 11, fontWeight: 600, marginBottom: 4 }}>Genome (Gen {genome.generation})</div>
            <pre style={{ color: '#888', fontSize: 11, margin: 0, whiteSpace: 'pre-wrap' }}>{JSON.stringify(genome.genome, null, 2)}</pre>
          </div>
        )}

        {reflection && (
          <div style={{ padding: 8, background: '#0d0d14', borderRadius: 6, marginBottom: 8 }}>
            <div style={{ color: '#a78bfa', fontSize: 11, fontWeight: 600, marginBottom: 4 }}>Reflection · {reflection.overallHealth}</div>
            {(reflection.weakest || []).map((w, i) => (
              <div key={i} style={{ color: '#f87171', fontSize: 11, marginTop: 4 }}>
                {w.dimension}: {w.current} ({w.trend}, {w.delta > 0 ? '+' : ''}{w.delta})
              </div>
            ))}
            {(reflection.recommendations || []).map((r, i) => (
              <div key={i} style={{ color: '#4ade80', fontSize: 11, marginTop: 4 }}>{r.action} {r.target}: {r.reason}</div>
            ))}
          </div>
        )}
      </div>

      {result && (
        <div style={card}>
          <div style={{ color: '#a78bfa', fontSize: 11, fontWeight: 600, marginBottom: 4 }}>Last Result</div>
          <pre style={{ color: '#888', fontSize: 11, margin: 0, whiteSpace: 'pre-wrap', maxHeight: 200, overflow: 'auto' }}>{JSON.stringify(result, null, 2)}</pre>
        </div>
      )}
    </div>
  );
}
