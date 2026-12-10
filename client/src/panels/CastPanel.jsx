import React, { useCallback, useEffect, useState } from 'react';

/**
 * The Cast: Chandra's agents as named people. People, the names waiting for approval, near-duplicate merges,
 * voices waiting for a pick, and each person's log. Every button that changes something asks first.
 * Server: server/cast/ (routes.js).
 */
const box = { width: '100%', background: '#111', border: '1px solid #333', borderRadius: 6, padding: '6px 8px', color: '#e0e0e8', fontSize: 12.5, boxSizing: 'border-box' };
const btn = (on = false, tone = '#3b82f6') => ({ background: on ? `${tone}22` : 'transparent', border: `1px solid ${on ? tone : '#333'}`, borderRadius: 6, padding: '5px 12px', color: on ? '#f9a8d4' : '#bbb', fontSize: 12.5, cursor: 'pointer' });
const card = { background: '#14141a', border: '1px solid #2a2a33', borderRadius: 8, padding: 12, marginBottom: 10 };
const json = async (url, opts) => { const r = await fetch(url, opts); const d = await r.json().catch(() => ({})); if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`); return d; };
const post = (url, body) => json(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const when = t => (t ? new Date(t).toLocaleString() : '—');
const STATUS_COLOR = { proposed: '#fbbf24', named: '#60a5fa', building: '#a78bfa', ready: '#34d399', merged: '#888', left_out: '#666' };
const LIST_FIELDS = new Set(['skills', 'interests']);
const EDIT_FIELDS = ['name', 'profession', 'age', 'presentation', 'temperament', 'interests'];
const waitingVoice = e => e.status === 'building' && Array.isArray(e.components?.voice?.candidates) && e.components.voice.candidates.length > 0 && !e.components.voice.profileId;
const tick = (ok, label) => <span style={{ fontSize: 11.5, color: ok ? '#34d399' : '#555', marginRight: 10 }}>{ok ? '✔' : '○'} {label}</span>;
const PERSONA_FIELDS = [['name', 'Name'], ['age', 'Age'], ['genius', 'Genius'], ['origin', 'Origin'], ['voice', 'Voice'], ['secret', 'Secret'], ['contradiction', 'Contradiction'], ['leak', 'Leak']];
const BLANK_PERSONA = { name: '', archetype: 'Architect', age: '', genius: '', origin: '', voice: '', secret: '', contradiction: '', leak: '', look: {} };
// what the builder draws from (a persona without a look stops at the builder's first step)
const LOOK_FIELDS = [['presentation', 'Woman / man / other'], ['build', 'Build'], ['skin', 'Skin'], ['face', 'Face'], ['hair', 'Hair'], ['facial_hair', 'Facial hair'], ['marks', 'Marks'], ['outfit', 'Outfit'], ['accessories', 'Accessories'], ['manner', 'Manner']];
const show = v => (Array.isArray(v) ? v.join(', ') : v == null ? '' : String(v));

export default function CastPanel() {
  const [tab, setTab] = useState('people');
  const [people, setPeople] = useState(null);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [edits, setEdits] = useState({});
  const [picked, setPicked] = useState({});
  const [merges, setMerges] = useState(null);
  const [naming, setNaming] = useState(null);
  const [logFor, setLogFor] = useState('');
  const [log, setLog] = useState(null);
  const [builder, setBuilder] = useState(null);
  const [colab, setColab] = useState(null);
  const [exported, setExported] = useState(null);
  const [importing, setImporting] = useState({});
  const [persona, setPersona] = useState(BLANK_PERSONA);
  const [forge, setForge] = useState({ archetypes: [], examples: [] });
  useEffect(() => { if (tab === 'persona') json('/api/cast/persona/examples').then(setForge).catch(e => console.error(`[cast panel] persona examples: ${e.message}`)); }, [tab]);
  // In-panel confirm: window.confirm is blocked silently in some browser panes (the Claude app's), which made every
  // changing button look dead (Vaughn, 2026-12-06). askFirst shows the question here and resolves on Confirm/Cancel.
  const [ask, setAsk] = useState(null);
  const askFirst = text => new Promise(resolve => setAsk({ text, resolve }));
  const answer = yes => { if (ask) ask.resolve(yes); setAsk(null); };
  const say = (text, bad = false) => setMsg({ text, bad });

  const load = useCallback(() => Promise.all([
    json('/api/cast').then(d => setPeople(d.entities || [])),
    json('/api/cast/builder').then(setBuilder).catch(e => { console.error(`[cast panel] builder: ${e.message}`); setBuilder(null); }),
  ]).catch(e => say(e.message, true)), []);
  useEffect(() => { load(); }, [load]);
  const loadColab = useCallback(() => json('/api/cast/colab').then(setColab).catch(e => { setColab({ error: e.message }); }), []);
  useEffect(() => { if (tab === 'colab') loadColab(); }, [tab, loadColab]);
  useEffect(() => {
    if (tab !== 'merges' || merges) return;
    json('/api/cast/merges').then(d => setMerges(d.groups || [])).catch(e => { setMerges([]); say(e.message, true); });
  }, [tab, merges]);
  const loadLog = useCallback(id => { if (!id) { setLog(null); return; } json(`/api/cast/${encodeURIComponent(id)}/log?limit=200`).then(d => setLog(d.log || [])).catch(e => say(e.message, true)); }, []);
  useEffect(() => { if (tab === 'log') loadLog(logFor); }, [tab, logFor, loadLog]);
  useEffect(() => {
    if (!naming || naming.status !== 'running') return undefined;
    const t = setInterval(() => json(`/api/cast/naming/${naming.id}`).then(j => { setNaming(j); if (j.status !== 'running') load(); }).catch(e => console.error(`[cast panel] naming poll: ${e.message}`)), 3000);
    return () => clearInterval(t);
  }, [naming, load]);

  const act = async (fn, done) => { setBusy(true); setMsg(null); try { const r = await fn(); done && say(done(r)); await load(); return r; } catch (e) { say(e.message, true); return null; } finally { setBusy(false); } };
  const randomPersona = () => { if (forge.examples.length) { const ex = forge.examples[Math.floor(Math.random() * forge.examples.length)]; setPersona({ ...BLANK_PERSONA, ...ex, look: { ...(ex.look || {}) } }); } };
  const [replacePersona, setReplacePersona] = useState(false);
  const savePersona = () => act(() => {
    const look = Object.fromEntries(Object.entries(persona.look || {}).filter(([, v]) => String(v).trim() !== ''));
    const body = Object.fromEntries(Object.entries(persona).filter(([k, v]) => k !== 'look' && v !== ''));
    return post('/api/cast/persona', { ...body, ...(Object.keys(look).length ? { look } : {}), ...(replacePersona ? { replace: true } : {}) });
  }, r => `${r.name} is in the Cast, named. Build them from the People tab.`).then(r => { if (r) setPersona(BLANK_PERSONA); });
  const openLog = id => { setLogFor(id); setTab('log'); };

  if (!people) return <div style={{ padding: 20, color: '#888' }}>Reading the Cast…</div>;
  const proposed = people.filter(e => e.status === 'proposed');
  const voices = people.filter(waitingVoice);
  const count = s => people.filter(e => e.status === s).length;
  const edited = (e, k) => (edits[e.id]?.[k] !== undefined ? edits[e.id][k] : show(e.components?.identity?.[k]));
  const setEdit = (id, k, v) => setEdits(x => ({ ...x, [id]: { ...(x[id] || {}), [k]: v } }));

  const approveSelected = async () => {
    const ids = proposed.filter(e => picked[e.id]).map(e => e.id);
    if (!ids.length) { say('Tick at least one person to approve.', true); return; }
    const names = ids.map(id => edited(proposed.find(e => e.id === id), 'name')).join(', ');
    if (!await askFirst(`Approve ${ids.length} name(s): ${names}? They become named and can be built.`)) return;
    const items = ids.map(id => ({ id, edits: Object.fromEntries(Object.entries(edits[id] || {}).filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, LIST_FIELDS.has(k) ? String(v).split(',').map(s => s.trim()).filter(Boolean) : v])) }));
    act(() => post('/api/cast/approve', { items }), r => `${r.named} named${r.refused.length ? `; refused: ${r.refused.map(x => `${x.id} (${x.reason})`).join(', ')}` : ''}.`)
      .then(r => { if (r) { setPicked({}); setEdits({}); } });
  };
  const leave = async e => { if (await askFirst(`Leave ${e.name} out of the Cast? Their agent keeps working; they are just not a person.`)) act(() => post(`/api/cast/${encodeURIComponent(e.id)}/leave-out`), () => `${e.name} left out.`); };
  const startNaming = async () => {
    if (!await askFirst('Start naming? Each agent without a person drafts its own name and identity with the local model (one model call or more per agent). Nothing is approved without you.')) return;
    act(() => post('/api/cast/naming'), r => { setNaming({ id: r.jobId, status: 'running', done: 0, total: '?' }); return r.already ? 'A naming job is already running; following it.' : 'Naming started.'; });
  };
  const applyMerge = async g => {
    const hand = (g.handWritten || []).filter(id => g.merge.includes(id));
    const warn = hand.length ? `

${hand.join(', ')} ${hand.length > 1 ? 'are' : 'is'} HAND-WRITTEN and would be retired too.` : '';
    if (!await askFirst(`Merge ${g.merge.join(', ')} into ${g.keep}? The others are retired (reversibly) and their memories copied to ${g.keep}.${warn}`)) return;
    act(() => post('/api/cast/merges/apply', { groups: [{ keep: g.keep, merge: g.merge, similarity: g.similarity }], ...(hand.length ? { allowHandWritten: true } : {}) }), () => `Merged into ${g.keep}.`).then(r => { if (r) setMerges(null); });
  };
  const retryBuild = async (e, acceptFace = false) => {
    const f = e.lastBuild || {};
    const q = acceptFace
      ? `Accept that ${e.name} looks like another person (${f.why}) and build on?`
      : `Build ${e.name} again? The last build stopped at "${f.step}": ${f.why}`;
    if (await askFirst(q)) act(() => post(`/api/cast/${encodeURIComponent(e.id)}/build`, acceptFace ? { acceptFace: true } : {}), () => `${e.name}: build started again.`);
  };
  const exportPerson = async e => { if (await askFirst(`Export ${e.name}? Their record and files are copied into a folder on this machine.`)) act(() => post(`/api/cast/${encodeURIComponent(e.id)}/export`), r => `Exported ${e.name} to ${r.dir} (${r.files.length} file${r.files.length === 1 ? '' : 's'}).`); };
  const undoMerge = async (e, agentId) => { if (await askFirst(`Undo merging ${agentId} into ${e.name}? It is restored and its copied memories removed.`)) act(() => post(`/api/cast/${encodeURIComponent(e.id)}/undo-merge`, { agentId }), r => `${r.restored} restored; ${r.memoriesRemoved} copied memories removed.`); };
  const chooseVoice = async (e, k) => { if (await askFirst(`Choose voice ${k} for ${e.name}? It is saved as their voice in VoiceStudio.`)) act(() => post(`/api/cast/${encodeURIComponent(e.id)}/voice/choose`, { k }), r => `${e.name}'s voice is ${r.name}.`); };

  return (
    <div style={{ padding: 20, color: '#e0e0e8' }}>
      <h2 style={{ fontSize: 19, fontWeight: 700, color: '#f472b6', margin: '0 0 4px' }}>The Cast</h2>
      <p style={{ fontSize: 12, color: '#777', margin: '0 0 12px' }}>
        {count('ready')} ready · {count('building')} building · {count('named')} named · {count('proposed')} proposed · {count('merged') + count('left_out')} out — every name is yours to approve.
      </p>

      <div style={{ display: 'flex', gap: 6, marginBottom: 12, flexWrap: 'wrap' }}>
        {[['people', 'People'], ['approve', `Approve names (${proposed.length})`], ['merges', 'Merges'], ['voices', `Voices (${voices.length})`], ['persona', 'New persona'], ['colab', 'Likeness (Colab)'], ['log', 'Log']].map(([t, l]) =>
          <button key={t} data-tab={t} style={btn(tab === t, '#ec4899')} onClick={() => { setTab(t); setMsg(null); }}>{l}</button>)}
        <button style={btn()} onClick={() => { load(); setMerges(null); }} disabled={busy}>Refresh</button>
      </div>
      {builder && <div data-builder style={{ fontSize: 11.5, color: '#888', marginBottom: 8 }}>
        Builder {builder.running ? (builder.busy ? 'building now' : 'on') : 'off'} · {builder.buildsTonight} build{builder.buildsTonight === 1 ? '' : 's'} tonight{builder.perNight != null ? ` of ${builder.perNight}` : ''} · next: {builder.next ? builder.next.name : 'nobody'}
        {builder.perNight != null && builder.buildsTonight >= builder.perNight && <span data-cap-reached style={{ color: '#fbbf24' }}> · tonight's build limit is reached, so people waiting stay waiting until the next night</span>}
      </div>}
      {ask && <div data-ask style={{ border: '1px solid #ec4899', borderRadius: 8, padding: 10, marginBottom: 10, background: '#1a0f16' }}>
        <div style={{ fontSize: 13, color: '#eee', whiteSpace: 'pre-wrap', marginBottom: 8 }}>{ask.text}</div>
        <button data-confirm style={btn(true, '#ec4899')} onClick={() => answer(true)}>Confirm</button>{' '}
        <button data-cancel style={btn()} onClick={() => answer(false)}>Cancel</button>
      </div>}
      {msg && <div data-msg style={{ fontSize: 12.5, color: msg.bad ? '#f87171' : '#86efac', marginBottom: 10 }}>{msg.text}</div>}

      {tab === 'people' && (people.length ? people.map(e => {
        const c = e.components || {}, id = c.identity || {};
        return (
          <div key={e.id} style={card} data-person={e.id}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <div><b style={{ fontSize: 14 }}>{e.name}</b> <span style={{ color: '#999', fontSize: 12 }}>{id.profession || ''}</span>{id.canon && <span data-canon title="Persona Forge 2 canon: protected from replace" style={{ marginLeft: 8, fontSize: 10.5, color: '#f9a8d4', border: '1px solid #9d174d', borderRadius: 8, padding: '0 6px' }}>canon</span>}</div>
              <span data-status style={{ fontSize: 11.5, color: STATUS_COLOR[e.status] || '#aaa', border: `1px solid ${STATUS_COLOR[e.status] || '#444'}`, borderRadius: 10, padding: '1px 8px' }}>{waitingVoice(e) ? 'waiting for voice' : e.status.replace('_', ' ')}</span>
            </div>
            <div style={{ fontSize: 11.5, color: '#777', margin: '4px 0' }}>agent {e.agentId || '—'} · {e.id}</div>
            {id.traits && (
              <div data-traits style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '2px 12px', margin: '4px 0 6px' }}>
                {['rigor', 'empathy', 'chaos', 'taste', 'speed', 'skepticism'].filter(k => typeof id.traits[k] === 'number').map(k => (
                  <div key={k} data-trait={k} style={{ fontSize: 11, color: '#999' }} title={`${k} ${id.traits[k]} of 100`}>
                    {k} <span style={{ color: '#ddd' }}>{id.traits[k]}</span>
                    <div style={{ height: 3, background: '#2a2a2a', borderRadius: 2, marginTop: 1 }}><div style={{ width: `${Math.max(0, Math.min(100, id.traits[k]))}%`, height: 3, background: '#ec4899', borderRadius: 2 }} /></div>
                  </div>))}
              </div>)}
            <div>{tick(!!c.look?.faces, 'face')}{tick(!!c.voice?.profileId, 'voice')}{tick(!!c.body?.rig, 'body')}<span style={{ fontSize: 11.5, color: '#888' }}>last study: {when(c.mind?.last_study)}</span></div>
            {Array.isArray(c.merge?.merged) && c.merge.merged.length > 0 && (
              <div style={{ fontSize: 11.5, color: '#999', marginTop: 6 }}>Merged in: {c.merge.merged.map(m => <span key={m.agentId} style={{ marginRight: 8 }}>{m.name || m.agentId} <button style={{ ...btn(), padding: '1px 6px', fontSize: 11 }} disabled={busy} onClick={() => undoMerge(e, m.agentId)}>undo</button></span>)}</div>
            )}
            {e.lastBuild && (
              <div data-build-failed style={{ fontSize: 12, color: '#f87171', marginTop: 6 }}>
                Build stopped at {e.lastBuild.step || '—'}: {e.lastBuild.why}
                {e.lastBuild.retry === false && <> <button style={{ ...btn(), padding: '1px 8px', fontSize: 11.5 }} disabled={busy} data-retry onClick={() => retryBuild(e)}>Retry build</button></>}
                {e.lastBuild.step === 'faces' && e.lastBuild.clash && <> <button style={{ ...btn(), padding: '1px 8px', fontSize: 11.5 }} disabled={busy} data-accept-face onClick={() => retryBuild(e, true)}>Accept face</button></>}
              </div>)}
            <div style={{ marginTop: 8, display: 'flex', gap: 6 }}>
              <button style={btn()} onClick={() => openLog(e.id)}>Log</button>
              <button style={btn()} disabled={busy} data-export onClick={() => exportPerson(e)}>Export</button>
              <a data-mender href={`/api/cast/${encodeURIComponent(e.id)}/mender-profile`} target="_blank" rel="noopener noreferrer" style={{ ...btn(), textDecoration: 'none' }}>Mender profile</a>
              <a data-modelfile href={`/api/cast/${encodeURIComponent(e.id)}/modelfile`} download style={{ ...btn(), textDecoration: 'none' }}>Download Modelfile</a>
              <a href={`/api/cast/${encodeURIComponent(e.id)}`} target="_blank" rel="noopener noreferrer" style={{ ...btn(), textDecoration: 'none' }}>All data</a>
            </div>
          </div>);
      }) : <div style={{ color: '#888', fontSize: 13 }}>Nobody yet. Start naming under "Approve names".</div>)}

      {tab === 'approve' && (
        <div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 10 }}>
            <button style={btn()} data-select-all disabled={busy || !proposed.length} onClick={() => setPicked(Object.fromEntries(proposed.map(e => [e.id, true])))}>Select all</button>{' '}
            <button style={btn(true, '#ec4899')} data-approve disabled={busy || !proposed.length} onClick={approveSelected}>Approve selected</button>
            <button style={btn()} disabled={busy || naming?.status === 'running'} onClick={startNaming}>Start naming</button>
            {naming && <span style={{ fontSize: 12, color: '#aaa' }}>naming {naming.status}: {naming.done}/{naming.total}{naming.error ? ` — ${naming.error}` : ''}</span>}
          </div>
          {!proposed.length && <div style={{ color: '#888', fontSize: 13 }}>No names waiting.</div>}
          {proposed.map(e => (
            <div key={e.id} style={card} data-proposed={e.id}>
              <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, marginBottom: 6 }}>
                <input type="checkbox" checked={!!picked[e.id]} disabled={!e.components?.identity} onChange={ev => setPicked(p => ({ ...p, [e.id]: ev.target.checked }))} />
                <b>{e.name}</b><span style={{ color: '#777', fontSize: 11.5 }}>agent {e.agentId || '—'}</span>
              </label>
              {!e.components?.identity && <div style={{ fontSize: 12, color: '#fbbf24' }}>No identity drafted yet — nothing to approve.</div>}
              {e.problems?.length > 0 && <div style={{ fontSize: 12, color: '#f87171', marginBottom: 6 }}>Last draft failed: {e.problems.join('; ')}</div>}
              {e.components?.identity && (
                <div style={{ display: 'grid', gridTemplateColumns: '110px 1fr', gap: 6, alignItems: 'center' }}>
                  {EDIT_FIELDS.map(k => (
                    <React.Fragment key={k}>
                      <span style={{ fontSize: 12, color: '#999' }}>{k}</span>
                      <input style={box} name={k} value={edited(e, k)} onChange={ev => setEdit(e.id, k, ev.target.value)} />
                    </React.Fragment>))}
                  {e.components.identity.history && <><span style={{ fontSize: 12, color: '#999' }}>history</span><span style={{ fontSize: 12, color: '#bbb' }}>{show(e.components.identity.history)}</span></>}
                </div>)}
              <div style={{ marginTop: 8 }}><button style={btn()} disabled={busy} onClick={() => leave(e)}>Leave out</button></div>
            </div>))}
        </div>)}

      {tab === 'persona' && (
        <div data-persona-form style={card}>
          <div style={{ fontSize: 12, color: '#999', marginBottom: 8 }}>A Persona Forge persona becomes a named person in the Cast, ready to build (look, voice, body).</div>
          <div style={{ display: 'grid', gridTemplateColumns: '110px 1fr', gap: 6, alignItems: 'center' }}>
            <span style={{ fontSize: 12, color: '#999' }}>Archetype</span>
            <select style={box} name="archetype" value={persona.archetype} onChange={ev => setPersona(p => ({ ...p, archetype: ev.target.value }))}>
              {(forge.archetypes.length ? forge.archetypes : [persona.archetype]).map(a => <option key={a} value={a}>{a}</option>)}
            </select>
            {PERSONA_FIELDS.map(([k, label]) => (
              <React.Fragment key={k}>
                <span style={{ fontSize: 12, color: '#999' }}>{label}</span>
                <input style={box} name={k} maxLength={k === 'name' ? 80 : 600} value={persona[k]} onChange={ev => setPersona(p => ({ ...p, [k]: ev.target.value }))} />
              </React.Fragment>))}
          </div>
          <div style={{ fontSize: 12, color: '#999', margin: '12px 0 6px' }}>Look: what the builder draws from</div>
          <div data-persona-look style={{ display: 'grid', gridTemplateColumns: '110px 1fr', gap: 6, alignItems: 'center' }}>
            {LOOK_FIELDS.map(([k, label]) => (
              <React.Fragment key={k}>
                <span style={{ fontSize: 12, color: '#999' }}>{label}</span>
                <input style={box} name={`look.${k}`} maxLength={300} value={persona.look?.[k] || ''} onChange={ev => setPersona(p => ({ ...p, look: { ...(p.look || {}), [k]: ev.target.value } }))} />
              </React.Fragment>))}
          </div>
          <label style={{ display: 'block', fontSize: 12, color: '#999', marginTop: 8 }}>
            <input type="checkbox" checked={replacePersona} onChange={ev => setReplacePersona(ev.target.checked)} /> Update this name if it is already in the Cast and not built yet
          </label>
          <div style={{ marginTop: 10, display: 'flex', gap: 6 }}>
            <button style={btn()} data-random disabled={busy || !forge.examples.length} onClick={randomPersona}>Random example</button>
            <button style={btn(true, '#ec4899')} data-save-persona disabled={busy || persona.name.trim().length < 2} onClick={savePersona}>Save</button>
          </div>
        </div>)}

      {tab === 'merges' && (
        <div>
          {merges == null && <div style={{ color: '#888', fontSize: 13 }}>Comparing agents (uses the local embedding model)…</div>}
          {merges && !merges.length && <div style={{ color: '#888', fontSize: 13 }}>No near-duplicate agents found.</div>}
          {merges && merges.map(g => (
            <div key={g.keep} style={card}>
              <div style={{ fontSize: 13 }}>Keep <b>{g.keep}</b>{(g.handWritten || []).includes(g.keep) && <span data-hand style={{ color: '#fbbf24', fontSize: 11 }}> (hand-written)</span>}; merge {g.merge.map((id, i) => <span key={id}>{i ? ', ' : ''}{id}{(g.handWritten || []).includes(id) && <span data-hand style={{ color: '#f87171', fontSize: 11 }}> (hand-written)</span>}</span>)}</div>
              <div style={{ fontSize: 11.5, color: '#888', margin: '4px 0 8px' }}>weakest similarity {Number(g.similarity).toFixed(3)}</div>
              <button style={btn(true, '#ec4899')} disabled={busy} onClick={() => applyMerge(g)}>Apply</button>
            </div>))}
        </div>)}

      {tab === 'voices' && (
        <div>
          {!voices.length && <div style={{ color: '#888', fontSize: 13 }}>Nobody is waiting for a voice.</div>}
          {voices.map(e => (
            <div key={e.id} style={card}>
              <b>{e.name}</b> <span style={{ color: '#999', fontSize: 12 }}>{e.components?.identity?.profession || ''}</span>
              {e.components.voice.candidates.map(c => (
                <div key={c.k} style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
                  <span style={{ fontSize: 12, width: 70 }}>Voice {c.k}</span>
                  <audio controls preload="none" src={`/api/cast/${encodeURIComponent(e.id)}/voice/candidates/${c.k}/audio`} style={{ height: 30 }} />
                  <button style={btn(true, '#ec4899')} disabled={busy} onClick={() => chooseVoice(e, c.k)}>Choose</button>
                </div>))}
            </div>))}
        </div>)}

      {tab === 'colab' && (
        <div data-colab>
          <p style={{ fontSize: 12, color: '#888', margin: '0 0 10px', lineHeight: 1.5 }}>
            With likeness set to Colab, a person's pictures wait here for a batch. Export a batch, run its notebook in Google Colab (<code>scripts/colab/chandra-cast-lora.ipynb</code>), unzip the results back into the batch folder, then import. Each file's hash is checked on import.
          </p>
          {!colab && <div style={{ color: '#888', fontSize: 13 }}>Reading Colab status…</div>}
          {colab?.error && <div style={{ color: '#f87171', fontSize: 13 }}>{colab.error}</div>}
          {colab && !colab.error && (<>
            <div style={{ fontSize: 12.5, color: '#bbb', marginBottom: 8 }}>
              Colab likeness is <b style={{ color: colab.on ? '#34d399' : '#f87171' }}>{colab.on ? 'on' : 'off'}</b>{colab.on ? '' : ' (set CAST_LIKENESS=colab in .env; people then train locally)'} · folder <code>{colab.folder}</code>
            </div>
            <div style={card}>
              <b style={{ fontSize: 13 }}>Waiting for a likeness ({(colab.waiting || []).length})</b>
              {!(colab.waiting || []).length && <div style={{ fontSize: 12.5, color: '#888', marginTop: 4 }}>Nobody is waiting.</div>}
              {(colab.waiting || []).map(p => <div key={p.id} style={{ fontSize: 12.5, color: '#ddd', marginTop: 4 }}>{p.name} <span style={{ color: '#666' }}>{p.id}</span></div>)}
              <div style={{ marginTop: 8 }}>
                <button data-colab-export style={btn(true, '#ec4899')} disabled={busy || !(colab.waiting || []).length} onClick={async () => {
                  if (!await askFirst(`Export a batch for ${(colab.waiting || []).length} person(s)? Their pictures and captions are copied into a new folder and zip in ${colab.folder}. Nothing leaves this machine until you upload the zip to Colab yourself.`)) return;
                  const r = await act(() => post('/api/cast/colab/export', { max: 20 }), x => x.zip ? `Batch exported: ${x.people.length} person(s), ${x.files} files.` : (x.note || 'Nothing to export.'));
                  if (r) { setExported(r); loadColab(); }
                }}>Export batch…</button>
              </div>
              {exported?.zip && (
                <div data-exported style={{ fontSize: 12, color: '#bbb', marginTop: 10, lineHeight: 1.6, wordBreak: 'break-all' }}>
                  Zip: <code>{exported.zip}</code><br />SHA-256: <code>{exported.zipSha256}</code><br />Folder: <code>{exported.dir}</code>
                </div>)}
            </div>
            <div style={card}>
              <b style={{ fontSize: 13 }}>Batches ({(colab.batches || []).length})</b>
              {!(colab.batches || []).length && <div style={{ fontSize: 12.5, color: '#888', marginTop: 4 }}>No batches yet. Export one above.</div>}
              {(colab.batches || []).map(b => (
                <div key={b.batch} data-batch={b.batch} style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8, fontSize: 12.5 }}>
                  <span style={{ flex: 1, wordBreak: 'break-all' }}>{b.batch} <span style={{ color: '#777' }}>· {when(b.at)}</span></span>
                  <span style={{ color: b.results ? '#34d399' : '#777' }}>{b.results ? 'results found' : 'no results yet'}</span>
                  <button data-colab-import style={btn(b.results, '#ec4899')} disabled={busy || !b.results} title={b.results ? '' : 'Unzip the Colab results into this batch folder first'} onClick={async () => {
                    if (!await askFirst(`Import results for ${b.batch}? Each LoRA's hash is checked, copied to the worker machine, then compared against the description-only look. A mismatch is refused and that person keeps waiting.`)) return;
                    const r = await act(() => post('/api/cast/colab/import', { batch: b.batch }), x => `Import of ${x.batch} started in the background. Refresh in a few minutes; each person's log shows the outcome.`);
                    if (r) setImporting(x => ({ ...x, [b.batch]: Date.now() }));
                  }}>Import results…</button>
                  {importing[b.batch] && <span style={{ color: '#fbbf24', fontSize: 11.5 }}>started {when(importing[b.batch])}</span>}
                </div>))}
              <div style={{ marginTop: 10 }}><button style={btn()} disabled={busy} onClick={loadColab}>Refresh</button></div>
            </div>
          </>)}
        </div>)}

      {tab === 'log' && (
        <div>
          <select style={{ ...box, marginBottom: 10 }} value={logFor} onChange={ev => setLogFor(ev.target.value)}>
            <option value="">Choose a person…</option>
            {people.map(e => <option key={e.id} value={e.id}>{e.name} ({e.status})</option>)}
          </select>
          {log && !log.length && <div style={{ color: '#888', fontSize: 13 }}>Nothing logged.</div>}
          {log && log.map(l => (
            <div key={l.id} data-log-row style={{ fontSize: 12, borderBottom: '1px solid #222', padding: '5px 0', display: 'grid', gridTemplateColumns: '150px 110px 1fr', gap: 8 }}>
              <span style={{ color: '#777' }}>{when(l.at)}</span>
              <span style={{ color: '#f9a8d4' }}>{l.action}{l.component ? ` · ${l.component}` : ''}</span>
              <span style={{ color: '#bbb', wordBreak: 'break-word' }}>{l.detail || ''}</span>
            </div>))}
        </div>)}
    </div>
  );
}
