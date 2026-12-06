import { useState, useEffect, useCallback } from 'react';

// Bands — agents that play one piece of work together, round robin, each on its own instrument
// (researcher, architect, builder, checker, writer, narrator, producer). A gig is scored like a
// single agent's work; its lift = quality minus what one agent alone is expected to score. A band
// whose last three rated gigs are worse than solo work rests, then breaks up. Every change here asks
// for a second click inside the panel (window.confirm is blocked in the app's browser pane).

const C = { card: '#111118', border: '#1e1e2a', dim: '#777', text: '#e0e0e0', green: '#10b981', red: '#ef4444', amber: '#f59e0b', blue: '#3b82f6', purple: '#a78bfa', pink: '#f472b6' };
const STATUS = { ready: C.green, playing: C.blue, resting: C.amber, forming: C.purple, broken_up: C.red };

function ago(ms) {
  if (!ms) return '—';
  const s = Math.floor((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`; if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`; return `${Math.floor(s / 86400)}d ago`;
}
const num = (x, d = 2) => (x == null ? '—' : Number(x).toFixed(d));
const liftColor = l => (l == null ? C.dim : l >= 0 ? C.green : l >= -0.05 ? C.amber : C.red);

async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

const btn = (color, extra = {}) => ({ background: 'transparent', color, border: `1px solid ${color}`, borderRadius: 6, padding: '4px 10px', fontSize: 12, cursor: 'pointer', ...extra });
const input = { background: '#0a0a10', color: C.text, border: `1px solid ${C.border}`, borderRadius: 6, padding: '6px 8px', fontSize: 12 };

/** A button that needs a second click: first click shows "Sure?" with the consequence. */
function Confirm({ label, sure, color, onYes, disabled }) {
  const [asking, setAsking] = useState(false);
  if (!asking) return <button style={btn(color)} disabled={disabled} onClick={() => setAsking(true)}>{label}</button>;
  return (
    <span style={{ fontSize: 12, color: C.dim }}>
      {sure}{' '}
      <button style={btn(color)} onClick={() => { setAsking(false); onYes(); }}>Yes</button>{' '}
      <button style={btn(C.dim)} onClick={() => setAsking(false)}>No</button>
    </span>
  );
}

function Gig({ gigId }) {
  const [d, setD] = useState(null);
  useEffect(() => { api(`/api/bands/gigs/${gigId}`).then(setD).catch(e => setD({ error: e.message })); }, [gigId]);
  if (!d) return <div style={{ color: C.dim, fontSize: 12 }}>Loading…</div>;
  if (d.error) return <div style={{ color: C.red, fontSize: 12 }}>{d.error}</div>;
  return (
    <div style={{ marginTop: 6 }}>
      {d.turns.map(t => (
        <div key={t.id || `${t.round}-${t.position}`} style={{ borderLeft: `2px solid ${t.status === 'done' ? C.green : C.amber}`, padding: '4px 8px', marginBottom: 4 }}>
          <div style={{ fontSize: 11, color: C.dim }}>Round {t.round} · {t.instrument} · {t.agent_id} · {t.status}{t.ms ? ` · ${Math.round(t.ms / 1000)} s` : ''}</div>
          <div style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{String(t.excerpt || '').slice(0, 700)}</div>
        </div>
      ))}
      {!d.turns.length && <div style={{ color: C.dim, fontSize: 12 }}>No turns played yet.</div>}
    </div>
  );
}

function BandCard({ band, onChanged, setNote }) {
  const [open, setOpen] = useState(false);
  const [gigs, setGigs] = useState(null);
  const [work, setWork] = useState('');
  const [openGig, setOpenGig] = useState(null);
  const load = useCallback(() => api(`/api/bands/${band.id}/gigs`).then(d => setGigs(d.gigs)).catch(e => setNote(e.message)), [band.id, setNote]);
  useEffect(() => { if (open) load(); }, [open, load]);
  const r = band.record || {};
  const live = band.status !== 'broken_up';
  const play = async () => {
    try { const d = await api(`/api/bands/${band.id}/play`, { objective: work }); setWork(''); setNote(`Handed ${band.name} the work; gig ${d.gig.id} plays next.`); load(); onChanged(); }
    catch (e) { setNote(e.message); }
  };
  const breakUp = async () => {
    try { await api(`/api/bands/${band.id}/break-up`, { reason: 'broken up from the Bands panel' }); setNote(`${band.name} broke up.`); onChanged(); }
    catch (e) { setNote(e.message); }
  };
  return (
    <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: 10, marginBottom: 8 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }} onClick={() => setOpen(o => !o)}>
        <span style={{ fontWeight: 700 }}>{band.name}</span>
        <span style={{ fontSize: 11, color: STATUS[band.status] || C.dim, border: `1px solid ${STATUS[band.status] || C.dim}`, borderRadius: 10, padding: '0 6px' }}>{band.status.replace('_', ' ')}</span>
        <span style={{ fontSize: 11, color: C.dim }}>{band.template_id}</span>
        <span style={{ marginLeft: 'auto', fontSize: 11, color: C.dim }}>
          {r.gigs || 0} gigs · quality {num(r.meanQuality)} · <span style={{ color: liftColor(r.meanLift) }}>lift {r.meanLift == null ? 'not rated yet' : num(r.meanLift)}</span>
        </span>
      </div>
      <div style={{ fontSize: 12, color: C.dim, marginTop: 4 }}>
        {band.members.length ? band.members.map(m => `${m.agent_id} (${m.instrument})`).join(' · ') : 'no members'}
        {band.break_reason ? <div style={{ color: C.red }}>{band.break_reason}</div> : null}
      </div>
      {open && (
        <div style={{ marginTop: 8 }}>
          {live && (
            <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
              <input style={{ ...input, flex: 1, minWidth: 220 }} placeholder="Hand this band a piece of work…" value={work} onChange={e => setWork(e.target.value)} />
              <Confirm label="Play it" sure="The band plays it next, each member in turn." color={C.blue} disabled={work.trim().length < 8} onYes={play} />
              <Confirm label="Break up" sure="The members leave; the record stays." color={C.red} onYes={breakUp} />
            </div>
          )}
          <div style={{ fontSize: 12, color: C.dim, marginBottom: 4 }}>Gigs</div>
          {!gigs && <div style={{ color: C.dim, fontSize: 12 }}>Loading…</div>}
          {gigs && !gigs.length && <div style={{ color: C.dim, fontSize: 12 }}>No gigs yet.</div>}
          {gigs && gigs.map(g => (
            <div key={g.id} style={{ borderTop: `1px solid ${C.border}`, padding: '6px 0' }}>
              <div style={{ display: 'flex', gap: 8, fontSize: 12, cursor: 'pointer' }} onClick={() => setOpenGig(x => (x === g.id ? null : g.id))}>
                <span style={{ color: C.dim }}>{ago(g.finished_at || g.created_at)}</span>
                <span style={{ flex: 1 }}>{String(g.objective).slice(0, 140)}</span>
                <span style={{ color: C.dim }}>{g.status}{g.handed_by ? ` · from ${g.handed_by}` : ''}</span>
                <span>q {num(g.quality)}</span>
                <span style={{ color: liftColor(g.lift) }}>{g.lift == null ? '' : `lift ${num(g.lift)}`}</span>
              </div>
              {openGig === g.id && <Gig gigId={g.id} />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function FormBand({ templates, onFormed, setNote }) {
  const [tpl, setTpl] = useState('');
  const [name, setName] = useState('');
  const [work, setWork] = useState('');
  const t = templates.find(x => x.id === tpl);
  const form = async () => {
    try {
      const d = await api('/api/bands', { template: tpl, name: name || undefined, work: work || undefined });
      setNote(`Formed ${d.band.name}: ${d.band.members.map(m => `${m.agent_id} on ${m.instrument}`).join(', ')}${d.gig ? `. Its first gig plays next.` : ''}`);
      setName(''); setWork(''); onFormed();
    } catch (e) { setNote(e.message); }
  };
  return (
    <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: 10, marginBottom: 12 }}>
      <div style={{ fontSize: 12, color: C.dim, marginBottom: 6 }}>Form a band: the best free agent for each instrument is picked by what it does and how well it has done.</div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <select style={input} value={tpl} onChange={e => setTpl(e.target.value)}>
          <option value="">Choose a line-up…</option>
          {templates.map(x => <option key={x.id} value={x.id}>{x.name} ({x.instruments.join(' → ')})</option>)}
        </select>
        <input style={{ ...input, width: 140 }} placeholder="Name (optional)" value={name} onChange={e => setName(e.target.value)} />
        <input style={{ ...input, flex: 1, minWidth: 200 }} placeholder="First piece of work (optional)" value={work} onChange={e => setWork(e.target.value)} />
        <Confirm label="Form it" sure={t ? `Form a ${t.name}${work ? ' and play the work next' : ''}?` : ''} color={C.green} disabled={!tpl} onYes={form} />
      </div>
      {t?.lesson && <div style={{ fontSize: 11, color: C.dim, marginTop: 6 }}>{t.lesson}</div>}
    </div>
  );
}

export default function BandsPanel() {
  const [tab, setTab] = useState('bands');
  const [data, setData] = useState(null);
  const [templates, setTemplates] = useState([]);
  const [allTemplates, setAllTemplates] = useState([]);
  const [chem, setChem] = useState([]);
  const [showBroken, setShowBroken] = useState(false);
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    try {
      const [b, t, all, c] = await Promise.all([api('/api/bands'), api('/api/bands/templates'), api('/api/bands/templates?status=all'), api('/api/bands/chemistry')]);
      setData(b); setTemplates(t.templates); setAllTemplates(all.templates); setChem(c.pairs || []); setErr('');
    } catch (e) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 10_000); return () => clearInterval(t); }, [load]);

  const accept = async id => { try { await api(`/api/bands/templates/${id}/accept`, {}); setNote('Template accepted; bands can now use it.'); load(); } catch (e) { setNote(e.message); } };

  if (err) return <div style={{ color: C.red, padding: 12 }}>Could not read bands: {err}</div>;
  if (!data) return <div style={{ color: C.dim, padding: 12 }}>Loading bands…</div>;
  const bands = data.bands.filter(b => showBroken || b.status !== 'broken_up');
  const m = data.manager || {};
  const count = st => data.bands.filter(b => b.status === st).length;
  const proposed = allTemplates.filter(t => t.status === 'proposed');

  return (
    <div style={{ color: C.text, fontSize: 13 }}>
      <div style={{ display: 'flex', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
        {[['Ready', count('ready'), C.green], ['Playing', count('playing'), C.blue], ['Resting', count('resting'), C.amber], ['Broken up', count('broken_up'), C.red], ['Gigs today', m.gigsToday ?? 0, C.purple]].map(([l, v, c]) => (
          <div key={l} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: '6px 12px', textAlign: 'center', flex: 1, minWidth: 80 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: c }}>{v}</div><div style={{ fontSize: 10, color: C.dim }}>{l}</div>
          </div>
        ))}
      </div>
      <div style={{ fontSize: 12, color: C.dim, marginBottom: 10 }}>
        Manager: {m.running ? `checks every ${Math.round((m.tickMs || 0) / 60000)} min` : 'not running'}
        {m.playingNow ? ` · now playing in ${m.playingNow.name}: ${String(m.playingNow.objective).slice(0, 80)}` : ''}
        {m.last ? ` · last check ${ago(m.last.at)}: ${m.last.skipped ? m.last.skipped.replace(/_/g, ' ') : m.last.played ? `played ${m.last.played}` : 'done'}` : ''}
      </div>
      <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
        {[['bands', 'Bands'], ['templates', `Templates${proposed.length ? ` (${proposed.length} to review)` : ''}`], ['chemistry', 'Chemistry']].map(([k, l]) => (
          <button key={k} style={btn(tab === k ? C.pink : C.dim, { fontWeight: tab === k ? 700 : 400 })} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>
      {note && <div style={{ background: '#16161f', border: `1px solid ${C.border}`, borderRadius: 6, padding: 8, marginBottom: 10, fontSize: 12 }}>{note} <span style={{ cursor: 'pointer', color: C.dim }} onClick={() => setNote('')}>✕</span></div>}

      {tab === 'bands' && (
        <>
          <FormBand templates={templates} onFormed={load} setNote={setNote} />
          <label style={{ fontSize: 12, color: C.dim }}><input type="checkbox" checked={showBroken} onChange={e => setShowBroken(e.target.checked)} /> Show bands that broke up</label>
          <div style={{ marginTop: 8 }}>
            {bands.length ? bands.map(b => <BandCard key={b.id} band={b} onChanged={load} setNote={setNote} />)
              : <div style={{ color: C.dim, fontSize: 12 }}>No bands yet. Form one above, or wait for the manager to form one for waiting work.</div>}
          </div>
        </>
      )}

      {tab === 'templates' && (
        <div>
          {proposed.length > 0 && <div style={{ fontSize: 12, color: C.amber, marginBottom: 6 }}>Proposed by agents — nobody uses these until you accept them.</div>}
          {allTemplates.map(t => (
            <div key={t.id} style={{ background: C.card, border: `1px solid ${t.status === 'proposed' ? C.amber : C.border}`, borderRadius: 8, padding: 10, marginBottom: 8 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <span style={{ fontWeight: 700 }}>{t.name}</span>
                <span style={{ fontSize: 11, color: C.dim }}>{t.instruments.join(' → ')} · {t.rounds} round{t.rounds > 1 ? 's' : ''} · for {t.kinds.join(', ')}</span>
                <span style={{ marginLeft: 'auto', fontSize: 11, color: t.status === 'active' ? C.green : C.amber }}>{t.status}{t.proposed_by ? ` · by ${t.proposed_by}` : ''}</span>
              </div>
              {t.lesson && <div style={{ fontSize: 12, color: C.dim, marginTop: 4 }}>{t.lesson}</div>}
              {t.status === 'proposed' && <div style={{ marginTop: 6 }}><Confirm label="Accept" sure="Bands may then be formed with it." color={C.green} onYes={() => accept(t.id)} /></div>}
            </div>
          ))}
        </div>
      )}

      {tab === 'chemistry' && (
        <div>
          <div style={{ fontSize: 12, color: C.dim, marginBottom: 6 }}>Pairs of agents and how their rated gigs together went against solo work (mean lift).</div>
          {chem.length ? chem.map(p => (
            <div key={`${p.a}-${p.b}`} style={{ display: 'flex', gap: 8, fontSize: 12, borderTop: `1px solid ${C.border}`, padding: '5px 0' }}>
              <span style={{ flex: 1 }}>{p.a} + {p.b}</span>
              <span style={{ color: C.dim }}>{p.gigs} gig{p.gigs === 1 ? '' : 's'}</span>
              <span style={{ color: liftColor(p.mean_lift), minWidth: 70, textAlign: 'right' }}>lift {num(p.mean_lift)}</span>
            </div>
          )) : <div style={{ color: C.dim, fontSize: 12 }}>No rated gigs yet: chemistry appears after bands play goals.</div>}
        </div>
      )}
    </div>
  );
}
