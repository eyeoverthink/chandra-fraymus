import React, { useState, useEffect, useCallback } from 'react';

// Distribution is an OUTBOX (2026-12-06). Chandra writes one draft per platform with the local model; you read it,
// copy it, open the site in your own logged-in Social window and post it yourself, then mark it posted. Nothing here
// posts by itself, and a row only says "posted" after you mark it.

async function json(url, opts) {
  const r = await fetch(url, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `${url} answered ${r.status}`);
  return d;
}
const post = (url, body) => json(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const when = ms => (ms ? new Date(ms).toLocaleString() : '');

const STATUS_COLOR = { draft: '#f59e0b', posted: '#22c55e', discarded: '#666', not_sent: '#ef4444', scheduled: '#8b5cf6', due: '#ec4899', drafted: '#22c55e', cancelled: '#666' };
const STATUS_WORD = { draft: 'draft — not posted', posted: 'posted (marked by you)', discarded: 'discarded', not_sent: 'never sent', scheduled: 'scheduled', due: 'due now', drafted: 'drafts ready', cancelled: 'cancelled' };

export default function DistributionPanel({ wsEvent }) {
  const [tab, setTab] = useState('write');
  const [platforms, setPlatforms] = useState([]);
  const [social, setSocial] = useState(null);
  const [stats, setStats] = useState(null);
  const [drafts, setDrafts] = useState([]);
  const [filter, setFilter] = useState('draft');
  const [calendar, setCalendar] = useState([]);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(null);
  // write form
  const [topic, setTopic] = useState('');
  const [content, setContent] = useState('');
  const [chosen, setChosen] = useState([]);
  const [file, setFile] = useState(null);
  const [shelfQ, setShelfQ] = useState('');
  const [shelf, setShelf] = useState(null);
  // outbox row state
  const [links, setLinks] = useState({});
  const [editing, setEditing] = useState({});
  // calendar form
  const [schedTopic, setSchedTopic] = useState('');
  const [schedContent, setSchedContent] = useState('');
  const [schedChosen, setSchedChosen] = useState([]);
  const [schedTime, setSchedTime] = useState('');

  // in-panel confirm (window.confirm is blocked in the app's browser pane)
  const askFirst = text => new Promise(resolve => setAsk({ text, resolve }));
  const answer = yes => { if (ask) ask.resolve(yes); setAsk(null); };
  const say = (text, bad = false) => setMsg({ text, bad });

  const loadAll = useCallback(async () => {
    const errs = [];
    await Promise.all([
      json('/api/distribution/platforms').then(d => setPlatforms(d.platforms || [])).catch(e => errs.push(`platforms: ${e.message}`)),
      json('/api/distribution/stats').then(setStats).catch(e => errs.push(`stats: ${e.message}`)),
      json(`/api/distribution/outbox?limit=200${filter !== 'all' ? `&status=${filter}` : ''}`).then(d => setDrafts(d.drafts || [])).catch(e => errs.push(`outbox: ${e.message}`)),
      json('/api/distribution/calendar').then(d => setCalendar(d.entries || [])).catch(e => errs.push(`calendar: ${e.message}`)),
      json('/api/social/status').then(setSocial).catch(e => { setSocial(null); console.error(`[distribution panel] social status: ${e.message}`); }),
    ]);
    if (errs.length) say(errs.join(' · '), true);
  }, [filter]);

  useEffect(() => { loadAll(); }, [loadAll]);
  useEffect(() => { if (wsEvent?.type === 'distribution' || wsEvent?.type === 'calendar') loadAll(); }, [wsEvent, loadAll]);
  useEffect(() => { const t = setInterval(loadAll, 30_000); return () => clearInterval(t); }, [loadAll]);

  const loginOf = id => social?.sites?.find(s => s.id === id)?.loggedIn;
  const loginText = id => {
    const p = platforms.find(x => x.id === id);
    if (!p?.social) return 'paste into your podcast host';
    if (!social) return 'Social window status unknown';
    if (!social.running) return 'open the Social window to see login';
    const l = loginOf(id);
    return l === true ? 'logged in' : l === false ? 'not logged in' : 'login cannot be read';
  };
  const dot = id => { const l = loginOf(id); return l === true ? '#22c55e' : l === false ? '#ef4444' : '#555'; };

  const searchShelf = async () => {
    try { const d = await json(`/api/hermes/artifacts?limit=12${shelfQ.trim() ? `&q=${encodeURIComponent(shelfQ.trim())}` : ''}`); setShelf(d.artifacts || []); }
    catch (e) { say(`shelf: ${e.message}`, true); }
  };

  const writeDrafts = async () => {
    if (busy || !(topic.trim() || content.trim()) || !chosen.length) return;
    setBusy(true); say(`Writing ${chosen.length} draft(s) with the local model… this can take a minute per platform.`);
    try {
      const d = await post('/api/distribution/drafts', { topic: topic.trim(), content: content.trim(), platforms: chosen, file });
      const failed = d.failed?.length ? ` ${d.failed.length} could not be written: ${d.failed.map(f => `${f.platform} (${f.error})`).join('; ')}.` : '';
      say(`${d.drafts.length} draft(s) are in the outbox. Nothing was posted.${failed}`, !!d.failed?.length);
      setFilter('draft'); setTab('outbox'); loadAll();
    } catch (e) { say(e.message, true); }
    finally { setBusy(false); }
  };

  const copy = async d => {
    const text = [d.title, d.draft_text].filter(Boolean).join('\n\n');
    try { await navigator.clipboard.writeText(text); say(`Copied the ${d.platformName} draft.`); }
    catch (e) { say(`Could not copy (${e.message}) — select the text and copy it by hand.`, true); }
  };
  const openSite = async d => {
    try { await post('/api/social/open', { site: d.platform }); say(`Opened ${d.platformName} in your Social window. Post it there yourself, then come back and mark it posted.`); }
    catch (e) { say(`Could not open ${d.platformName}: ${e.message}`, true); }
  };
  const markPosted = async d => {
    const url = (links[d.id] || '').trim();
    if (!await askFirst(`Mark this ${d.platformName} draft as posted${url ? ` at ${url}` : ''}?\nOnly do this after you have posted it yourself — Chandra does not post.`)) return;
    try { await post(`/api/distribution/drafts/${d.id}/posted`, { url: url || null }); say(`Marked posted on ${d.platformName}.`); loadAll(); }
    catch (e) { say(e.message, true); }
  };
  const discard = async d => {
    if (!await askFirst(`Discard the ${d.platformName} draft? It stays in the history as discarded.`)) return;
    try { await post(`/api/distribution/drafts/${d.id}/discard`); loadAll(); } catch (e) { say(e.message, true); }
  };
  const saveEdit = async d => {
    try { await json(`/api/distribution/drafts/${d.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: editing[d.id] }) }); setEditing(m => { const n = { ...m }; delete n[d.id]; return n; }); loadAll(); }
    catch (e) { say(e.message, true); }
  };

  const schedule = async () => {
    if (busy || !schedTopic.trim() || !schedTime || !schedChosen.length) return;
    const at = new Date(schedTime).getTime();
    if (!Number.isFinite(at)) return say('That time could not be read.', true);
    setBusy(true);
    try { await post('/api/distribution/calendar', { topic: schedTopic.trim(), content: schedContent.trim() || null, platforms: schedChosen, scheduledAt: at }); setSchedTopic(''); setSchedContent(''); setSchedTime(''); say('Scheduled. When it is due, its drafts appear in the outbox — nothing is posted.'); loadAll(); }
    catch (e) { say(e.message, true); }
    finally { setBusy(false); }
  };
  const draftNow = async e => {
    setBusy(true); say(`Writing drafts for “${e.topic}”…`);
    try { const d = await post(`/api/distribution/calendar/${e.id}/draft`); say(`${d.drafts.length} draft(s) written${d.failed?.length ? `, ${d.failed.length} failed` : ''}. Nothing was posted.`, !!d.failed?.length); loadAll(); }
    catch (err) { say(err.message, true); }
    finally { setBusy(false); }
  };
  const cancelEntry = async e => {
    if (!await askFirst(`Cancel the scheduled entry “${e.topic}”?`)) return;
    try { await json(`/api/distribution/calendar/${e.id}`, { method: 'DELETE' }); loadAll(); } catch (err) { say(err.message, true); }
  };

  const toggle = (list, set, id) => set(list.includes(id) ? list.filter(p => p !== id) : [...list, id]);

  const s = {
    container: { padding: 20, height: '100%', overflowY: 'auto', color: '#e0e0e8' },
    tabs: { display: 'flex', gap: 4, marginBottom: 14, borderBottom: '1px solid #222' },
    tab: active => ({ padding: '8px 16px', cursor: 'pointer', fontSize: 12, fontWeight: 600, background: 'transparent', border: 'none', borderBottom: active ? '2px solid #3b82f6' : '2px solid transparent', color: active ? '#3b82f6' : '#888' }),
    card: { background: '#111118', borderRadius: 10, padding: 14, border: '1px solid #222', marginBottom: 12 },
    input: { width: '100%', padding: '9px 12px', background: '#0a0a12', border: '1px solid #333', borderRadius: 8, color: '#e0e0e8', fontSize: 13, outline: 'none', boxSizing: 'border-box', fontFamily: 'inherit' },
    btn: (color, disabled) => ({ padding: '7px 14px', background: disabled ? '#333' : color, border: 'none', borderRadius: 8, color: '#fff', fontSize: 12, fontWeight: 600, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1 }),
    small: { padding: '5px 10px', background: '#1a1a2e', border: '1px solid #333', borderRadius: 6, color: '#ccc', fontSize: 11, cursor: 'pointer' },
    badge: color => ({ display: 'inline-block', padding: '2px 8px', borderRadius: 10, fontSize: 10, fontWeight: 600, background: color + '22', color }),
    label: { fontSize: 11, color: '#888', margin: '10px 0 6px', display: 'block' },
    chip: on => ({ padding: '6px 12px', borderRadius: 20, fontSize: 11, fontWeight: 600, cursor: 'pointer', background: on ? '#3b82f6' : '#1a1a2e', color: on ? '#fff' : '#aaa', border: `1px solid ${on ? '#3b82f6' : '#333'}`, display: 'inline-flex', alignItems: 'center', gap: 6 }),
    stat: { textAlign: 'center', padding: 10, background: '#0d0d14', borderRadius: 8 },
    statVal: c => ({ fontSize: 22, fontWeight: 700, color: c }),
    statLabel: { fontSize: 10, color: '#777', marginTop: 2 },
  };

  const chips = (list, set) => (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      {platforms.map(p => (
        <button key={p.id} onClick={() => toggle(list, set, p.id)} style={s.chip(list.includes(p.id))} title={`${p.name}: up to ${p.limits.text} characters · ${loginText(p.id)}`}>
          {p.social && <span style={{ width: 7, height: 7, borderRadius: 4, background: dot(p.id), display: 'inline-block' }} />}
          {p.name}
        </button>
      ))}
    </div>
  );

  return (
    <div style={s.container}>
      <div style={{ fontSize: 12, color: '#999', lineHeight: 1.5, marginBottom: 12 }}>
        <b style={{ color: '#ddd' }}>Outbox.</b> Chandra writes a draft for each platform you choose (local model, cut to each platform's limits).
        You post it yourself from your own logged-in <b>Social</b> window and then mark it posted. Nothing is posted automatically, and no API token is used.
        {social && !social.running && <span> The Social window is closed, so login dots are grey — opening a site starts it.</span>}
      </div>

      {stats && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8, marginBottom: 14 }}>
          <div style={s.stat}><div style={s.statVal('#f59e0b')}>{stats.drafts}</div><div style={s.statLabel}>Drafts waiting</div></div>
          <div style={s.stat}><div style={s.statVal('#22c55e')}>{stats.posted}</div><div style={s.statLabel}>Posted (marked by you)</div></div>
          <div style={s.stat}><div style={s.statVal('#3b82f6')}>{stats.platformsUsed}</div><div style={s.statLabel}>Platforms posted to</div></div>
          <div style={s.stat}><div style={s.statVal('#8b5cf6')}>{stats.scheduled}{stats.due ? <span style={{ fontSize: 12, color: '#ec4899' }}> +{stats.due} due</span> : null}</div><div style={s.statLabel}>Scheduled</div></div>
        </div>
      )}

      <div style={s.tabs}>
        {[['write', 'Write drafts'], ['outbox', `Outbox${stats?.drafts ? ` (${stats.drafts})` : ''}`], ['calendar', 'Calendar']].map(([id, label]) =>
          <button key={id} onClick={() => setTab(id)} style={s.tab(tab === id)}>{label}</button>)}
      </div>

      {ask && <div style={{ border: '1px solid #3b82f6', borderRadius: 8, padding: 10, marginBottom: 10, background: '#0f1422' }}>
        <div style={{ fontSize: 13, color: '#eee', whiteSpace: 'pre-wrap', marginBottom: 8 }}>{ask.text}</div>
        <button style={s.btn('#3b82f6')} onClick={() => answer(true)}>Confirm</button>{' '}
        <button style={s.small} onClick={() => answer(false)}>Cancel</button>
      </div>}
      {msg && <div style={{ fontSize: 12.5, color: msg.bad ? '#f87171' : '#86efac', marginBottom: 10, whiteSpace: 'pre-wrap' }}>{msg.text}</div>}

      {tab === 'write' && (
        <div style={s.card}>
          <label style={s.label}>Topic</label>
          <input value={topic} onChange={e => setTopic(e.target.value)} placeholder="What is the post about?" style={s.input} />
          <label style={s.label}>What you want to say (the model uses only this — it is told not to invent facts)</label>
          <textarea value={content} onChange={e => setContent(e.target.value)} placeholder="Your words, links, key points…" style={{ ...s.input, minHeight: 80, resize: 'vertical' }} />

          <label style={s.label}>Attach something from the shelf (optional — you attach the file yourself when posting)</label>
          {file ? (
            <div style={{ fontSize: 12, display: 'flex', gap: 8, alignItems: 'center' }}>
              <span style={s.badge('#06b6d4')}>{file.kind}</span> {file.title}
              <button style={s.small} onClick={() => setFile(null)}>Remove</button>
            </div>
          ) : (
            <div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input value={shelfQ} onChange={e => setShelfQ(e.target.value)} onKeyDown={e => e.key === 'Enter' && searchShelf()} placeholder="Search the shelf (films, pictures, songs…)" style={{ ...s.input, flex: 1 }} />
                <button style={s.small} onClick={searchShelf}>{shelf ? 'Search' : 'Show shelf'}</button>
              </div>
              {shelf && (shelf.length ? (
                <div style={{ maxHeight: 160, overflowY: 'auto', marginTop: 6 }}>
                  {shelf.map(a => (
                    <div key={`${a.kind}:${a.id}`} onClick={() => { setFile({ kind: a.kind, id: a.id, title: a.title, download: a.download }); setShelf(null); }}
                      style={{ fontSize: 12, padding: '5px 6px', cursor: 'pointer', borderBottom: '1px solid #1a1a2e' }}>
                      <span style={s.badge('#06b6d4')}>{a.kind}</span> {a.title}
                    </div>
                  ))}
                </div>
              ) : <div style={{ fontSize: 12, color: '#666', marginTop: 6 }}>Nothing on the shelf matches.</div>)}
            </div>
          )}

          <label style={s.label}>Platforms (dot: green logged in · red not logged in · grey unknown)</label>
          {platforms.length ? chips(chosen, setChosen) : <div style={{ fontSize: 12, color: '#666' }}>Loading platforms…</div>}
          <div style={{ marginTop: 14, display: 'flex', gap: 10, alignItems: 'center' }}>
            <button onClick={writeDrafts} disabled={busy || !(topic.trim() || content.trim()) || !chosen.length} style={s.btn('#3b82f6', busy || !(topic.trim() || content.trim()) || !chosen.length)}>
              {busy ? 'Writing…' : `Write ${chosen.length || ''} draft${chosen.length === 1 ? '' : 's'}`}
            </button>
            <span style={{ fontSize: 11, color: '#666' }}>Drafts go to the Outbox tab. Read them before posting.</span>
          </div>
        </div>
      )}

      {tab === 'outbox' && (
        <div>
          <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
            {[['draft', 'Waiting'], ['posted', 'Posted'], ['discarded', 'Discarded'], ['all', 'All']].map(([id, label]) =>
              <button key={id} onClick={() => setFilter(id)} style={{ ...s.small, background: filter === id ? '#3b82f6' : '#1a1a2e', color: filter === id ? '#fff' : '#ccc' }}>{label}</button>)}
          </div>
          {!drafts.length && <div style={{ textAlign: 'center', padding: 30, color: '#666', fontSize: 13 }}>
            {filter === 'draft' ? 'No drafts waiting. Write some in “Write drafts”, or schedule them in Calendar.' : filter === 'posted' ? 'Nothing marked posted yet. A draft becomes “posted” only when you mark it after posting it yourself.' : 'Nothing here.'}
          </div>}
          {drafts.map(d => (
            <div key={d.id} style={s.card}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>{d.platformName} <span style={{ fontSize: 11, color: '#777', fontWeight: 400 }}>· {d.content_topic}</span></div>
                <span style={s.badge(STATUS_COLOR[d.status] || '#888')}>{STATUS_WORD[d.status] || d.status}</span>
              </div>
              {d.title && <div style={{ fontSize: 12, color: '#ddd', marginTop: 8 }}><b>Title:</b> {d.title}</div>}
              {editing[d.id] != null
                ? <textarea value={editing[d.id]} onChange={e => setEditing(m => ({ ...m, [d.id]: e.target.value }))} style={{ ...s.input, minHeight: 100, marginTop: 8 }} />
                : <div style={{ fontSize: 12.5, whiteSpace: 'pre-wrap', marginTop: 8, color: '#ccc', lineHeight: 1.5 }}>{d.draft_text || <i style={{ color: '#666' }}>(no text — row from before the outbox)</i>}</div>}
              <div style={{ fontSize: 10.5, color: '#666', marginTop: 6 }}>
                {d.draft_text ? `${d.draft_text.length} characters` : ''}{d.trimmed ? ' · cut to fit the platform limit' : ''} · {d.writer || 'unknown writer'} · {when(d.created_at)}
                {d.source_file && <> · attach: {d.source_file.download ? <a href={d.source_file.download} style={{ color: '#06b6d4' }}>{d.source_file.title}</a> : d.source_file.title}</>}
              </div>
              {d.status === 'posted' && <div style={{ fontSize: 11.5, color: '#86efac', marginTop: 6 }}>Posted {when(d.published_at)}{d.published_url && <> · <a href={d.published_url} target="_blank" rel="noreferrer" style={{ color: '#86efac' }}>{d.published_url}</a></>}</div>}
              {d.status === 'not_sent' && <div style={{ fontSize: 11.5, color: '#f87171', marginTop: 6 }}>From the old distribution code, which said “queued” but never sent anything.</div>}
              {(d.status === 'draft' || d.status === 'posted') && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10, alignItems: 'center' }}>
                  <button style={s.small} onClick={() => copy(d)}>Copy text</button>
                  {d.siteUrl && <button style={s.small} onClick={() => openSite(d)} title={loginText(d.platform)}>Open {d.platformName}</button>}
                  {d.status === 'draft' && (editing[d.id] != null
                    ? <><button style={s.small} onClick={() => saveEdit(d)}>Save text</button><button style={s.small} onClick={() => setEditing(m => { const n = { ...m }; delete n[d.id]; return n; })}>Cancel edit</button></>
                    : <button style={s.small} onClick={() => setEditing(m => ({ ...m, [d.id]: d.draft_text || '' }))}>Edit</button>)}
                  <input value={links[d.id] || ''} onChange={e => setLinks(m => ({ ...m, [d.id]: e.target.value }))} placeholder="link to the post (optional)" style={{ ...s.input, width: 220, padding: '5px 8px', fontSize: 11 }} />
                  <button style={s.btn('#22c55e')} onClick={() => markPosted(d)}>{d.status === 'posted' ? 'Update link' : 'Mark posted'}</button>
                  {d.status === 'draft' && <button style={{ ...s.small, color: '#f87171' }} onClick={() => discard(d)}>Discard</button>}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {tab === 'calendar' && (
        <div>
          <div style={s.card}>
            <div style={{ fontSize: 12, color: '#999', marginBottom: 6 }}>Schedule drafts for later. When the time comes, Chandra writes the drafts and shows the entry as <b>due now</b>; you still post them yourself.</div>
            <label style={s.label}>Topic</label>
            <input value={schedTopic} onChange={e => setSchedTopic(e.target.value)} placeholder="Topic…" style={s.input} />
            <label style={s.label}>What to say (optional)</label>
            <textarea value={schedContent} onChange={e => setSchedContent(e.target.value)} style={{ ...s.input, minHeight: 50 }} />
            <label style={s.label}>Platforms</label>
            {chips(schedChosen, setSchedChosen)}
            <label style={s.label}>When</label>
            <div style={{ display: 'flex', gap: 10 }}>
              <input type="datetime-local" value={schedTime} onChange={e => setSchedTime(e.target.value)} style={{ ...s.input, width: 220 }} />
              <button onClick={schedule} disabled={busy || !schedTopic.trim() || !schedTime || !schedChosen.length} style={s.btn('#8b5cf6', busy || !schedTopic.trim() || !schedTime || !schedChosen.length)}>Schedule</button>
            </div>
          </div>
          {!calendar.length && <div style={{ textAlign: 'center', padding: 30, color: '#666', fontSize: 13 }}>Nothing scheduled.</div>}
          {calendar.map(e => (
            <div key={e.id} style={s.card}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{e.topic}</div>
                  <div style={{ fontSize: 11, color: '#888', marginTop: 2 }}>{(e.platforms || []).map(p => platforms.find(x => x.id === p)?.name || p).join(', ') || 'no platforms'} — {when(e.scheduled_at)}</div>
                  {e.note && <div style={{ fontSize: 11, color: e.status === 'due' ? '#f9a8d4' : '#888', marginTop: 4 }}>{e.note}</div>}
                </div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <span style={s.badge(STATUS_COLOR[e.status] || '#888')}>{STATUS_WORD[e.status] || e.status}</span>
                  {e.status === 'drafted' && <button style={s.small} onClick={() => { setFilter('draft'); setTab('outbox'); }}>See drafts</button>}
                  {(e.status === 'scheduled' || e.status === 'due') && <button style={s.small} disabled={busy} onClick={() => draftNow(e)}>Write drafts now</button>}
                  {(e.status === 'scheduled' || e.status === 'due') && <button style={{ ...s.small, color: '#f87171' }} onClick={() => cancelEntry(e)}>Cancel</button>}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
