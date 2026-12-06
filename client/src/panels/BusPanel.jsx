import React, { useState, useEffect, useCallback, useRef } from 'react';

const S = {
  container: { padding: 20, color: '#e0e0e8', fontFamily: 'system-ui, sans-serif' },
  section: { marginBottom: 28 },
  sectionTitle: { fontSize: 14, fontWeight: 600, color: '#22d3ee', marginBottom: 12, letterSpacing: 0.5 },
  card: { background: '#12121f', border: '1px solid #222', borderRadius: 8, padding: 14, marginBottom: 10 },
  row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  badge: { fontSize: 10, padding: '2px 8px', borderRadius: 10, fontWeight: 600 },
  badgeTopic: { background: '#22d3ee20', color: '#22d3ee', border: '1px solid #22d3ee40' },
  badgeDm: { background: '#a78bfa20', color: '#a78bfa', border: '1px solid #a78bfa40' },
  btn: { padding: '6px 14px', border: '1px solid #333', borderRadius: 6, background: '#1a1a2e', color: '#ccc', cursor: 'pointer', fontSize: 12 },
  btnPrimary: { padding: '6px 14px', border: 'none', borderRadius: 6, background: '#22d3ee', color: '#111', cursor: 'pointer', fontSize: 12, fontWeight: 600 },
  btnDanger: { padding: '6px 14px', border: '1px solid #ef444440', borderRadius: 6, background: '#ef444415', color: '#ef4444', cursor: 'pointer', fontSize: 12 },
  stat: { textAlign: 'center', padding: '10px 0' },
  statNum: { fontSize: 22, fontWeight: 700, color: '#22d3ee' },
  statLabel: { fontSize: 10, color: '#666', marginTop: 2 },
  input: { padding: '6px 10px', border: '1px solid #333', borderRadius: 6, background: '#0a0a14', color: '#e0e0e8', fontSize: 12, flex: 1 },
  empty: { textAlign: 'center', padding: 40, color: '#555', fontSize: 13 },
  msgFrom: { fontSize: 11, fontWeight: 600, color: '#22d3ee' },
  msgTopic: { fontSize: 10, color: '#666', marginLeft: 8 },
  msgPayload: { fontSize: 12, color: '#bbb', marginTop: 6, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 120, overflow: 'auto' },
  msgTime: { fontSize: 10, color: '#555', marginTop: 4 },
  topicTag: { display: 'inline-block', fontSize: 11, padding: '2px 8px', borderRadius: 10, background: '#22d3ee15', color: '#22d3ee', border: '1px solid #22d3ee30', marginRight: 6, marginBottom: 4, cursor: 'pointer' },
};

function relTime(ts) {
  const diff = Date.now() - ts;
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return new Date(ts).toLocaleDateString();
}

function safeParse(str) {
  if (typeof str !== 'string') return str;
  try { return JSON.parse(str); } catch { return str; }
}

function MessageCard({ msg }) {
  const payload = safeParse(msg.payload);
  const preview = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  const isDm = msg.topic === 'dm';

  return (
    <div style={S.card}>
      <div style={S.row}>
        <div>
          <span style={S.msgFrom}>{msg.from_agent}</span>
          {isDm
            ? <span style={S.msgTopic}> → {msg.to_agent}</span>
            : <span style={S.msgTopic}> on {msg.topic}</span>}
        </div>
        <span style={{ ...S.badge, ...(isDm ? S.badgeDm : S.badgeTopic) }}>
          {isDm ? 'DM' : 'topic'}
        </span>
      </div>
      <div style={S.msgPayload}>{preview.slice(0, 500)}</div>
      <div style={S.msgTime}>{relTime(msg.created_at)}</div>
    </div>
  );
}

function ComposeSection({ agents, onSent }) {
  const [mode, setMode] = useState('topic');
  const [from, setFrom] = useState('');
  const [topic, setTopic] = useState('');
  const [to, setTo] = useState('');
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState(null);

  // Send used to do nothing, silently, without a sender or a message, and ignored a refused reply
  const send = async () => {
    const missing = [!from && 'who it is from', !message && 'a message', mode === 'dm' ? !to && 'who it is to' : !topic && 'a topic'].filter(Boolean);
    if (missing.length) { setNote({ bad: true, text: `Choose ${missing.join(' and ')} first.` }); return; }
    setSending(true); setNote(null);
    try {
      const url = mode === 'dm' ? '/api/fleet/bus/dm' : '/api/fleet/bus/publish';
      const body = mode === 'dm'
        ? { from, to, payload: message }
        : { from, topic, payload: message };
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) { setNote({ bad: true, text: data.error || `HTTP ${res.status}` }); }
      else { setMessage(''); setNote({ bad: false, text: mode === 'dm' ? `Sent to ${to}.` : `Published on ${topic}.` }); onSent(); }
    } catch (e) { setNote({ bad: true, text: `Could not reach Chandra (${e.message})` }); }
    setSending(false);
  };

  return (
    <div style={S.card}>
      <div style={{ ...S.row, marginBottom: 10 }}>
        <button style={mode === 'topic' ? S.btnPrimary : S.btn} onClick={() => setMode('topic')}>Publish</button>
        <button style={mode === 'dm' ? S.btnPrimary : S.btn} onClick={() => setMode('dm')}>Direct Message</button>
      </div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
        <select style={{ ...S.input, flex: '0 0 auto', minWidth: 140 }} value={from} onChange={e => setFrom(e.target.value)}>
          <option value="">From agent...</option>
          {agents.map(a => <option key={a.id} value={a.id}>{a.name || a.id}</option>)}
        </select>
        {mode === 'topic'
          ? <input style={S.input} placeholder="Topic (e.g. commerce.done)" value={topic} onChange={e => setTopic(e.target.value)} />
          : <select style={{ ...S.input, flex: '0 0 auto', minWidth: 140 }} value={to} onChange={e => setTo(e.target.value)}>
              <option value="">To agent...</option>
              {agents.filter(a => a.id !== from).map(a => <option key={a.id} value={a.id}>{a.name || a.id}</option>)}
            </select>
        }
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <input style={S.input} placeholder="Message..." value={message} onChange={e => setMessage(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && send()} />
        <button style={S.btnPrimary} onClick={send} disabled={sending}>{sending ? '...' : 'Send'}</button>
        {note && <span style={{ fontSize: 12, color: note.bad ? '#fca5a5' : '#86efac', alignSelf: 'center' }}>{note.text}</span>}
      </div>
    </div>
  );
}

async function api(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const jsonOpts = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function TriggersTab({ topics }) {
  const [triggers, setTriggers] = useState([]);
  const [workflows, setWorkflows] = useState([]);
  const [topic, setTopic] = useState('');
  const [workflowId, setWorkflowId] = useState('');
  const [label, setLabel] = useState('');
  const [err, setErr] = useState('');
  const [confirmDel, setConfirmDel] = useState(null);
  const load = useCallback(() => {
    api('/api/fleet/bus/triggers').then(d => setTriggers(d.triggers || [])).catch(e => setErr(`Could not load triggers: ${e.message}`));
    api('/api/workflows').then(d => setWorkflows(d.workflows || [])).catch(e => setErr(`Could not load workflows: ${e.message}`));
  }, []);
  useEffect(() => { load(); }, [load]);
  const act = async (fn) => { setErr(''); try { await fn(); load(); } catch (e) { setErr(e.message); } };
  const wfName = id => workflows.find(w => w.id === id)?.name || id;
  return (
    <div>
      <div style={{ fontSize: 12, color: '#777', marginBottom: 12 }}>
        A trigger runs a workflow every time a message appears on its topic. Pick the topic carefully: a busy topic (system.*) can fire it thousands of times a day.
      </div>
      {err && <div style={{ ...S.card, color: '#fca5a5', fontSize: 12 }}>{err}</div>}
      <div style={S.card}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input style={S.input} list="bus-topic-list" placeholder="Topic (e.g. commerce.done)" value={topic} onChange={e => setTopic(e.target.value)} />
          <datalist id="bus-topic-list">{topics.filter(t => !t.topic.startsWith('system.')).slice(0, 100).map(t => <option key={t.topic} value={t.topic} />)}</datalist>
          <select style={{ ...S.input, flex: '0 0 auto', minWidth: 180 }} value={workflowId} onChange={e => setWorkflowId(e.target.value)}>
            <option value="">Workflow to run...</option>
            {workflows.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <input style={S.input} placeholder="Label (optional)" value={label} onChange={e => setLabel(e.target.value)} />
          <button style={S.btnPrimary} onClick={() => {
            if (!topic || !workflowId) { setErr('Choose a topic and a workflow first.'); return; }
            act(async () => { await api('/api/fleet/bus/triggers', jsonOpts('POST', { topic, workflowId, label: label || undefined })); setTopic(''); setWorkflowId(''); setLabel(''); });
          }}>Create trigger</button>
        </div>
      </div>
      {triggers.length === 0 ? <div style={S.empty}>No triggers yet.</div> : triggers.map(t => (
        <div key={t.id} style={{ ...S.card, opacity: t.enabled ? 1 : 0.6 }}>
          <div style={S.row}>
            <div>
              <div style={{ fontSize: 13, color: '#e0e0e8' }}>{t.label || t.topic}</div>
              <div style={{ fontSize: 11, color: '#777', marginTop: 3 }}>
                {t.topic} → {wfName(t.workflow_id)} · fired {t.fire_count || 0}×{t.last_fired_at ? ` · last ${relTime(t.last_fired_at)}` : ''} · {t.enabled ? 'on' : 'off'}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button style={S.btn} onClick={() => act(() => api(`/api/fleet/bus/triggers/${t.id}/toggle`, jsonOpts('POST', { enabled: !t.enabled })))}>{t.enabled ? 'Turn off' : 'Turn on'}</button>
              {confirmDel === t.id
                ? <><button style={S.btnDanger} onClick={() => { setConfirmDel(null); act(() => api(`/api/fleet/bus/triggers/${t.id}`, { method: 'DELETE' })); }}>Really delete?</button>
                    <button style={S.btn} onClick={() => setConfirmDel(null)}>Keep</button></>
                : <button style={S.btnDanger} onClick={() => setConfirmDel(t.id)}>Delete</button>}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function SubscriptionsTab({ agents, topics }) {
  const [subs, setSubs] = useState([]);
  const [agentId, setAgentId] = useState('');
  const [topic, setTopic] = useState('');
  const [err, setErr] = useState('');
  const load = useCallback(() => {
    api('/api/fleet/bus/subscriptions').then(d => setSubs(d.subscriptions || [])).catch(e => setErr(`Could not load subscriptions: ${e.message}`));
  }, []);
  useEffect(() => { load(); }, [load]);
  const act = async (fn) => { setErr(''); try { await fn(); load(); } catch (e) { setErr(e.message); } };
  return (
    <div>
      <div style={{ fontSize: 12, color: '#777', marginBottom: 12 }}>A subscription puts a topic's messages in an agent's inbox. Count: {subs.length}.</div>
      {err && <div style={{ ...S.card, color: '#fca5a5', fontSize: 12 }}>{err}</div>}
      <div style={S.card}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <select style={{ ...S.input, flex: '0 0 auto', minWidth: 160 }} value={agentId} onChange={e => setAgentId(e.target.value)}>
            <option value="">Agent...</option>
            {agents.map(a => <option key={a.id} value={a.id}>{a.name || a.id}</option>)}
          </select>
          <input style={S.input} list="bus-sub-topics" placeholder="Topic" value={topic} onChange={e => setTopic(e.target.value)} />
          <datalist id="bus-sub-topics">{topics.filter(t => !t.topic.startsWith('system.')).slice(0, 100).map(t => <option key={t.topic} value={t.topic} />)}</datalist>
          <button style={S.btnPrimary} onClick={() => {
            if (!agentId || !topic) { setErr('Choose an agent and a topic.'); return; }
            act(async () => { await api('/api/fleet/bus/subscribe', jsonOpts('POST', { agentId, topic })); setTopic(''); });
          }}>Subscribe</button>
        </div>
      </div>
      {subs.length === 0 ? <div style={S.empty}>No subscriptions yet.</div> : (
        <div style={S.card}>
          {subs.map((s, i) => (
            <div key={i} style={{ ...S.row, padding: '4px 0', borderBottom: i < subs.length - 1 ? '1px solid #1a1a2e' : 'none' }}>
              <span style={{ fontSize: 12, color: '#22d3ee' }}>{s.agent_id}</span>
              <span style={{ fontSize: 11, color: '#888', flex: 1, marginLeft: 12 }}>{s.topic}</span>
              <button style={S.btnDanger} onClick={() => act(() => api('/api/fleet/bus/subscribe', jsonOpts('DELETE', { agentId: s.agent_id, topic: s.topic })))}>Unsubscribe</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function InboxTab({ agents }) {
  const [agentId, setAgentId] = useState('');
  const [msgs, setMsgs] = useState(null);
  const [err, setErr] = useState('');
  const open = async (id) => {
    setAgentId(id); setErr(''); setMsgs(null);
    if (!id) return;
    try { const d = await api(`/api/fleet/bus/inbox/${encodeURIComponent(id)}?limit=50`); setMsgs(d.messages || []); }
    catch (e) { setErr(`Could not load the inbox: ${e.message}`); }
  };
  return (
    <div>
      <div style={{ fontSize: 12, color: '#777', marginBottom: 12 }}>An agent's inbox = messages on the topics it subscribes to, plus direct messages to it.</div>
      <select style={{ ...S.input, marginBottom: 12, width: 260, flex: 'none' }} value={agentId} onChange={e => open(e.target.value)}>
        <option value="">Choose an agent...</option>
        {agents.map(a => <option key={a.id} value={a.id}>{a.name || a.id}</option>)}
      </select>
      {err && <div style={{ ...S.card, color: '#fca5a5', fontSize: 12 }}>{err}</div>}
      {agentId && msgs && (msgs.length === 0 ? <div style={S.empty}>This inbox is empty.</div> : msgs.map(m => <MessageCard key={m.id} msg={m} />))}
    </div>
  );
}

const TABS = [['live', 'Live'], ['triggers', 'Triggers'], ['subs', 'Subscriptions'], ['inbox', 'Inbox']];

export default function BusPanel({ wsEvent }) {
  const [tab, setTab] = useState('live');
  const [stats, setStats] = useState(null);
  const [topics, setTopics] = useState([]);
  const [feed, setFeed] = useState([]);
  const [agents, setAgents] = useState([]);
  const [selectedTopic, setSelectedTopic] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [hideSystem, setHideSystem] = useState(true);
  const [topicFilter, setTopicFilter] = useState('');
  const lastReload = useRef(0);
  const timer = useRef(null);

  const reload = useCallback(async () => {
    lastReload.current = Date.now();
    try {
      const [statsR, topicsR, agentsR] = await Promise.all([
        api('/api/fleet/bus/stats'), api('/api/fleet/bus/topics'), api('/api/fleet/agents'),
      ]);
      setStats(statsR); setTopics(topicsR.topics || []); setAgents(agentsR.agents || []); setError('');
    } catch (e) { setError(`Could not load the bus: ${e.message}`); }
    setLoading(false);
  }, []);

  const loadFeed = useCallback(async (topic) => {
    try {
      const url = topic ? `/api/fleet/bus/history/${encodeURIComponent(topic)}?limit=30` : '/api/fleet/bus/history/dm?limit=30';
      const data = await api(url);
      setFeed(data.messages || []);
    } catch (e) { setError(`Could not load messages: ${e.message}`); }
  }, []);

  useEffect(() => { reload(); loadFeed(null); }, [reload, loadFeed]);

  // The bus carries thousands of messages a day: refresh at most once every 3 seconds.
  useEffect(() => {
    if (wsEvent?.type !== 'bus') return;
    const run = () => { timer.current = null; reload(); loadFeed(selectedTopic); };
    const wait = 3000 - (Date.now() - lastReload.current);
    if (wait <= 0) run();
    else if (!timer.current) timer.current = setTimeout(run, wait);
  }, [wsEvent, reload, loadFeed, selectedTopic]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  if (loading) return <div style={S.empty}>Loading bus...</div>;

  const needle = topicFilter.trim().toLowerCase();
  const shownTopics = topics.filter(t => (!hideSystem || !t.topic.startsWith('system.')) && (!needle || t.topic.toLowerCase().includes(needle)));
  const hiddenCount = topics.length - topics.filter(t => !t.topic.startsWith('system.')).length;

  return (
    <div style={S.container}>
      <div style={S.sectionTitle}>AGENT LIVE BUS</div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        {TABS.map(([id, text]) => <button key={id} style={tab === id ? S.btnPrimary : S.btn} onClick={() => setTab(id)}>{text}</button>)}
      </div>
      {error && <div style={{ ...S.card, color: '#fca5a5', fontSize: 12 }}>{error}</div>}

      {tab === 'triggers' && <TriggersTab topics={topics} />}
      {tab === 'subs' && <SubscriptionsTab agents={agents} topics={topics} />}
      {tab === 'inbox' && <InboxTab agents={agents} />}

      {tab === 'live' && (<>
        <div style={S.section}>
          {stats && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10, marginBottom: 16 }}>
              <div style={S.stat}><div style={S.statNum}>{stats.total}</div><div style={S.statLabel}>Total Messages</div></div>
              <div style={S.stat}><div style={S.statNum}>{stats.today}</div><div style={S.statLabel}>Today</div></div>
              <div style={S.stat}><div style={S.statNum}>{stats.topics}</div><div style={S.statLabel}>Topics</div></div>
              <div style={S.stat}><div style={S.statNum}>{stats.subscriptions}</div><div style={S.statLabel}>Subscriptions</div></div>
            </div>
          )}
        </div>

        <div style={S.section}>
          <div style={S.sectionTitle}>COMPOSE</div>
          <ComposeSection agents={agents} onSent={() => { reload(); if (selectedTopic) loadFeed(selectedTopic); }} />
        </div>

        <div style={S.section}>
          <div style={{ ...S.row, marginBottom: 10, flexWrap: 'wrap' }}>
            <div style={S.sectionTitle}>TOPICS ({shownTopics.length} of {topics.length})</div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input style={{ ...S.input, width: 180, flex: 'none' }} placeholder="Filter topics..." value={topicFilter} onChange={e => setTopicFilter(e.target.value)} />
              <label style={{ fontSize: 11, color: '#888', cursor: 'pointer' }}>
                <input type="checkbox" checked={hideSystem} onChange={e => setHideSystem(e.target.checked)} /> hide system.* ({hiddenCount})
              </label>
            </div>
          </div>
          {shownTopics.length === 0
            ? <div style={{ color: '#555', fontSize: 12 }}>{topics.length === 0 ? 'No topics yet — publish a message to create one.' : 'No topic matches the filter.'}</div>
            : <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {shownTopics.slice(0, 300).map(t => (
                  <span key={t.topic} style={{ ...S.topicTag, ...(selectedTopic === t.topic ? { background: '#22d3ee30', borderColor: '#22d3ee' } : {}) }}
                    onClick={() => { setSelectedTopic(t.topic); loadFeed(t.topic); }}>
                    {t.topic} ({t.messageCount})
                  </span>
                ))}
                {shownTopics.length > 300 && <span style={{ fontSize: 11, color: '#666' }}>... {shownTopics.length - 300} more, narrow the filter</span>}
              </div>}
        </div>

        <div style={S.section}>
          <div style={{ ...S.row, marginBottom: 12 }}>
            <div style={S.sectionTitle}>{selectedTopic ? `MESSAGES: ${selectedTopic}` : 'DIRECT MESSAGES'}</div>
            {selectedTopic && <button style={S.btn} onClick={() => { setSelectedTopic(null); loadFeed(null); }}>Show direct messages</button>}
          </div>
          {feed.length === 0
            ? <div style={S.empty}>{selectedTopic ? `No messages in topic "${selectedTopic}" yet.` : 'No direct messages yet. Pick a topic to see its messages.'}</div>
            : feed.map(m => <MessageCard key={m.id} msg={m} />)}
        </div>
      </>)}
    </div>
  );
}
