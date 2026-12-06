import React, { useState, useEffect, useCallback } from 'react';

export default function ForgePanel({ wsEvent }) {
  const [tab, setTab] = useState('forge');
  const [goal, setGoal] = useState('');
  const [context, setContext] = useState('');
  const [forging, setForging] = useState(false);
  const [forgeResult, setForgeResult] = useState(null);
  const [forgedAgents, setForgedAgents] = useState([]);
  const [synthGoal, setSynthGoal] = useState('');
  const [synthConstraints, setSynthConstraints] = useState('');
  const [synthesizing, setSynthesizing] = useState(false);
  const [synthResult, setSynthResult] = useState(null);
  const [synthesized, setSynthesized] = useState([]);
  const [cap, setCap] = useState(null);   // the forge cap, known once the server has reported it in a refusal
  const [openGoal, setOpenGoal] = useState({});
  const [loadErr, setLoadErr] = useState(null);

  const loadHistory = useCallback(() => {
    fetch('/api/fleet/forge/history').then(r => r.json()).then(d => { setForgedAgents(d.forged || []); setLoadErr(null); }).catch(e => setLoadErr(`Forged agents: ${e.message}`));
    fetch('/api/workflows/synthesized').then(r => r.json()).then(d => setSynthesized(d.synthesized || [])).catch(e => setLoadErr(`Synthesized workflows: ${e.message}`));
  }, []);

  useEffect(() => { loadHistory(); }, [loadHistory]);
  useEffect(() => {
    if (wsEvent?.type && ['agents', 'workflow', 'forge'].includes(wsEvent.type)) loadHistory();
  }, [wsEvent, loadHistory]);

  const handleForge = async () => {
    if (!goal.trim() || forging) return;
    setForging(true);
    setForgeResult(null);
    try {
      const res = await fetch('/api/fleet/forge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal: goal.trim(), context: context.trim() || undefined, force: true }), // a person's forge is never capped
      });
      const data = await res.json();
      if (data.cap) setCap(data.cap);
      setForgeResult(res.ok || data.forged ? data : { ...data, error: data.error || (data.reason ? undefined : `HTTP ${res.status}`) });
      if (data.forged) { setGoal(''); setContext(''); }
      loadHistory();
    } catch (e) {
      setForgeResult({ error: e.message });
    } finally {
      setForging(false);
    }
  };

  const handleSynthesize = async () => {
    if (!synthGoal.trim() || synthesizing) return;
    setSynthesizing(true);
    setSynthResult(null);
    try {
      const res = await fetch('/api/workflows/synthesize', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal: synthGoal.trim(), constraints: synthConstraints.trim() || undefined }),
      });
      const data = await res.json();
      setSynthResult(data);
      setSynthGoal('');
      setSynthConstraints('');
      loadHistory();
    } catch (e) {
      setSynthResult({ error: e.message });
    } finally {
      setSynthesizing(false);
    }
  };

  const removeForged = async (agentId) => {
    try {
      const r = await fetch(`/api/fleet/forge/${agentId}`, { method: 'DELETE' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`);
      loadHistory();
    } catch (e) { setLoadErr(`Remove ${agentId}: ${e.message}`); }
  };

  const TABS = [
    { id: 'forge', label: 'Agent Forge', icon: '⚡' },
    { id: 'synth', label: 'Workflow Synthesis', icon: '⬡' },
  ];

  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 20, fontWeight: 700, color: '#f59e0b', marginBottom: 4 }}>
        Forge + Synthesis
      </h2>
      <p style={{ fontSize: 12, color: '#666', marginBottom: 20 }}>
        Create new agents from goals or synthesize workflows from descriptions
      </p>

      <div style={{ display: 'flex', gap: 4, marginBottom: 24 }}>
        {TABS.map(t => (
          <button key={t.id} onClick={() => setTab(t.id)} style={{
            padding: '8px 16px', border: 'none', borderRadius: 8, cursor: 'pointer',
            fontSize: 13, fontWeight: tab === t.id ? 600 : 400,
            background: tab === t.id ? '#f59e0b22' : '#111118',
            color: tab === t.id ? '#f59e0b' : '#888',
            transition: 'all 0.15s',
          }}>
            {t.icon} {t.label}
          </button>
        ))}
      </div>

      {tab === 'forge' && (
        <div>
          <div style={{ background: '#111118', borderRadius: 12, padding: 20, border: '1px solid #222', marginBottom: 20 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: '#f59e0b', marginBottom: 12 }}>
              Forge a New Agent
            </div>
            <div style={{ marginBottom: 12 }}>
              <label style={{ fontSize: 11, color: '#888', display: 'block', marginBottom: 4 }}>Goal</label>
              <input value={goal} onChange={e => setGoal(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && !e.shiftKey && handleForge()}
                placeholder="e.g. An agent that summarizes long articles into bullet points"
                style={{
                  width: '100%', background: '#1a1a2e', border: '1px solid #333', borderRadius: 8,
                  padding: '10px 14px', color: '#e0e0e8', fontSize: 13, boxSizing: 'border-box',
                }} />
            </div>
            <div style={{ marginBottom: 14 }}>
              <label style={{ fontSize: 11, color: '#888', display: 'block', marginBottom: 4 }}>Context (optional)</label>
              <textarea value={context} onChange={e => setContext(e.target.value)}
                placeholder="Any constraints, preferred tools, or additional context..."
                rows={3} style={{
                  width: '100%', background: '#1a1a2e', border: '1px solid #333', borderRadius: 8,
                  padding: '10px 14px', color: '#e0e0e8', fontSize: 13, resize: 'vertical',
                  boxSizing: 'border-box', fontFamily: 'inherit',
                }} />
            </div>
            <button onClick={handleForge} disabled={forging || !goal.trim()} style={{
              background: forging ? '#333' : '#f59e0b', border: 'none', borderRadius: 8,
              padding: '10px 24px', color: forging ? '#888' : '#000', fontSize: 13,
              fontWeight: 600, cursor: forging ? 'wait' : 'pointer',
            }}>
              {forging ? 'Forging...' : '⚡ Forge Agent'}
            </button>
          </div>

          {forgeResult && forgeResult.forged === false && (
            <div data-forge-refused style={{ background: '#f59e0b15', borderRadius: 12, padding: 16, marginBottom: 20, border: '1px solid #f59e0b40' }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: '#f59e0b', marginBottom: 6 }}>Nothing was forged</div>
              <div style={{ fontSize: 13, color: '#e0e0e8', lineHeight: 1.5 }}>
                {forgeResult.reason === 'forge_cap_reached' && `The forge is full: ${forgeResult.total} forged agents exist and the cap is ${forgeResult.cap}. Remove one below to make room.`}
                {forgeResult.reason === 'duplicate_goal' && <>An agent was already forged for this same goal in the last 7 days{forgeResult.existingAgentId ? <>: <b>{forgeResult.existingAgentId}</b></> : ''}{forgeResult.forgedAt ? ` (${new Date(forgeResult.forgedAt).toLocaleString()})` : ''}. Use that agent, or change the goal.</>}
                {forgeResult.reason !== 'forge_cap_reached' && forgeResult.reason !== 'duplicate_goal' && `The server refused: ${forgeResult.reason || 'no reason given'}.`}
              </div>
            </div>
          )}
          {forgeResult && forgeResult.forged !== false && (
            <div style={{
              background: forgeResult.error ? '#ef444415' : '#22c55e15',
              borderRadius: 12, padding: 16, marginBottom: 20,
              border: `1px solid ${forgeResult.error ? '#ef444430' : '#22c55e30'}`,
            }}>
              {forgeResult.error ? (
                <div style={{ color: '#ef4444', fontSize: 13 }}>Error: {forgeResult.error}</div>
              ) : (
                <div>
                  <div style={{ fontSize: 14, fontWeight: 600, color: '#22c55e', marginBottom: 8 }}>
                    Agent Forged: {forgeResult.agent?.name || forgeResult.name || forgeResult.agent?.id || forgeResult.agentId}
                  </div>
                  {(forgeResult.agent?.role || forgeResult.role) && (
                    <div style={{ fontSize: 12, color: '#888', marginBottom: 4 }}>Role: {forgeResult.agent?.role || forgeResult.role}</div>
                  )}
                  {forgeResult.tools && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 8 }}>
                      {(Array.isArray(forgeResult.tools) ? forgeResult.tools : []).map(t => (
                        <span key={t} style={{ fontSize: 10, padding: '3px 8px', borderRadius: 4, background: '#10b98115', color: '#10b981' }}>
                          {t}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div>
            <h3 style={{ fontSize: 15, fontWeight: 600, color: '#888', marginBottom: 12 }}>
              Forged Agents ({forgedAgents.length}{cap ? ` of ${cap} allowed` : ''})
            </h3>
            <div style={{ fontSize: 11, color: '#666', marginBottom: 10 }}>The forge refuses a goal already forged in the last 7 days, and stops at a fixed cap on forged agents (the number appears here once the server reports it).</div>
            {loadErr && <div style={{ color: '#ef4444', fontSize: 12, marginBottom: 8 }}>{loadErr}</div>}
            {forgedAgents.length === 0 && (
              <div style={{ color: '#555', fontSize: 13 }}>No forged agents yet. Create one above.</div>
            )}
            {forgedAgents.map(a => (
              <div key={a.id || a.agentId} style={{
                background: '#111118', borderRadius: 8, padding: '12px 16px', marginBottom: 8,
                border: '1px solid #222', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
              }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: '#e0e0e8' }}>{a.name || a.agent_id || a.id || a.agentId}</div>
                  <div style={{ fontSize: 11, color: '#888', marginTop: 2, whiteSpace: 'pre-wrap', maxWidth: 560 }}>
                    {(() => { const t = a.role || a.goal || 'Forged agent'; const k = a.id || a.agentId; return t.length > 140 && !openGoal[k] ? <>{t.slice(0, 140)}… <a href="#" onClick={e => { e.preventDefault(); setOpenGoal(o => ({ ...o, [k]: true })); }} style={{ color: '#f59e0b' }}>more</a></> : t; })()}
                  </div>
                  {(a.created_at || a.forgedAt) && (
                    <div style={{ fontSize: 10, color: '#555', marginTop: 4 }}>{new Date(a.created_at || a.forgedAt).toLocaleString()}{a.forged_by ? ` · by ${a.forged_by}` : ''}</div>
                  )}
                </div>
                <button onClick={() => removeForged(a.agent_id || a.agentId || a.id)} style={{
                  background: '#ef444420', border: '1px solid #ef444440', borderRadius: 6,
                  padding: '4px 12px', color: '#ef4444', cursor: 'pointer', fontSize: 11,
                }}>Remove</button>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'synth' && (
        <div>
          <div style={{ background: '#111118', borderRadius: 12, padding: 20, border: '1px solid #222', marginBottom: 20 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: '#a78bfa', marginBottom: 12 }}>
              Synthesize a Workflow
            </div>
            <div style={{ marginBottom: 12 }}>
              <label style={{ fontSize: 11, color: '#888', display: 'block', marginBottom: 4 }}>Goal</label>
              <input value={synthGoal} onChange={e => setSynthGoal(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && !e.shiftKey && handleSynthesize()}
                placeholder="e.g. Generate a product image, remove background, upscale to 4x"
                style={{
                  width: '100%', background: '#1a1a2e', border: '1px solid #333', borderRadius: 8,
                  padding: '10px 14px', color: '#e0e0e8', fontSize: 13, boxSizing: 'border-box',
                }} />
            </div>
            <div style={{ marginBottom: 14 }}>
              <label style={{ fontSize: 11, color: '#888', display: 'block', marginBottom: 4 }}>Constraints (optional)</label>
              <textarea value={synthConstraints} onChange={e => setSynthConstraints(e.target.value)}
                placeholder="e.g. Must use FLUX.1 for image gen, output as PNG..."
                rows={3} style={{
                  width: '100%', background: '#1a1a2e', border: '1px solid #333', borderRadius: 8,
                  padding: '10px 14px', color: '#e0e0e8', fontSize: 13, resize: 'vertical',
                  boxSizing: 'border-box', fontFamily: 'inherit',
                }} />
            </div>
            <button onClick={handleSynthesize} disabled={synthesizing || !synthGoal.trim()} style={{
              background: synthesizing ? '#333' : '#a78bfa', border: 'none', borderRadius: 8,
              padding: '10px 24px', color: synthesizing ? '#888' : '#000', fontSize: 13,
              fontWeight: 600, cursor: synthesizing ? 'wait' : 'pointer',
            }}>
              {synthesizing ? 'Synthesizing...' : '⬡ Synthesize Workflow'}
            </button>
          </div>

          {synthResult && (
            <div style={{
              background: synthResult.error ? '#ef444415' : '#a78bfa15',
              borderRadius: 12, padding: 16, marginBottom: 20,
              border: `1px solid ${synthResult.error ? '#ef444430' : '#a78bfa30'}`,
            }}>
              {synthResult.error ? (
                <div style={{ color: '#ef4444', fontSize: 13 }}>Error: {synthResult.error}</div>
              ) : (
                <div>
                  <div style={{ fontSize: 14, fontWeight: 600, color: '#a78bfa', marginBottom: 8 }}>
                    Workflow Created: {synthResult.name || synthResult.workflowId || 'New Workflow'}
                  </div>
                  {synthResult.nodes && (
                    <div style={{ fontSize: 12, color: '#888', marginBottom: 4 }}>
                      {synthResult.nodes.length} nodes · {synthResult.edges?.length || 0} edges
                    </div>
                  )}
                  {synthResult.nodes && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 8 }}>
                      {synthResult.nodes.map((n, i) => (
                        <span key={i} style={{
                          fontSize: 10, padding: '3px 8px', borderRadius: 4,
                          background: '#6366f115', color: '#6366f1',
                        }}>
                          {n.type || n.id}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div>
            <h3 style={{ fontSize: 15, fontWeight: 600, color: '#888', marginBottom: 12 }}>
              Synthesized Workflows ({synthesized.length})
            </h3>
            {synthesized.length === 0 && (
              <div style={{ color: '#555', fontSize: 13 }}>No synthesized workflows yet. Create one above.</div>
            )}
            {synthesized.map((w, i) => (
              <div key={w.id || i} style={{
                background: '#111118', borderRadius: 8, padding: '12px 16px', marginBottom: 8,
                border: '1px solid #222',
              }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: '#e0e0e8' }}>
                  {w.name || w.id || `Workflow ${i + 1}`}
                </div>
                <div style={{ fontSize: 11, color: '#888', marginTop: 2 }}>
                  {w.goal || 'Synthesized workflow'}
                </div>
                {w.node_count != null && !w.nodes && <div style={{ fontSize: 10, color: '#555', marginTop: 4 }}>{w.node_count} nodes{w.created_at ? ` · ${new Date(w.created_at).toLocaleString()}` : ''}</div>}
                {w.trial_status && (() => { const TS = { passed: ['#22c55e', 'trial passed'], queued: ['#60a5fa', 'queued for a trial run'], needs_operator: ['#f59e0b', 'needs you: has steps that change things outside Chandra'], duplicate: ['#888', 'duplicate of another workflow'], failed: ['#ef4444', 'trial failed'] }; const [c, t] = TS[w.trial_status] || ['#aaa', w.trial_status]; return (
                  <div data-trial={w.trial_status} style={{ fontSize: 11.5, marginTop: 6, color: c }}>
                    <span style={{ border: `1px solid ${c}`, borderRadius: 10, padding: '1px 8px', marginRight: 8 }}>{w.trial_status.replace('_', ' ')}</span>{t}{w.trial_reason ? <span style={{ color: '#999' }}> — {w.trial_reason}</span> : ''}
                  </div>); })()}
                {w.nodes && (
                  <div style={{ fontSize: 10, color: '#555', marginTop: 4 }}>
                    {w.nodes.length} nodes · {w.edges?.length || 0} edges
                    {w.synthesizedAt && ` · ${new Date(w.synthesizedAt).toLocaleString()}`}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
