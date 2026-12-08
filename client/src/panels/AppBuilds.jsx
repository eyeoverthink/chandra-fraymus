import React, { useCallback, useEffect, useState } from 'react';

// App Builds (gauntlet r3, 2026-12-07): write a spec, read the plan in plain language, Approve or Cancel once, then watch
// each milestone, the npm test output and the project's local git log. Uses /api/agent/apps (approve/cancel need the
// admin scope on a network-exposed server).
const S = {
  container: { padding: 20, color: '#e0e0e8', fontFamily: 'system-ui, sans-serif' },
  title: { fontSize: 14, fontWeight: 600, color: '#34d399', margin: '0 0 12px', letterSpacing: 0.5 },
  card: { background: '#12121f', border: '1px solid #222', borderRadius: 8, padding: 14, marginBottom: 10 },
  row: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  grid: { display: 'grid', gridTemplateColumns: 'minmax(180px, 260px) 1fr', gap: 14 },
  btn: { padding: '6px 14px', border: '1px solid #444', borderRadius: 6, background: '#1a1a2e', color: '#ddd', cursor: 'pointer', fontSize: 12 },
  btnGo: { padding: '8px 16px', border: 'none', borderRadius: 6, background: '#22c55e', color: '#06210f', cursor: 'pointer', fontSize: 13, fontWeight: 700 },
  btnStop: { padding: '8px 16px', border: '1px solid #ef4444', borderRadius: 6, background: 'transparent', color: '#fca5a5', cursor: 'pointer', fontSize: 13 },
  input: { padding: '6px 10px', border: '1px solid #555', borderRadius: 6, background: '#0a0a14', color: '#e0e0e8', fontSize: 12, width: '100%', boxSizing: 'border-box' },
  label: { display: 'block', fontSize: 11, color: '#aaa', margin: '8px 0 4px' },
  item: on => ({ display: 'block', width: '100%', textAlign: 'left', padding: '8px 10px', marginBottom: 4, border: '1px solid ' + (on ? '#34d399' : '#2a2a3a'), borderRadius: 6, background: on ? '#34d39915' : '#0f0f1a', color: '#ddd', cursor: 'pointer', fontSize: 12 }),
  msg: ok => ({ fontSize: 12, padding: '8px 10px', borderRadius: 6, margin: '8px 0', background: ok ? '#22c55e15' : '#ef444415', color: ok ? '#86efac' : '#fca5a5', border: `1px solid ${ok ? '#22c55e40' : '#ef444440'}` }),
  pre: { background: '#0a0a14', border: '1px solid #222', borderRadius: 6, padding: 10, fontSize: 11, whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto', margin: 0 },
  small: { fontSize: 11, color: '#999' },
};
const LIVE = new Set(['planning', 'running', 'waiting_for_run_approval']);
const STATUS = {
  planning: ['Planning', '#a78bfa'], awaiting_approval: ['Waiting for your approval', '#f59e0b'], running: ['Building', '#60a5fa'],
  waiting_for_run_approval: ['Paused: a step needs approval in Agent Chat', '#f59e0b'], completed: ['Done: tests pass', '#22c55e'],
  completed_with_failures: ['Tests pass, but a milestone failed', '#f59e0b'], completed_tests_failing: ['Built, tests fail', '#f87171'],
  failed: ['Failed', '#ef4444'], cancelled: ['Cancelled', '#888'], rejected: ['Not approved', '#888'], interrupted: ['Interrupted by a restart', '#888'],
};
const badge = status => { const [text, color] = STATUS[status] || [status, '#aaa']; return <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 10, border: `1px solid ${color}`, color }}>{text}</span>; };
const api = async (method, path, body) => {
  const r = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error?.message || data.error || `HTTP ${r.status}`);
  return data;
};
const when = ms => (ms ? new Date(ms).toLocaleString() : '');

function Milestones({ build }) {
  const plan = build.plan?.milestones || [], done = build.result?.milestones || [], current = build.result?.current;
  const extra = done.filter(m => m.kind === 'fix');
  return (
    <ol style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>
      {plan.map(m => {
        const attempts = done.filter(r => r.index === m.index && r.kind !== 'fix'), last = attempts.at(-1);
        const live = current && current.index === m.index && current.kind !== 'fix';
        const state = live ? `running${current.attempt > 1 ? ' (retry)' : ''}` : last ? (last.status === 'completed' ? 'done' : last.status) : 'waiting';
        const color = live ? '#60a5fa' : !last ? '#888' : last.status === 'completed' ? '#22c55e' : '#ef4444';
        return (
          <li key={m.index} style={{ marginBottom: 8 }}>
            <span style={{ color }}>[{state}]</span> <b>{m.title}</b> <span style={S.small}>({m.kind}; {m.paths.join(', ')})</span>
            {attempts.length > 1 && <div style={S.small}>Tried {attempts.length} times.</div>}
            {attempts.filter(a => a.status !== 'completed').map(a => (
              <ul key={a.attempt} style={{ margin: '4px 0', paddingLeft: 16, color: '#fca5a5' }}>
                {(a.verification?.problems || []).map((p, i) => <li key={i}>Attempt {a.attempt}: {p}</li>)}
              </ul>
            ))}
          </li>
        );
      })}
      {extra.map(m => <li key={`fix-${m.index}`} style={{ marginBottom: 8 }}><span style={{ color: m.status === 'completed' ? '#22c55e' : '#ef4444' }}>[{m.status === 'completed' ? 'done' : m.status}]</span> <b>{m.title}</b> <span style={S.small}>(fix round after failing tests)</span></li>)}
      {current?.kind === 'fix' && <li><span style={{ color: '#60a5fa' }}>[running]</span> <b>Make npm test pass</b></li>}
    </ol>
  );
}

function BuildView({ build, onChanged }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [git, setGit] = useState([]);
  useEffect(() => {
    let stop = false;
    api('GET', `/api/agent/apps/${build.id}/git`).then(d => { if (!stop) setGit(d.commits || []); }).catch(() => {});
    return () => { stop = true; };
  }, [build.id, build.updatedAt]);
  const decide = async action => {
    setBusy(true); setError('');
    try { await api('POST', `/api/agent/apps/${build.id}/${action}`, action === 'approve' ? { approved: true } : undefined); onChanged(); }
    catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const tests = build.result?.tests;
  return (
    <div>
      <div style={S.card}>
        <div style={S.row}><b style={{ fontSize: 13 }}>{build.approval?.summary || build.project}</b>{badge(build.status)}</div>
        <div style={S.small}>Folder {build.project}/ · started {when(build.createdAt)} · model {build.plan?.plannedBy?.poolModel || build.plan?.plannedBy?.model || build.model || 'default'}</div>
        {build.error && <div style={S.msg(false)}>{build.error}</div>}
      </div>
      {build.status === 'awaiting_approval' && (
        <div style={S.card}>
          <h4 style={S.title}>What will happen if you approve</h4>
          <ul style={{ fontSize: 12, paddingLeft: 18, margin: '0 0 12px' }}>{(build.approval?.lines || []).map((line, i) => <li key={i} style={{ marginBottom: 6 }}>{line}</li>)}</ul>
          <div style={S.row}>
            <button style={S.btnGo} disabled={busy} onClick={() => decide('approve')}>Approve and build</button>
            <button style={S.btnStop} disabled={busy} onClick={() => decide('cancel')}>Cancel</button>
          </div>
        </div>
      )}
      {LIVE.has(build.status) && <div style={S.row}><button style={S.btnStop} disabled={busy} onClick={() => decide('cancel')}>Stop this build</button></div>}
      {error && <div style={S.msg(false)}>{error}</div>}
      {build.plan && <div style={S.card}><h4 style={S.title}>Milestones</h4><Milestones build={build} /></div>}
      {tests && (
        <div style={S.card}>
          <h4 style={S.title}>npm test {tests.ran ? (tests.ok ? '(passed)' : '(failed)') : '(not run)'}</h4>
          {tests.ran && <div style={S.small}>Ran on this computer, not in a sandbox. Round {tests.round + 1}{tests.timedOut ? ', timed out' : ''}.</div>}
          {tests.reason && <div style={S.small}>{tests.reason}</div>}
          {tests.output && <pre style={S.pre}>{tests.output}</pre>}
        </div>
      )}
      <div style={S.card}>
        <h4 style={S.title}>Git log ({build.project}/, local only)</h4>
        {git.length ? <pre style={S.pre}>{git.map(c => `${c.sha.slice(0, 8)}  ${c.date}  ${c.subject}`).join('\n')}</pre> : <div style={S.small}>No commits yet.</div>}
      </div>
    </div>
  );
}

export default function AppBuilds() {
  const [builds, setBuilds] = useState([]), [selected, setSelected] = useState(null), [error, setError] = useState('');
  const [spec, setSpec] = useState(''), [project, setProject] = useState(''), [runTests, setRunTests] = useState(true), [creating, setCreating] = useState(false);
  const load = useCallback(async () => {
    try { const d = await api('GET', '/api/agent/apps'); setBuilds(d.builds || []); setError(''); } catch (e) { setError(e.message); }
  }, []);
  const live = builds.some(b => LIVE.has(b.status));
  useEffect(() => { load(); const t = setInterval(load, live ? 2500 : 10000); return () => clearInterval(t); }, [load, live]);
  const create = async e => {
    e.preventDefault(); setCreating(true); setError('');
    try { const b = await api('POST', '/api/agent/apps', { spec, project: project.trim(), provider: 'pool', runTests }); setSelected(b.id); setSpec(''); await load(); }
    catch (err) { setError(err.message); } finally { setCreating(false); }
  };
  const current = builds.find(b => b.id === selected) || null;
  return (
    <div style={S.container}>
      <div style={S.grid}>
        <div>
          <form style={S.card} onSubmit={create}>
            <h4 style={S.title}>New build</h4>
            <label htmlFor="ab-project" style={S.label}>Project folder (inside the workspace)</label>
            <input id="ab-project" style={S.input} value={project} onChange={e => setProject(e.target.value)} placeholder="todo-api" required />
            <label htmlFor="ab-spec" style={S.label}>What should it do?</label>
            <textarea id="ab-spec" style={{ ...S.input, minHeight: 140 }} value={spec} onChange={e => setSpec(e.target.value)} placeholder="Describe the app: routes, rules, data, tests." required minLength={20} />
            <div style={{ ...S.row, marginTop: 8 }}>
              <input id="ab-tests" type="checkbox" checked={runTests} onChange={e => setRunTests(e.target.checked)} />
              <label htmlFor="ab-tests" style={{ fontSize: 12 }}>Run npm test at the end</label>
            </div>
            <div style={{ ...S.row, marginTop: 10 }}>
              <button type="submit" style={S.btnGo} disabled={creating || spec.trim().length < 20 || !project.trim()}>{creating ? 'Planning…' : 'Make a plan'}</button>
            </div>
            <div style={{ ...S.small, marginTop: 6 }}>Planning writes nothing. You approve the whole plan once.</div>
          </form>
          {error && <div style={S.msg(false)}>{error}</div>}
          <h4 style={S.title}>Builds</h4>
          {builds.length === 0 && <div style={S.small}>No builds yet.</div>}
          {builds.map(b => (
            <button key={b.id} type="button" style={S.item(b.id === selected)} onClick={() => setSelected(b.id)}>
              <div style={{ fontWeight: 600 }}>{b.project}</div>
              <div style={{ marginTop: 4 }}>{badge(b.status)}</div>
              <div style={{ ...S.small, marginTop: 4 }}>{when(b.createdAt)}</div>
            </button>
          ))}
        </div>
        <div>{current ? <BuildView build={current} onChanged={load} /> : <div style={S.small}>Choose a build, or write a spec to plan a new one.</div>}</div>
      </div>
    </div>
  );
}
