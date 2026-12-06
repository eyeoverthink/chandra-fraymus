import React, { useState, useEffect, useCallback } from 'react';

const COLORS = {
  heart: '#ef4444', dreamer: '#8b5cf6', consciousness: '#f59e0b',
  cognition: '#10b981', needle: '#06b6d4', motor: '#ec4899',
  ledger: '#3b82f6', memory: '#a78bfa', hermes: '#f97316',
};

const EMOTION_COLORS = {
  joy: '#fbbf24', sadness: '#60a5fa', anger: '#ef4444', fear: '#a78bfa',
  surprise: '#34d399', disgust: '#84cc16', trust: '#06b6d4', anticipation: '#f97316',
  neutral: '#6b7280',
};

const HERMES_CATEGORY_ICONS = {
  research: '⊕', code: '⚡', media: '▶', system: '⚙', intelligence: '♦',
};

function StatCard({ label, value, sub, color, icon, pulse }) {
  return (
    <div style={{
      background: '#111118', border: `1px solid ${color}25`, borderRadius: 10,
      padding: '14px 16px', position: 'relative', overflow: 'hidden',
      transition: 'border-color 0.3s',
      ...(pulse ? { borderColor: color + '60', boxShadow: `0 0 12px ${color}20` } : {}),
    }}>
      <div style={{
        position: 'absolute', top: 0, right: 0, width: 50, height: 50,
        background: `radial-gradient(circle at top right, ${color}15, transparent 70%)`,
      }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={{ fontSize: 16, color }}>{icon}</span>
        <span style={{ fontSize: 11, color: '#888', fontWeight: 500 }}>{label}</span>
      </div>
      <div style={{ fontSize: 18, fontWeight: 700, color }}>{value}</div>
      {sub && <div style={{ fontSize: 10, color: '#666', marginTop: 3 }}>{sub}</div>}
    </div>
  );
}

function IntensityBar({ value, color, label }) {
  const pct = Math.max(0, Math.min(100, (value || 0) * 100));
  return (
    <div style={{ marginBottom: 6 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: '#888', marginBottom: 2 }}>
        <span>{label}</span>
        <span>{pct.toFixed(0)}%</span>
      </div>
      <div style={{ height: 4, background: '#1a1a2e', borderRadius: 2 }}>
        <div style={{ height: '100%', width: `${pct}%`, background: color, borderRadius: 2, transition: 'width 0.5s ease' }} />
      </div>
    </div>
  );
}

function ProofBadge({ name, passed, score }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px',
      background: passed ? '#0f2a1a' : '#2a1515', border: `1px solid ${passed ? '#1a4a2a' : '#4a2020'}`,
      borderRadius: 8, fontSize: 12,
    }}>
      <span style={{ color: passed ? '#22c55e' : '#ef4444', fontWeight: 700 }}>{passed ? '✓' : '✗'}</span>
      <span style={{ color: '#e0e0e8', flex: 1 }}>{name}</span>
      {score != null && <span style={{ color: '#888', fontSize: 10 }}>{typeof score === 'number' ? score.toFixed(3) : score}</span>}
    </div>
  );
}

function NodeHealth({ node, status, detail }) {
  // status: true = answered, false = did not answer, null = not checked yet (shown grey, never guessed)
  const c = status === null || status === undefined ? '#6b7280' : status ? '#22c55e' : '#ef4444';
  const word = status === null || status === undefined ? 'not checked' : (detail || (status ? 'up' : 'down')).toUpperCase();
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
      background: '#0a0a14', borderRadius: 6, border: `1px solid ${c}40`,
    }}>
      <span style={{ width: 8, height: 8, borderRadius: '50%', background: c, boxShadow: status ? `0 0 6px ${c}60` : 'none' }} />
      <span style={{ fontSize: 12, color: '#e0e0e8', flex: 1 }}>{node}</span>
      <span style={{ fontSize: 10, color: c }}>{word}</span>
    </div>
  );
}

function SkillCard({ skill, status, category }) {
  const color = status === 'registered' ? '#22c55e' : '#f59e0b';
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
      background: '#0a0a14', borderRadius: 6, border: '1px solid #1a1a2e',
    }}>
      <span style={{ fontSize: 12, color: COLORS.hermes }}>{HERMES_CATEGORY_ICONS[category] || '◇'}</span>
      <span style={{ fontSize: 12, color: '#e0e0e8', flex: 1 }}>{skill.replace(/_/g, ' ')}</span>
      <span style={{ fontSize: 9, padding: '2px 6px', borderRadius: 4, background: color + '20', color, fontWeight: 600 }}>
        {status === 'registered' ? 'LIVE' : 'NO EXEC'}
      </span>
    </div>
  );
}

// dream files are named "<number>-dreamer-<kind>-<slug>.md"; show number, kind and the words of the slug
function dreamLabel(d) {
  if (typeof d !== 'string') return `#${d?.number ?? '?'} ${d?.kind || ''}`;
  const m = d.replace(/\.md$/, '').match(/^(\d+)-dreamer-([a-z]+)-(.*)$/);
  return m ? `#${m[1]} ${m[2]}: ${m[3].replace(/-/g, ' ')}` : d;
}

export default function NerveCenterPanel({ wsEvent }) {
  const [tab, setTab] = useState('live');
  const [data, setData] = useState(null);
  const [motorHealth, setMotorHealth] = useState(null);
  const [motorChecking, setMotorChecking] = useState(false);
  const checkMotor = async () => {
    setMotorChecking(true);
    try { const r = await fetch('/api/fraymus/motor/health'); const d = await r.json(); setMotorHealth(d.nodes || {}); }
    catch (e) { setMotorHealth({}); }
    finally { setMotorChecking(false); }
  };
  const [loading, setLoading] = useState(true);
  const [consciousnessResult, setConsciousnessResult] = useState(null);
  const [provingConsciousness, setProvingConsciousness] = useState(false);
  const [auditing, setAuditing] = useState(false);
  const [auditResult, setAuditResult] = useState(null);
  const [auditError, setAuditError] = useState(null);
  const [recentWsEvents, setRecentWsEvents] = useState([]);
  const [eventIdRef] = useState({ current: 0 });

  const INTEL_TYPES = new Set([
    'heart', 'dreamer', 'cognition', 'consciousness', 'intelligence',
    'needle', 'motor', 'ledger', 'autonomy', 'rsi', 'streaming', 'memory',
  ]);

  const load = useCallback(() => {
    setLoading(true);
    fetch('/api/intelligence/live')
      .then(r => r.json())
      .then(d => { setData(d); setLoading(false); })
      .catch(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!wsEvent?.type) return;
    if (INTEL_TYPES.has(wsEvent.type)) {
      load();
      setRecentWsEvents(prev => [{
        type: wsEvent.type,
        payload: wsEvent.payload || {},
        _id: ++eventIdRef.current,
        _ts: Date.now(),
      }, ...prev].slice(0, 50));
    }
  }, [wsEvent, load, eventIdRef]);

  const runLiveAudit = async () => {
    setAuditing(true); setAuditError(null);
    try {
      const res = await fetch('/api/intelligence/consciousness/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
      setAuditResult(d); load();
    } catch (e) { setAuditError(e.message); }
    finally { setAuditing(false); }
  };

  const runConsciousnessProof = async () => {
    setProvingConsciousness(true);
    try {
      const res = await fetch('/api/fraymus/consciousness/prove', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeCount: 4 }),
      });
      const result = await res.json();
      setConsciousnessResult(result);
    } catch (e) {
      setConsciousnessResult({ error: e.message });
    } finally {
      setProvingConsciousness(false);
    }
  };

  const TABS = [
    { id: 'live', label: 'Live State', icon: '◈' },
    { id: 'hermes', label: 'Hermes Fleet', icon: '⚡' },
    { id: 'feed', label: 'Intel Feed', icon: '↔' },
  ];

  const timeAgo = (ts) => {
    if (!ts) return '';
    const diff = Date.now() - (typeof ts === 'number' ? ts : new Date(ts).getTime());
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    return `${Math.floor(mins / 60)}h ago`;
  };

  return (
    <div style={{ padding: 20, color: '#e0e0e8' }}>
      <div style={{ display: 'flex', gap: 8, marginBottom: 20, borderBottom: '1px solid #222', paddingBottom: 12 }}>
        {TABS.map(t => (
          <button key={t.id} onClick={() => setTab(t.id)} style={{
            background: tab === t.id ? '#7c3aed22' : 'transparent',
            border: `1px solid ${tab === t.id ? '#7c3aed' : '#333'}`,
            borderRadius: 6, padding: '6px 14px', cursor: 'pointer',
            color: tab === t.id ? '#a78bfa' : '#888', fontSize: 13, fontWeight: 500,
          }}>
            {t.icon} {t.label}
          </button>
        ))}
        <button onClick={load} style={{
          marginLeft: 'auto', background: 'none', border: '1px solid #333',
          borderRadius: 6, padding: '4px 10px', color: '#666', cursor: 'pointer', fontSize: 12,
        }}>
          ↻ Refresh
        </button>
      </div>

      {tab === 'live' && (
        <div>
          {loading && !data && <div style={{ color: '#555', textAlign: 'center', padding: 40 }}>Loading intelligence state...</div>}
          {data && (
            <>
              {/* Top stat row */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: 10, marginBottom: 20 }}>
                <StatCard label="Heart Mood" value={data.heart?.mood || 'neutral'} sub={`avg intensity ${((data.heart?.intensityAvg || 0) * 100).toFixed(0)}% · ${data.heart?.readings ?? 0} readings`} color={EMOTION_COLORS[data.heart?.primary] || COLORS.heart} icon="♥" />
                <StatCard label="Dreams" value={data.dreamer?.dreamCount || 0} sub={data.dreamer?.state?.state || 'unknown'} color={COLORS.dreamer} icon="◇" />
                <StatCard label="Cognition" value={`${data.cognition?.contextLength ?? 0} turns`} sub={`${data.cognition?.modules?.length || 0} modules`} color={COLORS.cognition} icon="◆" />
                <StatCard label="Needle Queue" value={`${data.needle?.queue?.pending || 0} pending`} sub={`${data.needle?.queue?.running || 0} running · ${data.needle?.queue?.completed || 0} done`} color={COLORS.needle} icon="⊕" />
                <StatCard label="Motor" value={`${data.motor?.dispatchCount || 0} dispatches`} sub="4 nodes" color={COLORS.motor} icon="⚙" />
                <StatCard label="Ledger" value={`${data.ledger?.integrity?.checked || 0} events`} sub={data.ledger?.integrity?.valid ? 'chain valid' : 'integrity unknown'} color={COLORS.ledger} icon="⬡" />
                <StatCard label="Memory Bridge" value={data.memoryBridge?.available ? `${data.memoryBridge?.totalMemories ?? 0}` : 'offline'} sub={data.memoryBridge?.available ? 'memories stored' : ''} color={COLORS.memory} icon="⧉" />
                <StatCard label="Hermes Skills" value={`${data.hermes?.registered?.length || 0}/${data.hermes?.totalSkills ?? 30}`} sub={`${Array.isArray(data.hermes?.history) ? data.hermes.history.length : 0} recent executions · ${data.hermes?.registered?.length || 0} registered executors for ${data.hermes?.totalSkills ?? 30} manifest skills`} color={COLORS.hermes} icon="⚡" />
              </div>

              {/* Heart Emotional State */}
              <div style={{ background: '#111118', borderRadius: 10, padding: 16, border: `1px solid ${COLORS.heart}20`, marginBottom: 16 }}>
                <h4 style={{ fontSize: 13, fontWeight: 600, color: COLORS.heart, marginBottom: 12 }}>♥ Heart — Emotional State</h4>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                  <div>
                    <div style={{ fontSize: 24, fontWeight: 700, color: EMOTION_COLORS[data.heart?.primary] || '#888', marginBottom: 4 }}>
                      {data.heart?.primary || 'neutral'}
                    </div>
                    <div style={{ fontSize: 12, color: '#888' }}>
                      Trend: {data.heart?.trajectory?.trend || 'unknown'} · stability {Math.round((data.heart?.stability ?? 0) * 100)}%
                    </div>
                    <div style={{ fontSize: 12, color: '#888', marginTop: 2 }}>
                      Recent readings: {data.heart?.readings ?? 0}
                    </div>
                  </div>
                  <div>
                    {data.heart?.distribution && Object.entries(data.heart.distribution).map(([dim, val]) => (
                      <IntensityBar key={dim} label={dim} value={val} color={COLORS.heart} />
                    ))}
                    {!data.heart?.distribution && <div style={{ color: '#555', fontSize: 12 }}>No emotion data</div>}
                  </div>
                </div>
              </div>

              {/* Consciousness Proofs */}
              <div style={{ background: '#111118', borderRadius: 10, padding: 16, border: `1px solid ${COLORS.consciousness}20`, marginBottom: 16 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                  <h4 style={{ fontSize: 13, fontWeight: 600, color: COLORS.consciousness, margin: 0 }}>◈ Consciousness — live gate</h4>
                  <button onClick={runConsciousnessProof} disabled={provingConsciousness} style={{
                    background: provingConsciousness ? '#333' : `${COLORS.consciousness}20`,
                    border: `1px solid ${COLORS.consciousness}40`, borderRadius: 6,
                    padding: '4px 12px', color: COLORS.consciousness, cursor: provingConsciousness ? 'wait' : 'pointer', fontSize: 12,
                  }}>
                    {provingConsciousness ? 'Proving...' : 'Test network proofs (synthetic)'}
                  </button>
                  <button onClick={runLiveAudit} disabled={auditing} style={{
                    background: `${COLORS.consciousness}20`, marginLeft: 8,
                    border: `1px solid ${COLORS.consciousness}40`, borderRadius: 6,
                    padding: '4px 12px', color: COLORS.consciousness, cursor: auditing ? 'wait' : 'pointer', fontSize: 12,
                  }}>
                    {auditing ? 'Auditing (about 30 s)...' : 'Run live CTRNN audit'}
                  </button>
                </div>
                {(() => { const g = data.consciousnessGate?.state; return g?.available ? (
                  <div style={{ marginBottom: 10 }}>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                      <span style={{ fontSize: 12, fontWeight: 700, padding: '3px 10px', borderRadius: 4, background: '#0f2a1a', color: '#22c55e' }}>{g.tier?.label}</span>
                      <span style={{ fontSize: 11, color: '#bbb' }}>{g.proofsPassed}/{g.proofsTotal} proofs · Φ {g.phi?.toFixed(3)} · EI {g.ei?.toFixed(2)}</span>
                      {g.stale && <span style={{ fontSize: 11, color: '#f59e0b' }}>stale</span>}
                    </div>
                    <div style={{ fontSize: 11, color: '#888' }}>Measured on the real 256-neuron network · last audit {g.auditAge != null ? `${Math.round(g.auditAge / 1000)} s ago` : 'time unknown'} · liveness {g.liveness?.reason || 'unknown'}</div>
                  </div>
                ) : <div style={{ color: '#666', fontSize: 12, marginBottom: 10 }}>No live audit available yet.</div>; })()}
                {auditError && <div style={{ color: '#ef4444', fontSize: 12, marginBottom: 6 }}>Live audit failed: {auditError}</div>}
                {auditResult && <div style={{ fontSize: 11, color: '#aaa', marginBottom: 8 }}>Latest live audit: {auditResult.verdict || ''} {auditResult.proofsPassed ?? auditResult.proofs_passed ?? '?'}/{auditResult.proofsTotal ?? auditResult.proofs_total ?? '?'} proofs</div>}
                <div style={{ fontSize: 11, color: '#666', marginBottom: 8 }}>Button on the left runs a 4-node synthetic test network, not the live system.</div>
                {consciousnessResult && !consciousnessResult.error && (
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                      <span style={{
                        fontSize: 12, fontWeight: 700, padding: '3px 10px', borderRadius: 4,
                        background: consciousnessResult.allPassed ? '#0f2a1a' : '#2a1515',
                        color: consciousnessResult.allPassed ? '#22c55e' : '#ef4444',
                      }}>
                        {consciousnessResult.allPassed ? 'TEST NETWORK: ALL PASSED' : 'TEST NETWORK: PARTIAL'}
                      </span>
                      <span style={{ fontSize: 11, color: '#888' }}>
                        {consciousnessResult.proofs?.filter(p => p.passed).length}/{consciousnessResult.proofs?.length} proofs · synthetic {consciousnessResult.nodeCount || 4}-node network
                      </span>
                    </div>
                    <div style={{ display: 'grid', gap: 6 }}>
                      {(consciousnessResult.proofs || []).map((p, i) => (
                        <ProofBadge key={i} name={p.proof || p.name || `Proof ${i + 1}`} passed={p.passed} score={p.phi ?? p.ei ?? p.delta ?? p.divergence} />
                      ))}
                    </div>
                  </div>
                )}
                {consciousnessResult?.error && <div style={{ color: '#ef4444', fontSize: 12 }}>Error: {consciousnessResult.error}</div>}
                {!consciousnessResult && <div style={{ color: '#555', fontSize: 12 }}>The synthetic button runs the four proofs (Effective Information, Phi, Mirror, Counterfactual) on a small test network to check the maths.</div>}
              </div>

              {/* Dreamer + Cognition row */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 16 }}>
                <div style={{ background: '#111118', borderRadius: 10, padding: 16, border: `1px solid ${COLORS.dreamer}20` }}>
                  <h4 style={{ fontSize: 13, fontWeight: 600, color: COLORS.dreamer, marginBottom: 10 }}>◇ Dreamer</h4>
                  <div style={{ fontSize: 20, fontWeight: 700, color: COLORS.dreamer }}>{data.dreamer?.dreamCount || 0} dreams</div>
                  <div style={{ fontSize: 11, color: '#888', marginBottom: 8 }}>{data.dreamer?.state?.state || 'unknown'}{data.dreamer?.state?.signals?.length ? ` · ${data.dreamer.state.signals.join(', ')}` : ''}</div>
                  {(data.dreamer?.dreams || []).length > 0 && (
                    <div style={{ borderTop: '1px solid #222', paddingTop: 8 }}>
                      <div style={{ fontSize: 10, color: '#666', marginBottom: 4 }}>Recent dreams:</div>
                      {data.dreamer.dreams.map((d, i) => (
                        <div key={i} style={{ fontSize: 11, color: '#aaa', padding: '3px 0', borderBottom: '1px solid #1a1a2e' }}>
                          {dreamLabel(d)}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div style={{ background: '#111118', borderRadius: 10, padding: 16, border: `1px solid ${COLORS.cognition}20` }}>
                  <h4 style={{ fontSize: 13, fontWeight: 600, color: COLORS.cognition, marginBottom: 10 }}>◆ Cognition Pipeline</h4>
                  <div style={{ fontSize: 11, color: '#888', marginBottom: 8 }}>
                    Pipeline: <span style={{ color: COLORS.cognition }}>feel → quick-route → think</span>
                  </div>
                  <div style={{ fontSize: 11, color: '#888', marginBottom: 8 }}>
                    Context: {data.cognition?.contextLength ?? 0} turns · up to {data.cognition?.maxDoorSteps ?? '?'} steps per thought. The server reports no current phase, so none is shown.
                  </div>
                  <div style={{ fontSize: 11, color: '#888' }}>
                    Modules: {(data.cognition?.modules || []).join(', ') || 'none loaded'}
                  </div>
                </div>
              </div>

              {/* Needle + Motor row */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 16 }}>
                <div style={{ background: '#111118', borderRadius: 10, padding: 16, border: `1px solid ${COLORS.needle}20` }}>
                  <h4 style={{ fontSize: 13, fontWeight: 600, color: COLORS.needle, marginBottom: 10 }}>⊕ Needle GPU Queue</h4>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <div style={{ textAlign: 'center', padding: 8, background: '#0a0a14', borderRadius: 6 }}>
                      <div style={{ fontSize: 18, fontWeight: 700, color: '#f59e0b' }}>{data.needle?.queue?.pending || 0}</div>
                      <div style={{ fontSize: 10, color: '#888' }}>Pending</div>
                    </div>
                    <div style={{ textAlign: 'center', padding: 8, background: '#0a0a14', borderRadius: 6 }}>
                      <div style={{ fontSize: 18, fontWeight: 700, color: '#22c55e' }}>{data.needle?.queue?.running || 0}</div>
                      <div style={{ fontSize: 10, color: '#888' }}>Running</div>
                    </div>
                    <div style={{ textAlign: 'center', padding: 8, background: '#0a0a14', borderRadius: 6 }}>
                      <div style={{ fontSize: 18, fontWeight: 700, color: COLORS.needle }}>{data.needle?.queue?.completed || 0}</div>
                      <div style={{ fontSize: 10, color: '#888' }}>Complete</div>
                    </div>
                    <div style={{ textAlign: 'center', padding: 8, background: '#0a0a14', borderRadius: 6 }}>
                      <div style={{ fontSize: 18, fontWeight: 700, color: '#ef4444' }}>{data.needle?.queue?.failed || 0}</div>
                      <div style={{ fontSize: 10, color: '#888' }}>Failed</div>
                    </div>
                  </div>
                  <div style={{ fontSize: 11, color: '#888', marginTop: 8 }}>
                    Worker: <span style={{ color: data.needle?.worker?.running ? '#22c55e' : '#ef4444' }}>
                      {data.needle?.worker?.running ? 'active' : 'stopped'}
                    </span>
                    {data.needle?.worker?.jobsProcessed != null && ` · ${data.needle.worker.jobsProcessed} processed`}
                  </div>
                </div>

                <div style={{ background: '#111118', borderRadius: 10, padding: 16, border: `1px solid ${COLORS.motor}20` }}>
                  <h4 style={{ fontSize: 13, fontWeight: 600, color: COLORS.motor, marginBottom: 10 }}>⚙ Motor Dispatch</h4>
                  <div style={{ display: 'grid', gap: 6 }}>
                    {/* node names come from the live feed (motor.status.nodes); their state is only shown once checked —
                        the panel used to read motor.nodes (always empty) and mark a hard-coded list DOWN */}
                    {(data.motor?.status?.nodes || []).map(n => (
                      <NodeHealth key={n} node={n} status={motorHealth ? ['online', 'available'].includes(motorHealth[n]?.status) : null} detail={motorHealth?.[n]?.status} />
                    ))}
                  </div>
                  <button onClick={checkMotor} disabled={motorChecking} style={{ marginTop: 8, background: 'transparent', border: '1px solid #333', borderRadius: 6, color: '#bbb', fontSize: 12, padding: '4px 10px', cursor: 'pointer' }}>
                    {motorChecking ? 'Checking…' : motorHealth ? 'Check nodes again' : 'Check nodes'}
                  </button>
                  <div style={{ fontSize: 11, color: '#888', marginTop: 8 }}>
                    Total dispatches: {data.motor?.dispatchCount || 0}
                  </div>
                </div>
              </div>

              {/* Ledger + Memory Bridge row */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div style={{ background: '#111118', borderRadius: 10, padding: 16, border: `1px solid ${COLORS.ledger}20` }}>
                  <h4 style={{ fontSize: 13, fontWeight: 600, color: COLORS.ledger, marginBottom: 10 }}>⬡ Cognitive Ledger</h4>
                  <div style={{ fontSize: 18, fontWeight: 700, color: COLORS.ledger, marginBottom: 4 }}>
                    {data.ledger?.integrity?.checked || 0} <span style={{ fontSize: 12, fontWeight: 400 }}>events</span>
                  </div>
                  <div style={{ fontSize: 11, color: data.ledger?.integrity?.valid ? '#22c55e' : '#f59e0b', marginBottom: 8 }}>
                    Chain integrity: {data.ledger?.integrity?.valid ? 'VALID' : 'unknown'}
                  </div>
                  {data.ledger?.counts && Object.keys(data.ledger.counts).length > 0 && (
                    <div>
                      <div style={{ fontSize: 10, color: '#666', marginBottom: 4 }}>Events by kind:</div>
                      {Object.entries(data.ledger.counts).slice(0, 6).map(([kind, count]) => (
                        <div key={kind} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: '#aaa', padding: '2px 0' }}>
                          <span>{kind}</span><span style={{ color: COLORS.ledger }}>{count}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div style={{ background: '#111118', borderRadius: 10, padding: 16, border: `1px solid ${COLORS.memory}20` }}>
                  <h4 style={{ fontSize: 13, fontWeight: 600, color: COLORS.memory, marginBottom: 10 }}>⧉ Memory Bridge</h4>
                  {data.memoryBridge?.available ? (
                    <>
                      <div style={{ fontSize: 18, fontWeight: 700, color: COLORS.memory, marginBottom: 4 }}>
                        {data.memoryBridge.totalMemories ?? 0} <span style={{ fontSize: 12, fontWeight: 400 }}>memories</span>
                      </div>
                      <div style={{ fontSize: 11, color: '#888', marginBottom: 8 }}>
                        Consolidations: {data.memoryBridge.consolidations ?? 0}
                      </div>
                      {data.memoryBridge.byNamespace && Object.keys(data.memoryBridge.byNamespace).length > 0 && (
                        <div>
                          <div style={{ fontSize: 10, color: '#666', marginBottom: 4 }}>By namespace:</div>
                          {Object.entries(data.memoryBridge.byNamespace).map(([prov, count]) => (
                            <div key={prov} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: '#aaa', padding: '2px 0' }}>
                              <span>{prov}</span><span style={{ color: COLORS.memory }}>{count}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  ) : (
                    <div style={{ color: '#555', fontSize: 12 }}>Memory Bridge offline</div>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {tab === 'hermes' && (
        <div>
          {data?.hermes ? (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
                <div style={{ fontSize: 20, fontWeight: 700, color: COLORS.hermes }}>
                  {data.hermes.registered?.length || 0}<span style={{ fontSize: 12, fontWeight: 400, color: '#888' }}>/{data.hermes.totalSkills ?? 30} manifest skills (registered executors; may exceed the manifest)</span>
                </div>
                <div style={{ fontSize: 12, color: '#888' }}>
                  {Array.isArray(data.hermes.history) ? data.hermes.history.length : 0} recent executions
                </div>
              </div>
              {data.hermes.skills && Object.entries(data.hermes.skills).map(([category, skills]) => (
                <div key={category} style={{ marginBottom: 16 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                    <span style={{ fontSize: 14, color: COLORS.hermes }}>{HERMES_CATEGORY_ICONS[category]}</span>
                    <span style={{ fontSize: 13, fontWeight: 600, color: '#e0e0e8', textTransform: 'capitalize' }}>{category}</span>
                    <span style={{ fontSize: 10, color: '#666' }}>{skills.length} skills</span>
                  </div>
                  <div style={{ display: 'grid', gap: 4 }}>
                    {skills.map(skill => (
                      <SkillCard
                        key={skill}
                        skill={skill}
                        category={category}
                        status={data.hermes.registered?.includes(skill) ? 'registered' : 'missing'}
                      />
                    ))}
                  </div>
                </div>
              ))}
              {data.hermes.history && Array.isArray(data.hermes.history) && data.hermes.history.length > 0 && (
                <div style={{ marginTop: 20 }}>
                  <h4 style={{ fontSize: 13, fontWeight: 600, color: '#e0e0e8', marginBottom: 10 }}>Recent Executions</h4>
                  {data.hermes.history.slice(0, 10).map((h, i) => (
                    <div key={i} style={{
                      display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
                      background: '#0a0a14', borderRadius: 6, marginBottom: 4,
                      border: `1px solid ${h.status === 'completed' ? '#1a4a2a' : h.status === 'failed' ? '#4a2020' : '#1a1a2e'}`,
                    }}>
                      <span style={{ fontSize: 12, color: COLORS.hermes }}>{HERMES_CATEGORY_ICONS[h.category]}</span>
                      <span style={{ fontSize: 12, color: '#e0e0e8', flex: 1 }}>{h.skill}</span>
                      <span style={{ fontSize: 10, color: h.status === 'completed' ? '#22c55e' : '#ef4444' }}>{h.status}</span>
                      <span style={{ fontSize: 10, color: '#555' }}>{h.duration ? `${h.duration}ms` : ''}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div style={{ color: '#555', textAlign: 'center', padding: 40 }}>Loading Hermes fleet data...</div>
          )}
        </div>
      )}

      {tab === 'feed' && (
        <div>
          <div style={{ fontSize: 12, color: '#888', marginBottom: 12 }}>
            Real-time intelligence events via WebSocket — {recentWsEvents.length} captured
          </div>
          {recentWsEvents.length === 0 && (
            <div style={{ color: '#555', textAlign: 'center', padding: 40 }}>
              No intelligence events yet. Events appear when Heart, Dreamer, Cognition, Needle, Motor, or other intelligence subsystems fire.
            </div>
          )}
          {recentWsEvents.map(ev => {
            const color = COLORS[ev.type] || '#888';
            return (
              <div key={ev._id} style={{
                display: 'flex', alignItems: 'flex-start', gap: 10, padding: '8px 0',
                borderBottom: '1px solid #1a1a2e',
                animation: 'slideIn 0.3s ease-out',
              }}>
                <span style={{
                  width: 8, height: 8, borderRadius: '50%', background: color,
                  marginTop: 5, flexShrink: 0, boxShadow: `0 0 6px ${color}40`,
                }} />
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontSize: 12, fontWeight: 600, color }}>{ev.type}</span>
                    <span style={{ fontSize: 10, color: '#555' }}>{timeAgo(ev._ts)}</span>
                  </div>
                  <div style={{ fontSize: 11, color: '#aaa', marginTop: 2 }}>
                    {JSON.stringify(ev.payload).slice(0, 200)}
                  </div>
                </div>
              </div>
            );
          })}
          <style>{`@keyframes slideIn { from { opacity: 0; transform: translateY(-8px); } to { opacity: 1; transform: translateY(0); } }`}</style>
        </div>
      )}
    </div>
  );
}
