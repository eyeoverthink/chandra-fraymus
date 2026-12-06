import React, { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Social: opens your social sites in Chandra's social browser window (its own saved profile — you log in there, once,
 * yourself) and shows a live picture of the window here. The sites cannot be shown inside this page (they forbid it),
 * so you read and write in the window; agents can open and read, and must ask you before clicking or typing.
 */
const btn = (on = false) => ({ background: on ? '#7c3aed22' : 'transparent', border: `1px solid ${on ? '#8b5cf6' : '#333'}`, borderRadius: 8, padding: '6px 12px', color: on ? '#c4b5fd' : '#ccc', fontSize: 13, cursor: 'pointer' });
const json = async (url, opts) => { const r = await fetch(url, opts); const d = await r.json().catch(() => ({})); if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`); return d; };

export default function SocialPanel() {
  const [status, setStatus] = useState(null);
  const [tab, setTab] = useState(null);
  const [frame, setFrame] = useState(null);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState('');
  const urlRef = useRef(null);

  const load = useCallback(() => json('/api/social/status').then(s => { setStatus(s); if (s.running && s.tabs.length && !s.tabs.some(t => t.id === tab)) setTab(s.tabs[s.tabs.length - 1].id); if (!s.running) setTab(null); }).catch(e => setMsg({ bad: true, text: e.message })), [tab]);
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, [load]);

  // the live picture: a new JPEG every 1.5 s while a tab is chosen
  useEffect(() => {
    if (!tab) { setFrame(null); return undefined; }
    let stop = false;
    const tick = async () => {
      if (stop) return;
      try { const r = await fetch(`/api/social/tabs/${tab}/view`); if (r.ok) { const b = await r.blob(); const next = URL.createObjectURL(b); setFrame(old => { if (old) URL.revokeObjectURL(old); return next; }); } }
      catch { /* the window may be closing */ }
      if (!stop) setTimeout(tick, 1500);
    };
    tick();
    return () => { stop = true; };
  }, [tab]);

  const open = async target => {
    setBusy(true); setMsg(null);
    try { const t = await json('/api/social/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: target }) }); setTab(t.id); await load(); setMsg({ text: `Opened ${t.title || t.url} in the social window.` }); }
    catch (e) { setMsg({ bad: true, text: e.message }); } finally { setBusy(false); }
  };

  if (!status) return <div style={{ padding: 20, color: '#888' }}>Reading the social browser…</div>;
  const dot = v => v === true ? '#22c55e' : v === false ? '#6b7280' : '#334155';

  return (
    <div style={{ padding: 20, color: '#e0e0e8' }}>
      <h2 style={{ fontSize: 19, fontWeight: 700, color: '#c4b5fd', margin: '0 0 4px' }}>Social</h2>
      <p style={{ fontSize: 12, color: '#888', margin: '0 0 12px', lineHeight: 1.5 }}>
        Your sites open in Chandra's own browser window ({status.browser}, a separate profile that keeps your logins). Log in there yourself, once per site — Chandra never types a password.
        The sites forbid being shown inside this page, so you read and post in the window; below is its live picture. Agents can open and read; they ask you before clicking or typing.
      </p>
      {!status.available && <div style={{ color: '#fca5a5', fontSize: 13 }}>The browser engine (puppeteer) is not installed.</div>}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
        {status.sites.map(s => (
          <button key={s.id} data-site={s.id} style={btn(status.tabs.some(t => t.site === s.id))} disabled={busy} onClick={() => open(s.id)} title={s.loggedIn === true ? 'logged in' : s.loggedIn === false ? 'not logged in' : status.running ? 'login cannot be read for this site' : 'open the window to check'}>
            <span style={{ display: 'inline-block', width: 7, height: 7, borderRadius: '50%', background: dot(s.loggedIn), marginRight: 6, verticalAlign: 'middle' }} />{s.label}
          </button>
        ))}
      </div>
      <form onSubmit={e => { e.preventDefault(); if (url.trim()) open(url.trim()); }} style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
        <input ref={urlRef} value={url} onChange={e => setUrl(e.target.value)} placeholder="Or any web address: https://…" style={{ flex: 1, background: '#111', border: '1px solid #333', borderRadius: 6, padding: '7px 10px', color: '#e0e0e8', fontSize: 13 }} />
        <button type="submit" style={btn()} disabled={busy}>Open</button>
        {status.running && <button type="button" style={btn()} onClick={() => json('/api/social/close', { method: 'POST' }).then(load)}>Close window</button>}
      </form>
      {msg && <div style={{ fontSize: 13, color: msg.bad ? '#fca5a5' : '#86efac', marginBottom: 8 }}>{msg.text}</div>}

      {status.running && status.tabs.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
          {status.tabs.map(t => <button key={t.id} data-tab={t.id} style={{ ...btn(tab === t.id), fontSize: 12, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} onClick={() => setTab(t.id)} title={t.url}>{t.title || t.url}</button>)}
        </div>
      )}
      {tab && (
        <div style={{ border: '1px solid #262636', borderRadius: 10, overflow: 'hidden', background: '#000' }}>
          {frame ? <img src={frame} alt="Live picture of the social browser window" style={{ width: '100%', display: 'block' }} /> : <div style={{ padding: 40, textAlign: 'center', color: '#666' }}>Loading the picture…</div>}
        </div>
      )}
      {!status.running && status.lastExit && (
        <div data-last-exit style={{ color: status.lastExit.immediate ? '#fca5a5' : '#fbbf24', fontSize: 13, marginTop: 6, lineHeight: 1.5 }}>
          {status.lastExit.reason}
          <div style={{ color: '#888', fontSize: 11.5 }}>Closed {new Date(status.lastExit.at).toLocaleTimeString()} · exit code {status.lastExit.code ?? 'unknown'}{status.lastExit.signal ? ` · signal ${status.lastExit.signal}` : ''}{status.lastExit.lock ? ' · profile lock was present before launch' : ''}</div>
        </div>
      )}
      {!status.running && status.profileLocked && !status.lastExit && <div style={{ color: '#fbbf24', fontSize: 12.5, marginTop: 6 }}>Another Chrome seems to be using the social profile (data/social-profile has a lock). Close it before opening, or the new window will hand off and quit.</div>}
      {!status.running && <div style={{ color: '#888', fontSize: 13, marginTop: 6 }}>{status.lastExit ? 'Pick a site to open the window again.' : 'The window is not open. Pick a site to open it. (Logins show here only while it is open.)'}</div>}
    </div>
  );
}
