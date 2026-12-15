import React, { useState, useEffect, useCallback } from 'react';
import PolicyFacts from './PolicyFacts.jsx';

export default function FleetPanel({ wsEvent }) {
  const [agents, setAgents] = useState([]);
  const [threads, setThreads] = useState([]);
  const [selectedAgent, setSelectedAgent] = useState(null);
  const [agentDetail, setAgentDetail] = useState(null);
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [activeThread, setActiveThread] = useState(null);
  const [threadDetail, setThreadDetail] = useState(null);
  const [error, setError] = useState(null);
  const [confirmApproval, setConfirmApproval] = useState(null); // {id, tool, args, approve}
  const [deciding, setDeciding] = useState(false);

  const load = useCallback(() => {
    fetch('/api/fleet/agents').then(r => r.json()).then(d => setAgents(d.agents || [])).catch(e => setError(`Could not load agents: ${e.message}`));
    fetch('/api/fleet/threads').then(r => r.json()).then(d => setThreads(d.threads || [])).catch(e => setError(`Could not load threads: ${e.message}`));
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (wsEvent?.type && ['agents', 'agent', 'event'].includes(wsEvent.type)) load();
  }, [wsEvent, load]);

  const selectAgent = async (id) => {
    setSelectedAgent(id);
    setAgentDetail(null);
    try {
      const res = await fetch(`/api/fleet/agents/${id}`);
      const data = await res.json();
      setAgentDetail(data);
    } catch (e) { setError(`Could not load agent: ${e.message}`); }
  };

  const openThread = async (id) => {
    setActiveThread(id);
    setThreadDetail(null);
    try {
      const res = await fetch(`/api/fleet/threads/${id}`);
      const data = await res.json();
      setThreadDetail(data);
    } catch (e) { setError(`Could not load thread: ${e.message}`); }
  };

  // Keep an open thread fresh while a run is going or an approval is waiting.
  useEffect(() => {
    if (!activeThread || !threadDetail) return undefined;
    const live = (threadDetail.runs || []).some(r => r.status === 'running' || r.status === 'queued' || r.status === 'awaiting_approval')
      || (threadDetail.approvals || []).length > 0;
    if (!live) return undefined;
    const t = setInterval(() => {
      fetch(`/api/fleet/threads/${activeThread}`).then(r => r.json()).then(setThreadDetail).catch(e => setError(`Refresh failed: ${e.message}`));
    }, 2000);
    return () => clearInterval(t);
  }, [activeThread, threadDetail]);

  const decide = async () => {
    if (!confirmApproval) return;
    setDeciding(true);
    try {
      const res = await fetch(`/api/fleet/approvals/${confirmApproval.id}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approve: confirmApproval.approve, ...(confirmApproval.confirmAmount != null && confirmApproval.confirmAmount !== '' ? { confirmAmount: Number(confirmApproval.confirmAmount) } : {}), ...(confirmApproval.confirmCurrency ? { confirmCurrency: confirmApproval.confirmCurrency } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      // round 19: an amount mismatch is not approved until the amount is typed in; the card stays open
      if (data.needsConfirmAmount || data.withdrawn || data.ok === false) throw new Error(data.error || 'type the amount to confirm it');
      setConfirmApproval(null);
      if (activeThread) await openThreadKeep(activeThread);
    } catch (e) { setError(`Could not record the decision: ${e.message}`); }
    finally { setDeciding(false); }
  };

  const openThreadKeep = async (id) => {
    try {
      const res = await fetch(`/api/fleet/threads/${id}`);
      setThreadDetail(await res.json());
    } catch (e) { setError(`Could not refresh thread: ${e.message}`); }
  };

  const sendMessage = async () => {
    if (!selectedAgent || !message.trim()) return;
    setSending(true);
    try {
      const res = await fetch('/api/fleet/runs', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: selectedAgent, message: message.trim(), interactive: true }),
      });
      const data = await res.json();
      setMessage('');
      if (data.threadId) openThread(data.threadId);
      setTimeout(load, 2000);
    } catch (e) {
      setError(`Send failed: ${e.message}`);
    } finally {
      setSending(false);
    }
  };

  // Staff alerts: an emergency raised by a clinical agent stays here until a staff member acknowledges it
  // (GET /api/fleet/alerts?open=1; refreshed on each `staff_alert` / `emergency_referral` event and every 30 s).
  const [alerts, setAlerts] = useState([]);
  const loadAlerts = useCallback(() => {
    fetch('/api/fleet/alerts?open=1').then(r => r.json()).then(d => setAlerts(d.alerts || [])).catch(e => setError(`Could not load staff alerts: ${e.message}`));
  }, []);
  useEffect(() => { loadAlerts(); const t = setInterval(loadAlerts, 30_000); return () => clearInterval(t); }, [loadAlerts]);
  useEffect(() => {
    if (wsEvent?.type === 'fleet' && ['staff_alert', 'staff_alert_escalated', 'staff_alert_updated', 'emergency_referral'].includes(wsEvent.payload?.type)) loadAlerts();
  }, [wsEvent, loadAlerts]);
  const ackAlert = async (id) => {
    try {
      const res = await fetch(`/api/fleet/alerts/${encodeURIComponent(id)}/ack`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      loadAlerts();
    } catch (e) { setError(`Could not acknowledge the alert: ${e.message}`); }
  };

  const roleColor = role => {
    if (role === 'assistant') return '#a78bfa';
    if (role === 'user') return '#6366f1';
    if (role === 'tool') return '#10b981';
    return '#888';
  };

  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 20, fontWeight: 700, color: '#a78bfa', marginBottom: 20 }}>Agent Fleet — {agents.length} Agents</h2>
      {alerts.length > 0 && (
        <div role="alert" style={{ background: '#450a0a', border: '2px solid #dc2626', borderRadius: 8, padding: '10px 14px', marginBottom: 16 }}>
          <div style={{ color: '#fca5a5', fontWeight: 700, fontSize: 14, marginBottom: 6 }}>Urgent: {alerts.length} possible medical emergenc{alerts.length === 1 ? 'y' : 'ies'} waiting for staff</div>
          {alerts.map(a => (
            <div key={a.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, fontSize: 13, color: '#fee2e2', padding: '4px 0' }}>
              <span>
                {a.escalated && <strong style={{ color: '#fecaca', marginRight: 6 }}>ESCALATED</strong>}
                {new Date(a.createdAt).toLocaleString()} · {a.agentId || 'agent'} · {String(a.rule || '').replace(/^emergency\./, '')}{a.lang ? ` · ${a.lang}` : ''}{a.count > 1 ? ` · ${a.count} messages` : ''}
                {a.threadId && <button onClick={() => openThread(a.threadId)} style={{ marginLeft: 8, background: 'none', border: 'none', color: '#93c5fd', cursor: 'pointer', textDecoration: 'underline' }}>open conversation</button>}
              </span>
              <button onClick={() => ackAlert(a.id)} style={{ background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, padding: '4px 10px', cursor: 'pointer', fontSize: 12 }}>Acknowledge</button>
            </div>
          ))}
        </div>
      )}
      {error && (
        <div style={{ background: '#2d1b1b', border: '1px solid #5b2b2b', padding: '8px 12px', color: '#f87171', fontSize: 13, marginBottom: 12, display: 'flex', justifyContent: 'space-between' }}>
          <span>{error}</span>
          <button onClick={() => setError(null)} style={{ background: 'none', border: 'none', color: '#f87171', cursor: 'pointer' }}>×</button>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 12, marginBottom: 24 }}>
        {agents.map(a => (
          <div key={a.id} onClick={() => selectAgent(a.id)} style={{
            background: selectedAgent === a.id ? '#1a1a3e' : '#111118',
            border: `1px solid ${selectedAgent === a.id ? '#a78bfa' : '#222'}`,
            borderRadius: 12, padding: 16, cursor: 'pointer', transition: 'all 0.15s',
          }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: '#e0e0e8' }}>{a.name}</div>
            <div style={{ fontSize: 11, color: '#888', marginTop: 4 }}>{a.role || a.description || 'Specialist'}</div>
            <div style={{ fontSize: 10, color: '#555', marginTop: 6 }}>
              Tools: {Array.isArray(a.tools) ? a.tools.length : a.tools === '*' ? 'all' : '—'}
              {a.model && ` · ${a.model}`}
            </div>
          </div>
        ))}
      </div>

      {selectedAgent && agentDetail && (
        <div style={{ background: '#111118', borderRadius: 12, padding: 20, marginBottom: 24, border: '1px solid #a78bfa30' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12 }}>
            <div>
              <div style={{ fontSize: 16, fontWeight: 700, color: '#a78bfa' }}>{agentDetail.name}</div>
              <div style={{ fontSize: 12, color: '#888', marginTop: 2 }}>{agentDetail.role || agentDetail.description}</div>
            </div>
            {agentDetail.model && (
              <span style={{ fontSize: 10, padding: '4px 8px', borderRadius: 6, background: '#6366f120', color: '#6366f1' }}>
                {agentDetail.model}
              </span>
            )}
          </div>
          {Array.isArray(agentDetail.tools) && agentDetail.tools.length > 0 && (
            <div style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 11, color: '#666', marginBottom: 6 }}>Tools</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {agentDetail.tools.map(t => (
                  <span key={t} style={{ fontSize: 10, padding: '3px 8px', borderRadius: 4, background: '#10b98115', color: '#10b981' }}>
                    {t}
                  </span>
                ))}
              </div>
            </div>
          )}
          {agentDetail.systemPrompt && (
            <div>
              <div style={{ fontSize: 11, color: '#666', marginBottom: 4 }}>System Prompt</div>
              <pre style={{ fontSize: 11, color: '#888', whiteSpace: 'pre-wrap', maxHeight: 120, overflow: 'auto',
                background: '#0a0a14', borderRadius: 6, padding: 10 }}>
                {agentDetail.systemPrompt.slice(0, 500)}{agentDetail.systemPrompt.length > 500 ? '...' : ''}
              </pre>
            </div>
          )}

          <div style={{ marginTop: 14 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: '#a78bfa', marginBottom: 8 }}>Send task</div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input value={message} onChange={e => setMessage(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && sendMessage()}
                placeholder="Enter a task for this agent..."
                style={{
                  flex: 1, background: '#1a1a2e', border: '1px solid #333', borderRadius: 8,
                  padding: '10px 14px', color: '#e0e0e8', fontSize: 13,
                }} />
              <button onClick={sendMessage} disabled={sending} style={{
                background: '#6366f1', border: 'none', borderRadius: 8, padding: '10px 20px',
                color: '#fff', fontSize: 13, fontWeight: 600, cursor: 'pointer',
              }}>{sending ? 'Sending...' : 'Send'}</button>
            </div>
          </div>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: activeThread ? '300px 1fr' : '1fr', gap: 16 }}>
        <div>
          <h3 style={{ fontSize: 15, fontWeight: 600, color: '#888', marginBottom: 12 }}>Recent Threads</h3>
          {threads.length === 0 && <div style={{ color: '#555', fontSize: 13 }}>No conversations yet.</div>}
          {threads.map(t => (
            <div key={t.id} onClick={() => openThread(t.id)} style={{
              background: activeThread === t.id ? '#1a1a3e' : '#111118',
              borderRadius: 8, padding: '12px 16px', marginBottom: 8, cursor: 'pointer',
              border: `1px solid ${activeThread === t.id ? '#6366f1' : '#222'}`,
              transition: 'all 0.15s',
            }}>
              <div style={{ fontSize: 13, color: '#e0e0e8' }}>{t.title || t.agent_id}</div>
              <div style={{ fontSize: 11, color: '#666', marginTop: 4 }}>
                Agent: {t.agent_id} · {new Date(t.created_at).toLocaleString()}
              </div>
            </div>
          ))}
        </div>

        {activeThread && threadDetail && (
          <div style={{ background: '#111118', borderRadius: 12, padding: 20, border: '1px solid #222' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
              <h3 style={{ fontSize: 15, fontWeight: 600, color: '#e0e0e8' }}>
                {threadDetail.title || threadDetail.agent_id}
              </h3>
              <button onClick={() => { setActiveThread(null); setThreadDetail(null); }}
                style={{ background: 'none', border: 'none', color: '#666', cursor: 'pointer', fontSize: 16 }}>×</button>
            </div>

            {threadDetail.runs && threadDetail.runs.length > 0 && (
              <div style={{ marginBottom: 12 }}>
                {threadDetail.runs.map(r => (
                  <div key={r.id} style={{ fontSize: 10, color: '#666', padding: '4px 8px', borderRadius: 4,
                    background: r.status === 'done' ? '#22c55e10' : r.status === 'running' || r.status === 'incomplete' ? '#f59e0b10' : '#ef444410',
                    marginBottom: 4, display: 'inline-block', marginRight: 6 }}>
                    Run: {r.status} {Array.isArray(r.modelsUsed) && r.modelsUsed.length ? `· ${r.modelsUsed.map(m => (typeof m === 'string' ? m : `${m.model || ''}${m.host ? ' on ' + m.host : ''}`)).join(', ')}` : (r.model ? `· ${r.model}` : '')}
                  </div>
                ))}
              </div>
            )}

            {threadDetail.approvals && threadDetail.approvals.length > 0 && (
              <div style={{ background: '#f59e0b15', borderRadius: 8, padding: 12, marginBottom: 12, border: '1px solid #f59e0b30' }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: '#f59e0b', marginBottom: 6 }}>Pending Approvals</div>
                {threadDetail.approvals.map(a => {
                  // display_args: the real recipient and message (the model only saw placeholders); args: as stored
                  const shown = a.display_args ?? a.args;
                  let args = shown;
                  try { args = JSON.stringify(typeof shown === 'string' ? JSON.parse(shown) : shown, null, 2); } catch { /* show raw text */ }
                  const asking = confirmApproval?.id === a.id;
                  return (
                    <div key={a.id} style={{ fontSize: 11, color: '#aaa', marginBottom: 8 }}>
                      <div><b style={{ color: '#f59e0b' }}>{a.tool}</b> is waiting for a yes or no
                        {a.age_hours != null && <span style={{ color: '#888' }}> · requested {a.age_hours} h ago{a.ttl_hours ? ` (expires after ${a.ttl_hours} h)` : ''}</span>}
                      </div>
                      {a.reasked_from && (
                        <div style={{ color: '#fbbf24' }}>Asked again: the first request was made {a.original_age_hours} h ago and its approval expired. Check the details are still right.</div>
                      )}
                      <pre style={{ margin: '4px 0', maxHeight: 100, overflow: 'auto', background: '#0a0a14', padding: 6, borderRadius: 4, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{String(args || '(no arguments)').slice(0, 1500)}</pre>
                      {a.card && ((a.card.customerTurns && a.card.customerTurns.length) || a.card.mismatch) && (
                        <div style={{ margin: '4px 0', color: a.card.mismatch ? '#f87171' : '#aaa' }}>
                          Customer asked: <b>{a.card.customerAskedText && a.card.customerAskedText.length ? a.card.customerAskedText.join(' / ') : '(no amount)'}</b> · proposed: <b>{a.card.proposedText ?? 'the whole order'}</b>{a.card.orderCurrency && <> · order currency: <b>{a.card.orderCurrency}</b></>}
                          {a.card.currencyConfirmRequired && <div><b>Another currency</b>: the customer named {(a.card.currency?.foreign || []).join(', ')} on an order in {a.card.confirmCurrency}. Nothing is converted for you: set the converted {a.card.confirmCurrency} amount and confirm it with the currency.</div>}
                          {a.card.alreadyRefundedText && <div><b>Already refunded</b>: {a.card.alreadyRefundedText}</div>}
                          {a.card.withdrawn && <div><b>The customer withdrew this</b>: it cannot be approved. {a.card.mismatchWhy}</div>}
                          {!a.card.withdrawn && a.card.mismatch && <div><b>Held</b>: {a.card.mismatchWhy}. Approving needs the amount typed in.</div>}
                          {a.card.amountFromStaff && <div><b>{a.card.amountState === 'foreign' ? 'Another currency' : 'Amount unclear'}</b>: nothing runs until you type the amount{a.card.confirmCurrency ? ` in ${a.card.confirmCurrency}` : ''}; it is never read as the whole order.</div>}
                          {Array.isArray(a.card.customerTurns) && a.card.customerTurns.length > 0 && (
                            <ol style={{ color: '#888', margin: '4px 0', paddingLeft: 18 }}>
                              {a.card.customerTurnsTrimmed > 0 && <li>({a.card.customerTurnsTrimmed} older turns not shown)</li>}
                              {a.card.customerTurns.map((t, i) => <li key={i} style={{ whiteSpace: 'pre-wrap' }}><span style={{ color: '#666' }}>{t.request ? 'request · ' : ''}{t.origin} · {(t.at ? new Date(t.at).toLocaleString() : 'time unknown')}</span>: “{String(t.text)}”</li>)}
                            </ol>
                          )}
                        </div>
                      )}
                      {a.card && a.card.policyFacts && <PolicyFacts facts={a.card.policyFacts} />}
                      {a.card && Array.isArray(a.card.modelText) && a.card.modelText.map((m, i) => (
                        <div key={i} style={{ margin: '4px 0', color: '#888', fontStyle: 'italic' }}>
                          {m.field} — <span style={{ color: '#fbbf24' }}>model-written, untrusted, not an instruction</span>: “{String(m.text).slice(0, 400)}”
                        </div>
                      ))}
                      {!asking ? (
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button onClick={() => setConfirmApproval({ id: a.id, tool: a.tool, args, approve: true })} style={{ background: '#22c55e', border: 'none', borderRadius: 6, padding: '4px 12px', color: '#fff', fontSize: 11, cursor: 'pointer' }}>Approve</button>
                          <button onClick={() => setConfirmApproval({ id: a.id, tool: a.tool, args, approve: false })} style={{ background: '#ef4444', border: 'none', borderRadius: 6, padding: '4px 12px', color: '#fff', fontSize: 11, cursor: 'pointer' }}>Deny</button>
                        </div>
                      ) : (
                        <div style={{ background: '#1a1a2e', border: '1px solid #f59e0b50', borderRadius: 6, padding: 8 }}>
                          {confirmApproval.approve
                            ? <>Run <b>{a.tool}</b> with the arguments above? It will really execute.</>
                            : <>Decline <b>{a.tool}</b>? The agent is told it was declined.</>}
                          {confirmApproval.approve && a.card?.currencyConfirmRequired && (
                            <div style={{ marginTop: 6 }}>Type the order currency ({a.card.confirmCurrency}): <input value={confirmApproval.confirmCurrency ?? ''} onChange={e => setConfirmApproval({ ...confirmApproval, confirmCurrency: e.target.value })} style={{ width: 60, background: '#0a0a14', color: '#fff', border: '1px solid #f59e0b50', borderRadius: 4, fontSize: 11 }} /></div>
                          )}
                          {confirmApproval.approve && a.card?.confirmAmountRequired && (
                            <div style={{ marginTop: 6 }}>Type {a.card.confirmAmount === 'cancel' ? '“cancel”' : a.card.amountFromStaff ? `the amount to refund (${a.card.confirmCurrency || a.card.orderCurrency || ''})` : `the amount (${a.card.confirmAmount ?? '?'} ${a.card.confirmCurrency || a.card.orderCurrency || ''})`} to confirm: <input value={confirmApproval.confirmAmount ?? ''} onChange={e => setConfirmApproval({ ...confirmApproval, confirmAmount: e.target.value })} style={{ width: 80, background: '#0a0a14', color: '#fff', border: '1px solid #f59e0b50', borderRadius: 4, fontSize: 11 }} /></div>
                          )}
                          <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                            <button disabled={deciding} onClick={decide} style={{ background: confirmApproval.approve ? '#22c55e' : '#ef4444', border: 'none', borderRadius: 6, padding: '4px 12px', color: '#fff', fontSize: 11, cursor: 'pointer' }}>{deciding ? 'Working...' : (confirmApproval.approve ? 'Yes, approve' : 'Yes, deny')}</button>
                            <button disabled={deciding} onClick={() => setConfirmApproval(null)} style={{ background: '#444', border: 'none', borderRadius: 6, padding: '4px 12px', color: '#fff', fontSize: 11, cursor: 'pointer' }}>Back</button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <div style={{ maxHeight: 400, overflowY: 'auto' }}>
              {(threadDetail.messages || []).map((m, i) => (
                <div key={m.id || i} style={{ marginBottom: 12, paddingLeft: m.role === 'assistant' ? 12 : 0 }}>
                  <div style={{ fontSize: 10, color: roleColor(m.role), fontWeight: 600, marginBottom: 2, textTransform: 'capitalize' }}>
                    {m.role}
                  </div>
                  <div style={{ fontSize: 12, color: '#ccc', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
                    {(m.content || '').slice(0, 1000)}{(m.content || '').length > 1000 ? '...' : ''}
                  </div>
                  {m.role === 'tool' && m.name && (
                    <div style={{ marginTop: 4 }}>
                      <span style={{ fontSize: 9, padding: '2px 6px', borderRadius: 3, background: '#10b98115', color: '#10b981' }}>tool: {m.name}</span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
