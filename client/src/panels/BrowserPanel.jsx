import React, { useState, useEffect, useCallback } from 'react';

// Browser hub: three different browsers live in Chandra, and they do different things.
//   Headless  – a hidden Chrome (Puppeteer) on the server. Your pages and agents' pages both show here.
//   Social    – a real, visible Chrome window with its own saved logins (its own panel).
//   Extension – the Chandra bridge extension in YOUR Chrome, so tabs you are logged in to can be read.

const card = { background: '#141420', borderRadius: 8, padding: 16, border: '1px solid #222', marginBottom: 16 };
const head = { fontSize: 14, fontWeight: 600, color: '#c084fc', marginBottom: 10 };
const note = { fontSize: 12, color: '#888', lineHeight: 1.6 };
const input = {
  flex: 1, padding: '7px 10px', background: '#1a1a2e', border: '1px solid #333',
  borderRadius: 6, color: '#e0e0e8', fontSize: 13, outline: 'none', minWidth: 0,
};
const btn = (color = '#7c3aed') => ({
  padding: '7px 12px', border: 'none', borderRadius: 6, background: color,
  color: '#fff', cursor: 'pointer', fontSize: 12, fontWeight: 500, whiteSpace: 'nowrap',
});
const dot = color => ({ width: 8, height: 8, borderRadius: '50%', background: color, flexShrink: 0 });

async function call(method, path, body) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const r = await fetch(path, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

function Tabs({ tab, setTab, counts }) {
  const items = [
    ['headless', `Headless${counts.headless ? ` (${counts.headless})` : ''}`],
    ['social', 'Social windows'],
    ['extension', `Chrome extension${counts.extension ? ` (${counts.extension})` : ''}`],
  ];
  return (
    <div style={{ display: 'flex', gap: 6, marginBottom: 16, borderBottom: '1px solid #222' }}>
      {items.map(([k, label]) => (
        <button key={k} onClick={() => setTab(k)} style={{
          padding: '8px 14px', background: 'none', border: 'none', cursor: 'pointer', fontSize: 13,
          color: tab === k ? '#c084fc' : '#888', borderBottom: tab === k ? '2px solid #c084fc' : '2px solid transparent',
        }}>{label}</button>
      ))}
    </div>
  );
}

function ResultView({ result, onClear }) {
  if (!result) return null;
  const { kind, data, error } = result;
  return (
    <div style={card}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <div style={{ ...head, marginBottom: 0 }}>{kind}</div>
        <div style={{ display: 'flex', gap: 6 }}>
          {data?.text && <button onClick={() => navigator.clipboard?.writeText(data.text)} style={btn('#374151')}>Copy text</button>}
          <button onClick={onClear} style={btn('#374151')}>Clear</button>
        </div>
      </div>
      {(error || data?.error) && <div style={{ color: '#ef4444', fontSize: 13 }}>{error || data.error}</div>}
      {data?.filename && (
        <>
          <img src={`/api/browser/screenshots/${encodeURIComponent(data.filename)}`} alt="page screenshot"
            style={{ maxWidth: '100%', borderRadius: 6, border: '1px solid #222', marginBottom: 6 }} />
          <div style={{ fontSize: 11, color: '#666' }}>Saved on the server as {data.filepath} ({Math.round((data.sizeBytes || 0) / 1024)} KB)</div>
        </>
      )}
      {data?.dataUrl && <img src={data.dataUrl} alt="tab screenshot" style={{ maxWidth: '100%', borderRadius: 6 }} />}
      {data?.text != null && (
        <>
          <div style={{ fontSize: 11, color: '#666', marginBottom: 6 }}>
            {data.title ? `${data.title} · ` : ''}{data.charCount != null ? `${data.charCount} characters` : ''}{data.truncated ? ' (cut to the first 12,000)' : ''}
          </div>
          <pre style={{ background: '#0a0a0f', padding: 12, borderRadius: 6, fontSize: 12, color: '#ccc', whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto' }}>{data.text}</pre>
        </>
      )}
      {Array.isArray(data?.links) && (
        <div style={{ maxHeight: 320, overflow: 'auto', fontSize: 12 }}>
          <div style={{ color: '#666', marginBottom: 4 }}>{data.links.length} links</div>
          {data.links.map((l, i) => (
            <div key={i} style={{ color: '#ccc', padding: '2px 0' }}>
              {l.text ? <span>{String(l.text).slice(0, 80)} — </span> : null}
              <a href={l.href} target="_blank" rel="noreferrer" style={{ color: '#a78bfa' }}>{l.href}</a>
            </div>
          ))}
        </div>
      )}
      {Array.isArray(data?.images) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 320, overflow: 'auto' }}>
          <div style={{ width: '100%', color: '#666', fontSize: 12 }}>{data.images.length} images</div>
          {data.images.slice(0, 60).map((im, i) => (
            <a key={i} href={im.src} target="_blank" rel="noreferrer" title={im.alt || im.src}>
              <img src={im.src} alt={im.alt || ''} style={{ height: 64, borderRadius: 4, background: '#111' }} />
            </a>
          ))}
        </div>
      )}
      {data && !data.filename && !data.dataUrl && data.text == null && !Array.isArray(data.links) && !Array.isArray(data.images) && (
        <pre style={{ background: '#0a0a0f', padding: 12, borderRadius: 6, fontSize: 12, color: '#888', overflow: 'auto', maxHeight: 240 }}>{JSON.stringify(data, null, 2)}</pre>
      )}
    </div>
  );
}

function HeadlessTab({ status, statusError, refresh }) {
  const [url, setUrl] = useState('');
  const [selected, setSelected] = useState(null);
  const [navUrl, setNavUrl] = useState('');
  const [selector, setSelector] = useState('');
  const [scrollBy, setScrollBy] = useState(600);
  const [fullPage, setFullPage] = useState(false);
  const [busy, setBusy] = useState(null);
  const [result, setResult] = useState(null);
  const [askShutdown, setAskShutdown] = useState(false);

  const pages = status?.pages || [];
  useEffect(() => {
    if (selected && !pages.some(p => p.id === selected)) setSelected(null);
  }, [pages, selected]);

  const run = async (kind, fn) => {
    setBusy(kind);
    try { const data = await fn(); setResult({ kind, data }); return data; }
    catch (e) { setResult({ kind, error: e.message }); return null; }
    finally { setBusy(null); refresh(); }
  };

  const openPage = async () => {
    if (!url.trim()) return;
    const d = await run('Opened', () => call('POST', '/api/browser/open', { url: url.trim() }));
    if (d?.pageId) setSelected(d.pageId);
  };

  const P = id => `/api/browser/pages/${encodeURIComponent(id)}`;
  const page = pages.find(p => p.id === selected);

  let statusLine;
  if (!status && !statusError) statusLine = <><span style={dot('#888')} /> Checking…</>;
  else if (statusError) statusLine = <><span style={dot('#ef4444')} /> Status unavailable: {statusError}</>;
  else if (status.available === false) statusLine = <><span style={dot('#ef4444')} /> Puppeteer is not installed on the server (run <code>npm install puppeteer</code>).</>;
  else if (status.running) statusLine = <><span style={dot('#22c55e')} /> Running · {pages.length} page{pages.length === 1 ? '' : 's'} open</>;
  else statusLine = <><span style={dot('#f59e0b')} /> Ready (not started — it starts when you open a page)</>;

  return (
    <>
      <div style={card}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, color: '#e0e0e8', marginBottom: 8 }}>{statusLine}</div>
        <div style={note}>
          A hidden Chrome on the server. Pages you open here can reach any address, including this PC. Pages agents open
          (tool <code>browser_open</code>) are limited to public sites and appear in the same list.
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <input value={url} onChange={e => setUrl(e.target.value)} placeholder="https://example.com"
            onKeyDown={e => e.key === 'Enter' && openPage()} style={input} />
          <button onClick={openPage} disabled={!!busy} style={btn()}>{busy === 'Opened' ? 'Opening…' : 'Open page'}</button>
        </div>
      </div>

      <div style={card}>
        <div style={head}>Open pages</div>
        {pages.length === 0 && <div style={note}>No pages open.</div>}
        {pages.map(p => (
          <div key={p.id} onClick={() => setSelected(p.id)} style={{
            padding: '8px 12px', marginBottom: 4, borderRadius: 6, cursor: 'pointer',
            background: selected === p.id ? '#1a1a3e' : '#111118',
            border: selected === p.id ? '1px solid #7c3aed' : '1px solid transparent',
          }}>
            <div style={{ fontSize: 13, color: '#e0e0e8', wordBreak: 'break-all' }}>{p.url || '(blank)'}</div>
            <div style={{ fontSize: 11, color: '#666' }}>page {p.id}</div>
          </div>
        ))}
        {status?.running && (
          <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 8 }}>
            {askShutdown ? (
              <>
                <span style={{ fontSize: 12, color: '#f59e0b' }}>Close the headless browser and every page in it (agents' too)?</span>
                <button style={btn('#991b1b')} onClick={() => { setAskShutdown(false); run('Browser shut down', () => call('POST', '/api/browser/shutdown')); }}>Yes, shut down</button>
                <button style={btn('#374151')} onClick={() => setAskShutdown(false)}>No</button>
              </>
            ) : (
              <button style={btn('#374151')} onClick={() => setAskShutdown(true)}>Shut down browser</button>
            )}
          </div>
        )}
      </div>

      {page && (
        <div style={card}>
          <div style={head}>Work on page {page.id}</div>
          <div style={{ fontSize: 12, color: '#888', marginBottom: 10, wordBreak: 'break-all' }}>{page.url}</div>

          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
            <button disabled={!!busy} style={btn('#374151')} onClick={() => run('Screenshot', () => call('POST', `${P(page.id)}/screenshot`, { fullPage }))}>📷 Screenshot</button>
            <label style={{ fontSize: 12, color: '#aaa', display: 'flex', alignItems: 'center', gap: 4 }}>
              <input type="checkbox" checked={fullPage} onChange={e => setFullPage(e.target.checked)} /> whole page
            </label>
            <button disabled={!!busy} style={btn('#374151')} onClick={() => run('Page text', () => call('GET', `${P(page.id)}/text${selector.trim() ? `?selector=${encodeURIComponent(selector.trim())}` : ''}`))}>📄 Read text</button>
            <button disabled={!!busy} style={btn('#374151')} onClick={() => run('Links', () => call('GET', `${P(page.id)}/links`))}>🔗 Links</button>
            <button disabled={!!busy} style={btn('#374151')} onClick={() => run('Images', () => call('GET', `${P(page.id)}/images`))}>🖼 Images</button>
            <button disabled={!!busy} style={btn('#991b1b')} onClick={() => run('Page closed', () => call('DELETE', P(page.id)))}>✕ Close page</button>
          </div>

          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <input value={navUrl} onChange={e => setNavUrl(e.target.value)} placeholder="Go to another address in this page" style={input} />
            <button disabled={!!busy || !navUrl.trim()} style={btn()} onClick={() => run('Navigated', () => call('POST', `${P(page.id)}/navigate`, { url: navUrl.trim() }))}>Go</button>
          </div>

          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <input value={selector} onChange={e => setSelector(e.target.value)} placeholder="CSS selector, e.g. button.submit or #main" style={input} />
            <button disabled={!!busy || !selector.trim()} style={btn()} onClick={() => run('Clicked', () => call('POST', `${P(page.id)}/click`, { selector: selector.trim() }))}>Click it</button>
          </div>
          <div style={{ fontSize: 11, color: '#666', marginBottom: 8 }}>The selector is also used by "Read text" to read only that part of the page.</div>

          <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8 }}>
            <span style={{ fontSize: 12, color: '#aaa' }}>Scroll</span>
            <input type="number" min={50} max={20000} step={100} value={scrollBy}
              onChange={e => setScrollBy(Math.min(20000, Math.max(50, parseInt(e.target.value) || 600)))} style={{ ...input, flex: '0 0 90px' }} />
            <span style={{ fontSize: 12, color: '#666' }}>pixels</span>
            <button disabled={!!busy} style={btn('#374151')} onClick={() => run('Scrolled', () => call('POST', `${P(page.id)}/scroll`, { direction: 'up', amount: scrollBy }))}>▲ Up</button>
            <button disabled={!!busy} style={btn('#374151')} onClick={() => run('Scrolled', () => call('POST', `${P(page.id)}/scroll`, { direction: 'down', amount: scrollBy }))}>▼ Down</button>
          </div>

          <div style={{ ...note, fontSize: 11 }}>
            Typing into a field and running page scripts are agent tools (<code>browser_fill</code>, and <code>browser_eval</code>, which asks a person first);
            the server has no panel route for them yet, so they are not offered here.
          </div>
          {busy && <div style={{ fontSize: 12, color: '#a78bfa', marginTop: 8 }}>Working: {busy}…</div>}
        </div>
      )}

      <ResultView result={result} onClear={() => setResult(null)} />
    </>
  );
}

function SocialTab({ onOpenPanel }) {
  const [social, setSocial] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    call('GET', '/api/social/status').then(setSocial).catch(e => setError(e.message));
  }, []);
  const sites = social?.sites || [];
  return (
    <div style={card}>
      <div style={head}>Social windows</div>
      <div style={note}>
        A real, visible Chrome window that Chandra opens and keeps, with its own saved profile. You log in to each site
        yourself, once, in that window (Chandra never types passwords). Agents can read pages there; clicking and typing
        there ask you first. It has its own panel.
      </div>
      <div style={{ marginTop: 12, fontSize: 13, color: '#e0e0e8' }}>
        {!social && !error && 'Checking…'}
        {error && <span style={{ color: '#ef4444' }}>Could not read the social browser's status: {error}</span>}
        {social && (
          <>
            <div>{social.running ? 'Window open' : 'Window closed'}{social.browser ? ` · ${social.browser}` : ''}</div>
            {sites.length > 0 && (
              <div style={{ fontSize: 12, color: '#888', marginTop: 4 }}>
                Logged in: {sites.filter(s => s.loggedIn).map(s => s.label || s.id).join(', ') || 'none known yet (a site shows here once its login cookie is seen)'}
              </div>
            )}
          </>
        )}
      </div>
      <div style={{ marginTop: 14 }}>
        {onOpenPanel
          ? <button style={btn()} onClick={() => onOpenPanel('social', 'Social')}>Open the Social panel</button>
          : <div style={{ fontSize: 12, color: '#a78bfa' }}>Open "Social" from the Command Center to use these windows.</div>}
      </div>
    </div>
  );
}

function ExtensionTab({ ext, extError, refresh }) {
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const conns = ext?.connections || [];
  const act = async (kind, path, body) => {
    setBusy(true);
    try { setResult({ kind, data: await call('POST', path, body) }); }
    catch (e) { setResult({ kind, error: e.message }); }
    setBusy(false); refresh();
  };
  return (
    <>
      <div style={card}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, color: '#e0e0e8', marginBottom: 8 }}>
          {!ext && !extError && <><span style={dot('#888')} /> Checking…</>}
          {extError && <><span style={dot('#ef4444')} /> Status unavailable: {extError}</>}
          {ext && (conns.length
            ? <><span style={dot('#22c55e')} /> {conns.length} Chrome{conns.length === 1 ? '' : 's'} connected</>
            : <><span style={dot('#ef4444')} /> No Chrome connected</>)}
        </div>
        <div style={note}>
          The Chandra bridge extension lets Chandra read the tabs of <b>your own</b> Chrome — pages you are already logged in to.
          It is in this project's <code>extension/</code> folder and connects to <code>ws://127.0.0.1:8787/ws/extension</code>,
          so it only works in Chrome on this PC while the server runs. (It is not the Claude in Chrome extension.)
        </div>
        {ext && conns.length === 0 && (
          <ol style={{ ...note, paddingLeft: 18, marginTop: 10 }}>
            <li>The extension's icons are not in the folder yet: open <code>extension/icons/generate.html</code> in Chrome and save each of the three pictures as <code>icon16.png</code>, <code>icon48.png</code>, <code>icon128.png</code> in <code>extension/icons/</code>. Chrome refuses to load the extension without them.</li>
            <li>In Chrome go to <code>chrome://extensions</code> and turn on <b>Developer mode</b> (top right).</li>
            <li>Click <b>Load unpacked</b> and choose <code>F:\Fraymus-Skill-Lab\chandra-fraymus\extension</code>.</li>
            <li>Click the extension's icon and press <b>Connect</b>. It also reconnects by itself every 5 seconds while the server is up.</li>
            <li>Your tabs appear below within a few seconds.</li>
          </ol>
        )}
      </div>

      {conns.map(c => (
        <div key={c.id} style={card}>
          <div style={head}>Chrome {c.id} <span style={{ fontSize: 11, color: '#666', fontWeight: 400 }}>connected {c.connected ? new Date(c.connected).toLocaleTimeString() : ''}</span></div>
          {(c.tabs || []).length === 0 && <div style={note}>The extension has not reported any tabs yet.</div>}
          {(c.tabs || []).map(t => (
            <div key={t.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 10px', marginBottom: 4, borderRadius: 6, background: '#111118' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13, color: '#e0e0e8', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.title || t.url}</div>
                <div style={{ fontSize: 11, color: '#666', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.url}</div>
              </div>
              <div style={{ display: 'flex', gap: 4 }}>
                <button disabled={busy} onClick={() => act('Tab screenshot', `/api/extension/${c.id}/screenshot`, { tabId: t.id })} style={btn('#374151')} title="Screenshot">📷</button>
                <button disabled={busy} onClick={() => act('Tab text', `/api/extension/${c.id}/text`, { tabId: t.id })} style={btn('#374151')} title="Read text">📄</button>
              </div>
            </div>
          ))}
        </div>
      ))}
      <ResultView result={result} onClear={() => setResult(null)} />
    </>
  );
}

export default function BrowserPanel({ onOpenPanel }) {
  const [tab, setTab] = useState('headless');
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState(null);
  const [ext, setExt] = useState(null);
  const [extError, setExtError] = useState(null);

  const refresh = useCallback(() => {
    call('GET', '/api/browser/status').then(d => { setStatus(d); setStatusError(null); }).catch(e => setStatusError(e.message));
    call('GET', '/api/extension/status').then(d => { setExt(d); setExtError(null); }).catch(e => setExtError(e.message));
  }, []);

  useEffect(() => { refresh(); const t = setInterval(refresh, 5000); return () => clearInterval(t); }, [refresh]);

  return (
    <div style={{ padding: 24, maxWidth: 1000 }}>
      <h2 style={{ color: '#a78bfa', fontSize: 20, fontWeight: 700, marginBottom: 6 }}>Browser</h2>
      <div style={{ ...note, marginBottom: 14 }}>
        Chandra has three browsers: a hidden one on the server for reading and testing pages, a visible social window
        with your saved logins, and a bridge into your own Chrome.
      </div>
      <Tabs tab={tab} setTab={setTab} counts={{ headless: status?.pages?.length || 0, extension: ext?.connections?.length || 0 }} />
      {tab === 'headless' && <HeadlessTab status={status} statusError={statusError} refresh={refresh} />}
      {tab === 'social' && <SocialTab onOpenPanel={onOpenPanel} />}
      {tab === 'extension' && <ExtensionTab ext={ext} extError={extError} refresh={refresh} />}
    </div>
  );
}
