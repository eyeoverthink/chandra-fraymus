import { useState, useEffect, useCallback } from 'react';

// Learning Loop (rebuilt 2026-12-06): what is working, and what will we do differently.
// Everything here is measured from tables the system already writes (GET /api/commerce/learning/measure);
// decisions are built by rules from those numbers, and Apply either proposes a goal or starts a bounded
// self-modification experiment — or the decision is a note and has no Apply.

const C = { bg: '#1e293b', dim: '#94a3b8', faint: '#64748b', green: '#10b981', blue: '#3b82f6', violet: '#8b5cf6', amber: '#f59e0b', red: '#f87171' };
const btn = (bg, fg = '#000') => ({ padding: '7px 14px', borderRadius: 6, border: 'none', cursor: 'pointer', background: bg, color: fg, fontSize: 13 });
const card = { background: C.bg, borderRadius: 8, padding: 12, marginBottom: 8 };
const q = v => (v == null ? '—' : Number(v).toFixed(2));
const pct = v => (v == null ? '—' : `${Math.round(v * 100)}%`);
const when = ms => (ms ? new Date(ms).toLocaleString() : '—');

export default function LearningLoopPanel({ wsEvent }) {
  const [m, setM] = useState(null);
  const [decisions, setDecisions] = useState([]);
  const [tab, setTab] = useState('decisions');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [pollResult, setPollResult] = useState(null);
  const [useModel, setUseModel] = useState(false);
  const [confirmId, setConfirmId] = useState(null);
  const [lastLoad, setLastLoad] = useState(null);

  const load = useCallback(async () => {
    try {
      const [mr, dr] = await Promise.all([fetch('/api/commerce/learning/measure'), fetch('/api/commerce/learning/decisions?limit=40')]);
      const mj = await mr.json(), dj = await dr.json();
      if (!mr.ok) throw new Error(mj.error || `measure: HTTP ${mr.status}`);
      if (!dr.ok) throw new Error(dj.error || `decisions: HTTP ${dr.status}`);
      setM(mj); setDecisions(dj.decisions || []); setLastLoad(Date.now()); setError('');
    } catch (e) { setError(`Could not load the measurements: ${e.message}`); }
  }, []);

  useEffect(() => { load(); const t = setInterval(load, 60_000); return () => clearInterval(t); }, [load]);
  useEffect(() => {
    if (wsEvent?.type === 'commerce' || wsEvent?.type === 'revenue_attribution' || wsEvent?.type === 'learning_loop') load();
  }, [wsEvent, load]);

  const post = async (url, body) => {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
    return { ok: r.ok, j };
  };

  const pollShopify = async () => {
    setBusy('poll'); setError(''); setPollResult(null);
    try {
      const { j } = await post('/api/commerce/revenue/poll-shopify');
      setPollResult(j);
      await load();
    } catch (e) { setError(`Poll failed: ${e.message}`); }
    setBusy('');
  };

  const generate = async () => {
    setBusy('gen'); setError(''); setMsg('');
    try {
      const { ok, j } = await post('/api/commerce/learning/decisions', { useModel });
      if (!ok) throw new Error(j.error || 'failed');
      const parts = [`${(j.decisions || []).length} new decision(s)`];
      if (j.note) parts.push(j.note);
      if (j.refused?.length) parts.push(`${j.refused.length} model note(s) refused: ${j.refused.map(r => r.reason).join('; ')}`);
      setMsg(parts.join('. '));
      await load();
    } catch (e) { setError(`Generating decisions failed: ${e.message}`); }
    setBusy('');
  };

  const apply = async (id) => {
    setConfirmId(null); setBusy(`apply:${id}`); setError(''); setMsg('');
    try {
      const { ok, j } = await post(`/api/commerce/learning/decisions/${id}/apply`);
      if (!ok) throw new Error(j.error || 'refused');
      setMsg(j.outcome?.kind === 'goal' ? `Goal proposal ${j.outcome.goalId} created; the goal executor will pick it up.`
        : `Experiment ${j.outcome?.experimentId} started: ${j.outcome?.tunable} ${j.outcome?.before} → ${j.outcome?.after}. The kernel keeps or reverts it after its window.`);
      await load();
    } catch (e) { setError(`Apply refused: ${e.message}`); }
    setBusy('');
  };

  const tabs = [['decisions', 'Decisions'], ['agents', 'Agents'], ['makers', 'Makers'], ['world', 'World'], ['revenue', 'Revenue']];

  return (
    <div style={{ padding: 16, color: '#e2e8f0' }}>
      <h2 style={{ margin: '0 0 4px', fontSize: 20, color: C.green }}>Learning Loop</h2>
      <p style={{ margin: '0 0 12px', fontSize: 13, color: C.dim }}>
        What is working, and what we will do differently — measured from what the system already records: goal quality and your 👍/👎,
        what the makers produced and the card time it cost, what the world responds to, and store orders. Refreshes every minute{lastLoad ? ` (last ${new Date(lastLoad).toLocaleTimeString()})` : ''}.
      </p>

      {error && <div style={{ background: '#7f1d1d', border: '1px solid #dc2626', borderRadius: 6, padding: '8px 12px', marginBottom: 10, fontSize: 13 }}>{error}</div>}
      {msg && <div style={{ background: '#064e3b', border: `1px solid ${C.green}`, borderRadius: 6, padding: '8px 12px', marginBottom: 10, fontSize: 13 }}>{msg}</div>}

      <div style={{ display: 'flex', gap: 6, marginBottom: 14, flexWrap: 'wrap' }}>
        {tabs.map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} style={{ ...btn(tab === k ? C.green : C.bg, tab === k ? '#000' : C.dim) }}>{l}</button>
        ))}
      </div>

      {!m && !error && <p style={{ color: C.faint, fontSize: 13 }}>Loading measurements…</p>}

      {m && tab === 'decisions' && (
        <div>
          <p style={{ fontSize: 12, color: C.dim, margin: '0 0 8px' }}>
            Decisions come from rules over the measurements; each states only numbers that are in its evidence. <b>Apply</b> either
            creates a goal proposal (the fleet carries it out and its quality is measured) or starts a one-hour self-modification
            experiment that the kernel keeps or reverts. Notes have no Apply.
          </p>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' }}>
            <button onClick={generate} disabled={!!busy} style={btn('#6366f1', '#fff')}>{busy === 'gen' ? 'Working…' : 'Generate decisions from the data'}</button>
            <label style={{ fontSize: 12, color: C.dim }}>
              <input type="checkbox" checked={useModel} onChange={e => setUseModel(e.target.checked)} /> also ask the local model for notes (any note with a number not in the data is refused)
            </label>
          </div>
          {decisions.length === 0 && <p style={{ color: C.faint, fontSize: 13 }}>No decisions yet. Press “Generate decisions from the data”.</p>}
          {decisions.map(d => <Decision key={d.id} d={d} busy={busy} confirmId={confirmId} setConfirmId={setConfirmId} apply={apply} />)}
        </div>
      )}

      {m && tab === 'agents' && <Agents a={m.agents} />}
      {m && tab === 'makers' && <Makers k={m.makers} />}
      {m && tab === 'world' && <World w={m.world} />}
      {m && tab === 'revenue' && <Revenue r={m.revenue} poller={m.poller} poll={pollShopify} busy={busy === 'poll'} result={pollResult} />}
    </div>
  );
}

function Decision({ d, busy, confirmId, setConfirmId, apply }) {
  const kind = d.action?.kind || 'note';
  const color = kind === 'goal' ? C.blue : kind === 'experiment' ? C.amber : C.faint;
  const ev = d.evidence && typeof d.evidence === 'object' ? Object.entries(d.evidence).filter(([, v]) => v != null && typeof v !== 'object') : [];
  return (
    <div style={{ ...card, borderLeft: `3px solid ${color}` }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
        <b style={{ fontSize: 14 }}>{d.title || d.decision_type}</b>
        <span style={{ fontSize: 11, color, whiteSpace: 'nowrap' }}>{kind === 'goal' ? 'goal proposal' : kind === 'experiment' ? 'experiment' : d.action?.legacy ? 'old model text' : 'note'}</span>
      </div>
      <p style={{ margin: '0 0 6px', fontSize: 13 }}>{d.recommendation}</p>
      {ev.length > 0 && <div style={{ fontSize: 11, color: C.faint, marginBottom: 6 }}>Evidence: {ev.map(([k, v]) => `${k} ${v}`).join(' · ')}</div>}
      {d.action?.legacy && <div style={{ fontSize: 11, color: C.faint, marginBottom: 6 }}>Written by the old model-only loop; its numbers were never checked, and it has no action.</div>}
      {kind === 'goal' && !d.applied && <div style={{ fontSize: 12, color: C.dim, marginBottom: 6 }}>Will propose: “{d.action.objective}” — done when {d.action.doneWhen}.</div>}
      {kind === 'experiment' && !d.applied && <div style={{ fontSize: 12, color: C.dim, marginBottom: 6 }}>Will try {d.action.tunable} = {d.action.value} for one window; the kernel reverts it if the measured objective falls.</div>}
      {!d.applied && kind !== 'note' && (confirmId === d.id ? (
        <span style={{ fontSize: 12 }}>
          {kind === 'goal' ? 'Create this goal proposal?' : 'Start this experiment?'}{' '}
          <button onClick={() => apply(d.id)} style={{ ...btn(C.green), padding: '3px 10px' }}>Yes</button>{' '}
          <button onClick={() => setConfirmId(null)} style={{ ...btn('#334155', '#e2e8f0'), padding: '3px 10px' }}>No</button>
        </span>
      ) : (
        <button onClick={() => setConfirmId(d.id)} disabled={!!busy} style={{ padding: '4px 12px', borderRadius: 4, border: `1px solid ${C.green}`, background: 'transparent', color: C.green, cursor: 'pointer', fontSize: 12 }}>
          {busy === `apply:${d.id}` ? 'Applying…' : 'Apply'}
        </button>
      ))}
      {!!d.applied && <FollowUp d={d} />}
    </div>
  );
}

function FollowUp({ d }) {
  const o = d.outcome || {}, f = d.followUp || {};
  if (o.kind === 'goal') {
    const e = f.execution;
    return <div style={{ fontSize: 12, color: C.green }}>Applied {when(d.applied_at)} → goal {o.goalId}: {f.goalStatus || 'unknown'}{e ? `; run ${e.status}, quality ${q(e.quality)}` : '; not run yet'}.</div>;
  }
  if (o.kind === 'experiment') {
    return <div style={{ fontSize: 12, color: C.green }}>Applied {when(d.applied_at)} → experiment {o.experimentId} ({o.tunable} {o.before} → {o.after}): {f.verdict || 'unknown'}{f.reason ? ` — ${f.reason}` : ''}.</div>;
  }
  return <div style={{ fontSize: 12, color: C.faint }}>Marked applied by the old loop (it changed nothing).</div>;
}

function Stat({ label, value, color = C.green, sub }) {
  return (
    <div style={{ background: C.bg, borderRadius: 8, padding: 10, borderLeft: `3px solid ${color}` }}>
      <div style={{ fontSize: 11, color: C.dim }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700, color }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: C.faint }}>{sub}</div>}
    </div>
  );
}
const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 8, marginBottom: 12 };
const th = { textAlign: 'left', color: C.dim, fontWeight: 500, padding: '4px 6px', borderBottom: '1px solid #334155' };
const td = { padding: '4px 6px', borderBottom: '1px solid #1e293b' };
const trendTxt = t => (t == null ? '—' : t > 0.02 ? `▲ ${t}` : t < -0.02 ? `▼ ${t}` : `≈ ${t}`);

function Table({ cols, rows }) {
  return (
    <div style={{ overflowX: 'auto', marginBottom: 12 }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
        <thead><tr>{cols.map(c => <th key={c[0]} style={th}>{c[0]}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}>{cols.map(c => <td key={c[0]} style={td}>{c[1](r)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function Agents({ a }) {
  const f = a.feedback || {};
  if (!a.executions) return <p style={{ color: C.faint, fontSize: 13 }}>No goal executions in the last {a.days} days, so there is nothing to measure yet.</p>;
  return (
    <div>
      <p style={{ fontSize: 12, color: C.dim, margin: '0 0 8px' }}>From goal_executions (quality 0–1: half a local-model judge, half measured signals; your vote replaces most of it) and outcome_feedback, last {a.days} days. Trend = later half minus earlier half.</p>
      <div style={grid}>
        <Stat label="Goal runs" value={a.executions} sub={`${a.completed} completed · ${a.failed} failed/blocked`} />
        <Stat label="Mean quality" value={q(a.meanQuality)} color={C.blue} sub={`trend ${trendTxt(a.trend)}`} />
        <Stat label="Timeouts" value={a.timeouts} color={C.amber} />
        <Stat label="Your votes" value={`👍 ${f.up} · 👎 ${f.down}`} color={C.violet} />
        <Stat label="Judge agrees with you" value={pct(f.agreement)} color={C.violet} sub={`${f.agreementSamples} votes compared`} />
      </div>
      <h4 style={{ margin: '4px 0' }}>By agent</h4>
      <Table cols={[['Agent', r => r.agent], ['Runs', r => r.n], ['Scored', r => r.scored], ['Mean', r => q(r.mean)], ['Trend', r => trendTxt(r.trend)], ['Failed', r => r.failed]]} rows={a.byAgent} />
      <h4 style={{ margin: '4px 0' }}>By kind of goal</h4>
      <p style={{ fontSize: 11, color: C.faint, margin: '0 0 4px' }}>A project id (stream, store, studio…) or “measured problem” for goals citing P1…Pn — those ids are renumbered every batch.</p>
      <Table cols={[['Kind', r => r.kind], ['Runs', r => r.n], ['Mean', r => q(r.mean)], ['Trend', r => trendTxt(r.trend)], ['Failed', r => r.failed]]} rows={a.byKind} />
      {f.byAgent?.length > 0 && <>
        <h4 style={{ margin: '4px 0' }}>Your votes by agent</h4>
        <Table cols={[['Agent', r => r.agent], ['👍', r => r.up], ['👎', r => r.down]]} rows={f.byAgent} />
      </>}
    </div>
  );
}

function Makers({ k }) {
  return (
    <div>
      <p style={{ fontSize: 12, color: C.dim, margin: '0 0 8px' }}>Jobs from creation_jobs, music_jobs, worlds, games and episodes in the last {k.days} days, with card time from the card ledger joined by job id. Jobs stopped by a restart are counted apart, not as failures.</p>
      {k.makers.length === 0 ? <p style={{ color: C.faint, fontSize: 13 }}>No maker jobs in the window.</p> : (
        <Table cols={[['Maker', r => r.maker], ['Jobs', r => r.jobs], ['Done', r => r.completed], ['Failed', r => <span style={{ color: r.failed ? C.red : undefined }}>{r.failed}</span>], ['Interrupted', r => r.interrupted], ['Media s', r => r.mediaSeconds], ['Model s', r => r.modelSeconds], ['s / output', r => r.secondsPerCompleted ?? '—'], ['Most common error', r => <span style={{ color: C.faint }}>{r.topError || ''}</span>]]} rows={k.makers} />
      )}
      <h4 style={{ margin: '4px 0' }}>All card time by kind ({k.days} days)</h4>
      <Table cols={[['Kind', r => r.kind], ['Card', r => r.card], ['Seconds', r => r.seconds]]} rows={k.ledgerByKind} />
      <p style={{ fontSize: 11, color: C.faint }}>{k.note} Media seconds not tied to a listed job: {k.unjoinedMediaSeconds}.</p>
    </div>
  );
}

function World({ w }) {
  return (
    <div>
      <p style={{ fontSize: 12, color: C.dim, margin: '0 0 8px' }}>From the YouTube outlier board and watched channels (no API key needed), and A/B experiments that have recorded events.</p>
      <div style={grid}>
        <Stat label="Watched channels" value={w.channels} sub={w.channelsWithErrors ? `${w.channelsWithErrors} with errors` : 'all reading'} />
        <Stat label={`Standouts, ${w.days} days`} value={w.outliersInWindow} color={C.amber} />
        <Stat label="A/B with data" value={w.abWithData.length} color={C.violet} />
      </div>
      {w.outliers.length === 0 ? <p style={{ color: C.faint, fontSize: 13 }}>No standout videos yet. Add channels in the Outlier Board panel.</p> : w.outliers.map(o => (
        <div key={o.video_id} style={card}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>{o.title}</div>
          <div style={{ fontSize: 12, color: C.dim }}>{o.channel_title}{o.multiple ? ` · ${o.multiple}× typical views` : ''} · {when(o.at)}</div>
          {o.notes && <div style={{ fontSize: 11, color: C.faint }}>{o.notes}</div>}
        </div>
      ))}
      <h4 style={{ margin: '8px 0 4px' }}>A/B experiments</h4>
      {w.abNote && <p style={{ fontSize: 12, color: C.faint }}>{w.abNote}</p>}
      {w.abWithData.map(x => (
        <div key={x.id} style={card}>
          <b style={{ fontSize: 13 }}>{x.name}</b> <span style={{ fontSize: 11, color: C.dim }}>{x.status}{x.winner ? ` · winner ${x.winner}` : ''}</span>
          <div style={{ fontSize: 12, color: C.dim }}>A: {x.a.conversions}/{x.a.impressions} · B: {x.b.conversions}/{x.b.impressions} (conversions / impressions)</div>
        </div>
      ))}
    </div>
  );
}

function Revenue({ r, poller, poll, busy, result }) {
  return (
    <div>
      <p style={{ fontSize: 12, color: C.dim, margin: '0 0 8px' }}>
        Store orders read from Shopify (read-only). {poller?.on ? `Read automatically every ${Math.round(poller.everyMs / 3_600_000)} h.` : 'Automatic reading is off (no Shopify credentials, or turned off).'} An order counts as Chandra's only when it carries a chandra_dist or utm tag.
      </p>
      <div style={grid}>
        <Stat label="Orders seen" value={r.orders} sub={`$${(r.revenue || 0).toFixed(2)}`} />
        <Stat label="Traced to Chandra" value={r.attributed} color={C.violet} sub={`$${(r.attributedRevenue || 0).toFixed(2)}`} />
        <Stat label="Referrer only" value={r.referrerOnly} color={C.blue} sub="site the buyer came from" />
        <Stat label="Untraced" value={r.unattributed} color={C.faint} />
        <Stat label="Avg confidence" value={pct(r.avgConfidence)} color={C.amber} />
      </div>
      {r.attributionNote && <p style={{ fontSize: 12, color: C.amber, margin: '0 0 10px' }}>{r.attributionNote}</p>}
      <button onClick={poll} disabled={busy} style={btn(C.green)}>{busy ? 'Reading orders…' : 'Read Shopify orders now'}</button>
      {result && (
        <div style={{ fontSize: 12, marginTop: 8, color: result.error ? C.red : C.green }}>
          {result.error ? `Shopify read failed: ${result.error}` : `Read ${result.polled} order(s): ${result.newOrders ?? 0} new, ${result.attributed ?? 0} traced to Chandra.`}
        </div>
      )}
      <h4 style={{ margin: '12px 0 4px' }}>Recent reads</h4>
      {r.polls?.length ? (
        <Table cols={[['When', p => when(p.at)], ['How', p => p.trigger], ['Orders', p => p.polled], ['New', p => p.new_orders], ['Traced', p => p.attributed], ['Error', p => <span style={{ color: C.red }}>{p.error || ''}</span>]]} rows={r.polls} />
      ) : <p style={{ fontSize: 12, color: C.faint }}>The store has not been read since this was built.</p>}
      {r.byTopic?.length > 0 && <>
        <h4 style={{ margin: '8px 0 4px' }}>By topic (utm_campaign)</h4>
        <Table cols={[['Topic', t => t.topic], ['Orders', t => t.orders], ['Revenue', t => `$${(t.revenue || 0).toFixed(2)}`]]} rows={r.byTopic} />
      </>}
      {r.byPlatform?.length > 0 && <>
        <h4 style={{ margin: '8px 0 4px' }}>By platform</h4>
        <Table cols={[['Platform', t => t.platform], ['Orders', t => t.orders], ['Revenue', t => `$${(t.revenue || 0).toFixed(2)}`]]} rows={r.byPlatform} />
      </>}
    </div>
  );
}
