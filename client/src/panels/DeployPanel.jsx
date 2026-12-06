import React, { useState, useEffect, useCallback } from 'react';

const S = {
  container: { padding: 20, color: '#e0e0e8', fontFamily: 'system-ui, sans-serif' },
  section: { marginBottom: 28 },
  sectionTitle: { fontSize: 14, fontWeight: 600, color: '#a78bfa', marginBottom: 12, letterSpacing: 0.5 },
  card: { background: '#12121f', border: '1px solid #222', borderRadius: 8, padding: 14, marginBottom: 10 },
  row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  badge: { fontSize: 10, padding: '2px 8px', borderRadius: 10, fontWeight: 600 },
  badgeLive: { background: '#22c55e20', color: '#22c55e', border: '1px solid #22c55e40' },
  badgeOff: { background: '#ef444420', color: '#ef4444', border: '1px solid #ef444440' },
  btn: { padding: '6px 14px', border: '1px solid #333', borderRadius: 6, background: '#1a1a2e', color: '#ccc', cursor: 'pointer', fontSize: 12 },
  btnPrimary: { padding: '6px 14px', border: 'none', borderRadius: 6, background: '#a78bfa', color: '#111', cursor: 'pointer', fontSize: 12, fontWeight: 600 },
  btnDanger: { padding: '6px 14px', border: '1px solid #ef444440', borderRadius: 6, background: '#ef444415', color: '#ef4444', cursor: 'pointer', fontSize: 12 },
  code: { background: '#0a0a14', border: '1px solid #222', borderRadius: 6, padding: '10px 14px', fontSize: 11, fontFamily: 'monospace', color: '#8b8', overflowX: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all', cursor: 'pointer' },
  stat: { textAlign: 'center', padding: '10px 0' },
  statNum: { fontSize: 22, fontWeight: 700, color: '#a78bfa' },
  statLabel: { fontSize: 10, color: '#666', marginTop: 2 },
  input: { padding: '6px 10px', border: '1px solid #333', borderRadius: 6, background: '#0a0a14', color: '#e0e0e8', fontSize: 12, flex: 1 },
  empty: { textAlign: 'center', padding: 40, color: '#555', fontSize: 13 },
};

function CopyButton({ text }) {
  const [copied, setCopied] = useState(false);
  return (
    <button style={S.btn} onClick={() => { navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

// In dev the page is served by Vite (5173) which only proxies /api; the real server is on 8787.
const serverOrigin = () => (window.location.port === '5173' ? `${window.location.protocol}//${window.location.hostname}:8787` : window.location.origin);

function TryIt({ ep, lastKey }) {
  const [key, setKey] = useState(lastKey || '');
  const [prompt, setPrompt] = useState('hello');
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState(null);
  const [rate, setRate] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => { if (lastKey && !key) setKey(lastKey); }, [lastKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const curl = `curl -X POST ${serverOrigin()}/api/run/${ep.slug} \\\n  -H "Authorization: Bearer ${key.trim() || 'YOUR_API_KEY'}" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify({ prompt })}'`;
  const headers = { Authorization: `Bearer ${key.trim()}`, 'Content-Type': 'application/json' };
  const go = async () => {
    setBusy(true); setErr(null); setOut(null); setAsking(false);
    try {
      const res = await fetch(`/api/run/${ep.slug}`, { method: 'POST', headers, body: JSON.stringify({ prompt }) });
      const data = await res.json().catch(() => ({}));
      setOut({ status: res.status, body: data, retryAfter: res.headers.get('retry-after') });
      const r = await fetch('/api/deploy/rate-status', { headers: { Authorization: headers.Authorization } });
      setRate(await r.json());
    } catch (e) { setErr(`Call failed: ${e.message}`); }
    finally { setBusy(false); }
  };
  return (
    <div style={{ marginTop: 14 }}>
      <div style={{ fontSize: 11, color: '#888', marginBottom: 6 }}>Try it - paste an API key (keys are shown only once, when made{lastKey ? '; the one you just made is filled in' : ''}):</div>
      <div style={{ ...S.row, marginBottom: 6 }}>
        <input type="password" style={S.input} placeholder="cf_..." value={key} onChange={e => setKey(e.target.value)} />
        <input style={S.input} placeholder="prompt" value={prompt} onChange={e => setPrompt(e.target.value)} />
      </div>
      <div style={S.code} onClick={() => navigator.clipboard.writeText(curl)} title="Click to copy">{curl}</div>
      {!asking ? (
        <button style={{ ...S.btnPrimary, marginTop: 8 }} disabled={!key.trim() || busy} onClick={() => setAsking(true)}>{busy ? 'Calling...' : 'Call it'}</button>
      ) : (
        <div style={{ ...S.card, marginTop: 8, borderColor: '#f59e0b50' }}>
          This really runs the workflow "{ep.name}" (it may call models or tools). Run it now?
          <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
            <button style={S.btnPrimary} onClick={go}>Yes, run it</button>
            <button style={S.btn} onClick={() => setAsking(false)}>Cancel</button>
          </div>
        </div>
      )}
      {err && <div style={{ color: '#ef4444', fontSize: 12, marginTop: 6 }}>{err}</div>}
      {out && (
        <div style={{ marginTop: 8, fontSize: 11 }}>
          <div style={{ color: out.status < 300 ? '#22c55e' : '#ef4444' }}>HTTP {out.status}{out.retryAfter ? ` - retry after ${out.retryAfter}s` : ''}</div>
          <pre style={{ ...S.code, color: '#aaa', maxHeight: 200, overflow: 'auto', cursor: 'text' }}>{JSON.stringify(out.body, null, 2).slice(0, 4000)}</pre>
        </div>
      )}
      {rate && rate.limit != null && (
        <div style={{ fontSize: 11, color: '#888', marginTop: 4 }}>Rate limit for this key: {rate.remaining} of {rate.limit} calls left, refilling {rate.refillPerSec}/s.</div>
      )}
    </div>
  );
}

function EndpointCard({ ep, onUndeploy, lastKey }) {
  const [expanded, setExpanded] = useState(false);
  const [stats, setStats] = useState(null);
  const host = serverOrigin();
  const curl = `curl -X POST ${host}/api/run/${ep.slug} \\\n  -H "Authorization: Bearer YOUR_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"prompt": "hello"}'`;

  useEffect(() => {
    if (expanded && !stats) {
      fetch(`/api/deploy/usage/${ep.slug}`).then(r => r.json()).then(setStats).catch(e => console.error('deploy usage:', e.message));
    }
  }, [expanded, ep.slug, stats]);

  return (
    <div style={S.card}>
      <div style={S.row}>
        <div>
          <div style={{ fontWeight: 600, fontSize: 13 }}>{ep.name}</div>
          <div style={{ fontSize: 11, color: '#888', marginTop: 2 }}>
            <code style={{ color: '#a78bfa' }}>POST /api/run/{ep.slug}</code>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span style={{ ...S.badge, ...S.badgeLive }}>LIVE</span>
          <button style={S.btn} onClick={() => setExpanded(!expanded)}>{expanded ? 'Hide' : 'Details'}</button>
          <button style={S.btnDanger} onClick={() => onUndeploy(ep.id)}>Undeploy</button>
        </div>
      </div>
      {expanded && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 11, color: '#888', marginBottom: 6 }}>curl example:</div>
          <div style={S.code} onClick={() => navigator.clipboard.writeText(curl)}>{curl}</div>
          <TryIt ep={ep} lastKey={lastKey} />
          {stats?.stats && (
            <div style={{ display: 'flex', gap: 20, marginTop: 14 }}>
              <div style={S.stat}><div style={S.statNum}>{stats.stats.total}</div><div style={S.statLabel}>Total calls</div></div>
              <div style={S.stat}><div style={S.statNum}>{stats.stats.today}</div><div style={S.statLabel}>Today</div></div>
              <div style={S.stat}><div style={S.statNum}>{stats.stats.avgDurationMs}ms</div><div style={S.statLabel}>Avg latency</div></div>
              <div style={S.stat}><div style={S.statNum}>{stats.stats.errors}</div><div style={S.statLabel}>Errors</div></div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function DeployPanel({ wsEvent }) {
  const [endpoints, setEndpoints] = useState([]);
  const [tokens, setTokens] = useState([]);
  const [globalUsage, setGlobalUsage] = useState(null);
  const [newTokenName, setNewTokenName] = useState('');
  const [newToken, setNewToken] = useState(null);
  const [error, setError] = useState(null);
  const [workflows, setWorkflows] = useState([]);
  const [pickId, setPickId] = useState('');
  const [pickSlug, setPickSlug] = useState('');
  const [deployAsk, setDeployAsk] = useState(false);
  const [deployed, setDeployed] = useState(null);
  const [filter, setFilter] = useState('');
  const [scopesAvail, setScopesAvail] = useState([]);
  const [scopesPicked, setScopesPicked] = useState(['read', 'run']);
  const [confirmUndeploy, setConfirmUndeploy] = useState(null);
  const [confirmRevoke, setConfirmRevoke] = useState(null);

  const getJson = async (url) => {
    const r = await fetch(url);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  };

  const load = useCallback(() => {
    const fail = what => e => setError(`Could not load ${what}: ${e.message}`);
    getJson('/api/deploy/catalog').then(d => setEndpoints(d.endpoints || [])).catch(fail('deployed endpoints'));
    getJson('/api/access').then(d => setTokens(d.tokens || [])).catch(fail('API keys'));
    getJson('/api/deploy/usage').then(setGlobalUsage).catch(fail('usage'));
    getJson('/api/workflows').then(d => setWorkflows(d.workflows || [])).catch(fail('workflows'));
  }, []);

  // the scopes the server accepts are published in its OAuth metadata
  useEffect(() => {
    getJson('/.well-known/oauth-authorization-server').then(d => setScopesAvail(d.scopes_supported || [])).catch(e => setError(`Could not read the scopes the server accepts: ${e.message}`));
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (wsEvent?.type === 'workflow' || wsEvent?.type === 'deploy') load();
  }, [wsEvent, load]);

  const createKey = async () => {
    const name = newTokenName.trim() || 'api-key';
    if (!scopesPicked.length) { setError('Pick at least one scope for the key.'); return; }
    try {
      const r = await fetch('/api/access/tokens', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, scopes: scopesPicked.join(' ') }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setNewToken(d); setNewTokenName(''); load();
    } catch (e) { setError(`Could not create the key: ${e.message}`); }
  };

  const revokeKey = async (id) => {
    try {
      const r = await fetch(`/api/access/tokens/${id}`, { method: 'DELETE' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setConfirmRevoke(null); load();
    } catch (e) { setError(`Could not revoke the key: ${e.message}`); }
  };

  const undeploy = async (id) => {
    try {
      const r = await fetch(`/api/workflows/${id}/undeploy`, { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setConfirmUndeploy(null); load();
    } catch (e) { setError(`Could not undeploy: ${e.message}`); }
  };

  const deploy = async () => {
    try {
      const r = await fetch(`/api/workflows/${pickId}/deploy`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pickSlug.trim() ? { slug: pickSlug.trim() } : {}) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setDeployed(d); setDeployAsk(false); setPickId(''); setPickSlug(''); load();
    } catch (e) { setError(`Could not deploy: ${e.message}`); setDeployAsk(false); }
  };

  const undeployed = workflows.filter(w => !w.is_deployed && (!filter || (w.name || '').toLowerCase().includes(filter.toLowerCase())));
  const picked = workflows.find(w => w.id === pickId);

  return (
    <div style={S.container}>
      {error && (
        <div style={{ background: '#2d1b1b', border: '1px solid #5b2b2b', padding: '8px 12px', color: '#f87171', fontSize: 13, marginBottom: 12, display: 'flex', justifyContent: 'space-between' }}>
          <span>{error}</span><button onClick={() => setError(null)} style={{ background: 'none', border: 'none', color: '#f87171', cursor: 'pointer' }}>x</button>
        </div>
      )}
      {globalUsage && (
        <div style={S.section}>
          <div style={S.sectionTitle}>API Usage Overview</div>
          <div style={{ display: 'flex', gap: 20 }}>
            <div style={S.stat}><div style={S.statNum}>{endpoints.length}</div><div style={S.statLabel}>Deployed</div></div>
            <div style={S.stat}><div style={S.statNum}>{globalUsage.total}</div><div style={S.statLabel}>Total calls</div></div>
            <div style={S.stat}><div style={S.statNum}>{globalUsage.today}</div><div style={S.statLabel}>Today</div></div>
            <div style={S.stat}><div style={S.statNum}>{tokens.length}</div><div style={S.statLabel}>API keys</div></div>
          </div>
          {(globalUsage.keys || []).length > 0 && (
            <div style={{ fontSize: 11, color: '#888', marginTop: 8 }}>
              Calls per key: {globalUsage.keys.map(k => `${k.key_name || k.key_id} ${k.count}`).join(' · ')}
            </div>
          )}
          {(globalUsage.slugs || []).length > 0 && (
            <div style={{ fontSize: 11, color: '#888', marginTop: 4 }}>
              Calls per endpoint: {globalUsage.slugs.map(x => `${x.slug} ${x.count} (avg ${Math.round(x.avgMs)}ms)`).join(' · ')}
            </div>
          )}
          <div style={{ fontSize: 11, color: '#666', marginTop: 4 }}>Rate limit: each key gets 60 calls (refilling 1 a second); keys with the admin scope get 600 (refilling 10 a second).</div>
        </div>
      )}

      <div style={S.section}>
        <div style={S.sectionTitle}>Deploy a workflow</div>
        <div style={{ fontSize: 11, color: '#888', marginBottom: 8 }}>Pick a saved workflow to make it callable as POST /api/run/&lt;slug&gt;. You can also deploy from the Canvas.</div>
        <div style={{ ...S.row, marginBottom: 8 }}>
          <input style={S.input} placeholder="Filter saved workflows..." value={filter} onChange={e => setFilter(e.target.value)} />
          <select style={{ ...S.input, flex: 2 }} value={pickId} onChange={e => { setPickId(e.target.value); setDeployAsk(false); }}>
            <option value="">{undeployed.length} not deployed - choose one...</option>
            {undeployed.slice(0, 300).map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <input style={S.input} placeholder="slug (optional)" value={pickSlug} onChange={e => setPickSlug(e.target.value)} />
          <button style={S.btnPrimary} disabled={!pickId} onClick={() => setDeployAsk(true)}>Deploy</button>
        </div>
        {deployAsk && picked && (
          <div style={{ ...S.card, borderColor: '#f59e0b50' }}>
            Make "{picked.name}" callable as an API? Anyone holding a key with the run scope can then run it.
            <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
              <button style={S.btnPrimary} onClick={deploy}>Yes, deploy</button>
              <button style={S.btn} onClick={() => setDeployAsk(false)}>Cancel</button>
            </div>
          </div>
        )}
        {deployed && (
          <div style={{ ...S.card, borderColor: '#22c55e40' }}>
            <div style={{ fontSize: 11, color: '#22c55e', fontWeight: 600, marginBottom: 6 }}>Deployed at {deployed.endpoint}</div>
            <div style={S.code} onClick={() => navigator.clipboard.writeText(deployed.curl)}>{deployed.curl}</div>
            <button style={{ ...S.btn, marginTop: 8, fontSize: 10 }} onClick={() => setDeployed(null)}>Dismiss</button>
          </div>
        )}
      </div>

      <div style={S.section}>
        <div style={S.sectionTitle}>Deployed Endpoints</div>
        {endpoints.length === 0 ? (
          <div style={S.empty}>No workflows deployed yet. Use the Deploy a workflow section above, or the Deploy button on the Canvas.</div>
        ) : endpoints.map(ep => (
          <div key={ep.id}>
            <EndpointCard ep={ep} onUndeploy={(id) => setConfirmUndeploy(id)} lastKey={newToken?.token} />
            {confirmUndeploy === ep.id && (
              <div style={{ ...S.card, borderColor: '#ef444450', marginTop: -4 }}>
                Undeploy "{ep.name}"? Its API address stops working.
                <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                  <button style={S.btnDanger} onClick={() => undeploy(ep.id)}>Yes, undeploy</button>
                  <button style={S.btn} onClick={() => setConfirmUndeploy(null)}>Cancel</button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      <div style={S.section}>
        <div style={S.sectionTitle}>API Keys</div>
        <div style={{ ...S.row, marginBottom: 10 }}>
          <input style={S.input} placeholder="Key name (e.g. my-app)" value={newTokenName} onChange={e => setNewTokenName(e.target.value)} onKeyDown={e => e.key === 'Enter' && createKey()} />
          <button style={S.btnPrimary} onClick={createKey}>Generate Key</button>
        </div>
        <div style={{ fontSize: 11, color: '#888', marginBottom: 8 }}>
          Scopes (what the server accepts{scopesAvail.length ? '' : ' - not loaded'}):{' '}
          {scopesAvail.map(sc => (
            <label key={sc} style={{ marginRight: 12 }}>
              <input type="checkbox" checked={scopesPicked.includes(sc)} onChange={e => setScopesPicked(p => e.target.checked ? [...new Set([...p, sc])] : p.filter(x => x !== sc))} /> {sc}
            </label>
          ))}
        </div>
        {newToken && (
          <div style={{ ...S.card, borderColor: '#22c55e40' }}>
            <div style={{ fontSize: 11, color: '#22c55e', marginBottom: 6, fontWeight: 600 }}>New API key created — copy it now, it won't be shown again:</div>
            <div style={{ ...S.row }}>
              <code style={{ fontSize: 12, color: '#8b8', wordBreak: 'break-all' }}>{newToken.token}</code>
              <CopyButton text={newToken.token} />
            </div>
            <button style={{ ...S.btn, marginTop: 8, fontSize: 10 }} onClick={() => setNewToken(null)}>Dismiss</button>
          </div>
        )}
        {tokens.map(t => (
          <div key={t.id} style={{ ...S.card, ...S.row }}>
            <div>
              <div style={{ fontSize: 12, fontWeight: 500 }}>{t.name || 'Unnamed'}</div>
              <div style={{ fontSize: 10, color: '#666' }}>
                Scopes: {t.scopes} {t.last_used ? `· Last used: ${new Date(t.last_used).toLocaleString()}` : '· Never used'}
              </div>
            </div>
            {confirmRevoke === t.id ? (
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 11 }}>
                Revoke for good?
                <button style={S.btnDanger} onClick={() => revokeKey(t.id)}>Yes</button>
                <button style={S.btn} onClick={() => setConfirmRevoke(null)}>No</button>
              </div>
            ) : <button style={S.btnDanger} onClick={() => setConfirmRevoke(t.id)}>Revoke</button>}
          </div>
        ))}
      </div>
    </div>
  );
}
