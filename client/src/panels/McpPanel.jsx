import React, { useState, useEffect, useCallback } from 'react';

const SCOPES = ['read', 'run', 'admin'];
const SCOPE_HELP = { read: 'list and read agents, threads, automations', run: 'send messages to agents and wait for replies', admin: 'change agents, approve tool calls, call any tool: full control' };

async function api(url, opts) {
  const r = await fetch(url, opts);
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`HTTP ${r.status}: ${text.slice(0, 160) || 'empty reply'}`); }
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}
const sendJson = (url, method, body) => api(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const when = ms => (ms ? new Date(Number(ms)).toLocaleString() : null);

export default function McpPanel() {
  const [servers, setServers] = useState([]);
  const [tools, setTools] = useState(null);
  const [tokens, setTokens] = useState([]);
  const [clients, setClients] = useState([]);
  const [envAdminToken, setEnvAdminToken] = useState(false);
  const [importForm, setImportForm] = useState({ name: '', url: '' });
  const [tokenForm, setTokenForm] = useState({ name: 'my-token', scopes: ['read', 'run'], ttlDays: '', person: '' });
  const [clientForm, setClientForm] = useState({ name: 'my-client', scopes: ['read', 'run'] });
  const [reveal, setReveal] = useState(null); // { title, rows: [[label, value]] } shown once
  const [copied, setCopied] = useState(null);
  const [confirm, setConfirm] = useState(null); // 'token:<id>' | 'client:<id>' | 'server:<name>'
  const [error, setError] = useState(null);
  const [showTools, setShowTools] = useState(false);

  const load = useCallback(() => {
    api('/api/mcp/servers').then(d => setServers(d.servers || d || [])).catch(e => setError(`Servers: ${e.message}`));
    api('/api/access').then(d => { setTokens(d.tokens || []); setClients(d.clients || []); setEnvAdminToken(!!d.envAdminToken); }).catch(e => setError(`Access list: ${e.message}`));
    api('/api/mcp/tools').then(setTools).catch(e => setError(`Tool list: ${e.message}`));
  }, []);
  useEffect(() => { load(); }, [load]);

  const run = async (fn) => { setError(null); try { await fn(); } catch (e) { setError(e.message); } finally { load(); } };

  const importServer = () => run(async () => {
    if (!importForm.name || !importForm.url) throw new Error('Give the server a name and its http(s) address.');
    const r = await sendJson('/api/mcp/import', 'POST', { name: importForm.name, url: importForm.url });
    const first = Array.isArray(r) ? r[0] : null;
    if (first && first.status && first.status !== 'connected') setError(`${first.name}: ${first.status}${first.detail ? ` — ${first.detail}` : ''}`);
    setImportForm({ name: '', url: '' });
  });
  const removeServer = (name) => run(async () => { setConfirm(null); await api(`/api/mcp/servers/${encodeURIComponent(name)}`, { method: 'DELETE' }); });

  const toggle = (form, setForm, scope) => setForm(f => ({ ...f, scopes: f.scopes.includes(scope) ? f.scopes.filter(x => x !== scope) : [...f.scopes, scope] }));

  const createToken = () => run(async () => {
    if (!tokenForm.scopes.length) throw new Error('Pick at least one scope.');
    const ttl = Number(tokenForm.ttlDays);
    const data = await sendJson('/api/access/tokens', 'POST', { name: tokenForm.name, scopes: tokenForm.scopes, ...(tokenForm.person.trim() ? { person: tokenForm.person.trim() } : {}), ...(ttl > 0 ? { ttlDays: Math.min(365, ttl) } : {}) });
    setReveal({ title: 'New token (shown once)', rows: [['Token', data.token]] });
  });
  const createClient = () => run(async () => {
    if (!clientForm.scopes.length) throw new Error('Pick at least one scope.');
    const data = await sendJson('/api/access/clients', 'POST', { name: clientForm.name, scopes: clientForm.scopes });
    setReveal({ title: 'New OAuth client (the secret is shown once)', rows: [['Client ID', data.clientId], ['Client secret', data.clientSecret]] });
  });
  const revoke = (kind, id) => run(async () => { setConfirm(null); await api(`/api/access/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' }); });

  const copy = async (label, value) => {
    try { await navigator.clipboard.writeText(value); setCopied(label); setTimeout(() => setCopied(null), 2000); }
    catch (e) { setError(`Copy failed (${e.message}): select the text and copy it by hand.`); }
  };

  const inputStyle = { background: '#1a1a2e', border: '1px solid #333', borderRadius: 6, padding: '8px 12px', color: '#e0e0e8', fontSize: 13 };
  const card = { background: '#111118', borderRadius: 12, padding: 20 };
  const small = { border: 'none', borderRadius: 6, padding: '4px 12px', color: '#fff', fontSize: 11, cursor: 'pointer' };
  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  const ScopePicker = ({ form, setForm }) => (
    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 8 }}>
      {SCOPES.map(sc => (
        <label key={sc} title={SCOPE_HELP[sc]} style={{ fontSize: 11, color: '#aaa', cursor: 'pointer' }}>
          <input type="checkbox" checked={form.scopes.includes(sc)} onChange={() => toggle(form, setForm, sc)} /> {sc}
        </label>
      ))}
    </div>
  );

  const Confirm = ({ id, label, onYes }) => confirm === id ? (
    <span style={{ fontSize: 11, color: '#fca5a5' }}>{label}{' '}
      <button onClick={onYes} style={{ ...small, background: '#dc2626' }}>Yes, revoke</button>{' '}
      <button onClick={() => setConfirm(null)} style={{ ...small, background: '#333' }}>No</button>
    </span>
  ) : <button onClick={() => setConfirm(id)} style={{ ...small, background: '#dc2626' }}>Revoke</button>;

  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 20, fontWeight: 700, color: '#a78bfa', marginBottom: 20 }}>MCP Gateway</h2>
      {error && <div style={{ color: '#f87171', fontSize: 12, marginBottom: 12 }}>{error}</div>}

      {reveal && (
        <div style={{ ...card, border: '1px solid #10b981', marginBottom: 16 }}>
          <div style={{ color: '#10b981', fontSize: 13, fontWeight: 600, marginBottom: 8 }}>{reveal.title}</div>
          <div style={{ color: '#fca5a5', fontSize: 11, marginBottom: 8 }}>Copy it now. Chandra keeps only a hash, so it cannot show it again.</div>
          {reveal.rows.map(([label, value]) => (
            <div key={label} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
              <span style={{ fontSize: 11, color: '#888', width: 90 }}>{label}</span>
              <input readOnly value={value} onFocus={e => e.target.select()} style={{ ...inputStyle, flex: 1, fontFamily: 'monospace', fontSize: 12 }} />
              <button onClick={() => copy(label, value)} style={{ ...small, background: '#6366f1', padding: '8px 14px' }}>{copied === label ? 'Copied' : 'Copy'}</button>
            </div>
          ))}
          <button onClick={() => setReveal(null)} style={{ ...small, background: '#333', marginTop: 4 }}>I have saved it, hide</button>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20, marginBottom: 24 }}>
        <div style={card}>
          <h3 style={{ fontSize: 15, fontWeight: 600, color: '#e0e0e8', marginBottom: 12 }}>MCP Server (/mcp)</h3>
          <p style={{ fontSize: 12, color: '#888', marginBottom: 8 }}>
            This workspace exposes itself as an MCP server. External AI tools connect with a bearer token or OAuth client credentials.
          </p>
          <div style={{ fontSize: 11, color: '#888', marginBottom: 4 }}>Endpoint: <code style={{ color: '#a78bfa' }}>{origin}/mcp</code></div>
          <div style={{ fontSize: 11, color: '#888', marginBottom: 8 }}>OAuth metadata: <code style={{ color: '#a78bfa' }}>{origin}/.well-known/oauth-authorization-server</code> (client credentials grant, token valid 1 hour)</div>
          <div style={{ fontSize: 12, color: '#10b981' }}>
            {tools ? `${tools.tools.length} tools exposed` : 'Reading tool list...'}{' '}
            {tools && <button onClick={() => setShowTools(v => !v)} style={{ ...small, background: '#222', marginLeft: 6 }}>{showTools ? 'Hide' : 'Show'}</button>}
          </div>
          {showTools && tools && tools.tools.map(t => (
            <div key={t.name} style={{ fontSize: 11, color: '#888', marginTop: 3 }}><code style={{ color: '#e0e0e8' }}>{t.name}</code> [{t.scope}] {t.description}</div>
          ))}
          <div style={{ fontSize: 11, color: '#666', marginTop: 8 }}>
            Admin token from the server environment: {envAdminToken ? 'set (full access for whoever holds it)' : 'not set'}.
          </div>
        </div>

        <div style={card}>
          <h3 style={{ fontSize: 15, fontWeight: 600, color: '#e0e0e8', marginBottom: 12 }}>Access Tokens</h3>
          <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
            <input placeholder="For (a person's name; blank = shared)" title="The person this token is for. Two-admin approvals need two named people." value={tokenForm.person} onChange={e => setTokenForm(f => ({ ...f, person: e.target.value }))} style={{ ...inputStyle, width: 200 }} />
            <input placeholder="Token name" value={tokenForm.name} onChange={e => setTokenForm(f => ({ ...f, name: e.target.value }))} style={{ ...inputStyle, flex: 1 }} />
            <input placeholder="Days (blank = 90)" title="Valid for this many days, at most 365" value={tokenForm.ttlDays} onChange={e => setTokenForm(f => ({ ...f, ttlDays: e.target.value.replace(/[^0-9]/g, '') }))} style={{ ...inputStyle, width: 150 }} />
          </div>
          <ScopePicker form={tokenForm} setForm={setTokenForm} />
          <button onClick={createToken} style={{ background: '#6366f1', border: 'none', borderRadius: 6, padding: '8px 14px', color: '#fff', fontSize: 12, cursor: 'pointer', marginBottom: 12 }}>Create token</button>
          {tokens.length === 0 && <div style={{ fontSize: 11, color: '#555' }}>No tokens yet.</div>}
          {tokens.map(t => (
            <div key={t.id} style={{ fontSize: 11, color: '#888', marginBottom: 6, display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
              <span>{t.name} · {t.person ? `for ${t.person}` : 'shared (local)'} · {t.kind} · {t.scopes} · {t.expires_at ? `expires ${when(t.expires_at)}` : 'no expiry'} · {t.last_used ? `used ${when(t.last_used)}` : 'never used'}</span>
              <Confirm id={`token:${t.id}`} label="Stops working at once." onYes={() => revoke('tokens', t.id)} />
            </div>
          ))}
        </div>
      </div>

      <div style={{ ...card, marginBottom: 24 }}>
        <h3 style={{ fontSize: 15, fontWeight: 600, color: '#e0e0e8', marginBottom: 12 }}>OAuth Clients</h3>
        <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
          <input placeholder="Client name" value={clientForm.name} onChange={e => setClientForm(f => ({ ...f, name: e.target.value }))} style={{ ...inputStyle, width: 220 }} />
          <ScopePicker form={clientForm} setForm={setClientForm} />
          <button onClick={createClient} style={{ background: '#6366f1', border: 'none', borderRadius: 6, padding: '8px 14px', color: '#fff', fontSize: 12, cursor: 'pointer' }}>Create client</button>
        </div>
        {clients.length === 0 && <div style={{ fontSize: 11, color: '#555' }}>No OAuth clients. Create one if a tool wants client ID and secret instead of a fixed token.</div>}
        {clients.map(c => (
          <div key={c.client_id} style={{ fontSize: 11, color: '#888', marginBottom: 6, display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
            <span>{c.name} · <code>{c.client_id}</code> · {c.scopes} · created {when(c.created_at)}</span>
            <Confirm id={`client:${c.client_id}`} label="Also stops its tokens." onYes={() => revoke('clients', c.client_id)} />
          </div>
        ))}
      </div>

      <h3 style={{ fontSize: 15, fontWeight: 600, color: '#888', marginBottom: 12 }}>Connected MCP Servers (Client Mode)</h3>

      <div style={{ ...card, marginBottom: 16 }}>
        <div style={{ display: 'flex', gap: 8 }}>
          <input placeholder="Server name (lowercase, digits, -)" value={importForm.name} onChange={e => setImportForm(f => ({ ...f, name: e.target.value }))} style={{ ...inputStyle, width: 220 }} />
          <input placeholder="Server URL (http:// or https://, HTTP transport only)" value={importForm.url} onChange={e => setImportForm(f => ({ ...f, url: e.target.value }))} style={{ ...inputStyle, flex: 1 }} />
          <button onClick={importServer} style={{ background: '#10b981', border: 'none', borderRadius: 6, padding: '8px 14px', color: '#fff', fontSize: 12, cursor: 'pointer' }}>Import</button>
        </div>
      </div>

      {servers.length === 0 && <div style={{ color: '#555', fontSize: 13 }}>No external MCP servers connected: none has been imported, and the built-in config lists none. Their tools join the agents' shared tools once connected.</div>}
      {servers.map(s => (
        <div key={s.name} style={{ background: '#111118', borderRadius: 8, padding: '12px 16px', marginBottom: 8, border: '1px solid #222', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <span style={{ fontSize: 13, fontWeight: 600, color: '#e0e0e8' }}>{s.name}</span>
            <span style={{ marginLeft: 8, fontSize: 10, padding: '2px 6px', borderRadius: 4, background: s.status === 'connected' ? '#10b98120' : '#dc262620', color: s.status === 'connected' ? '#10b981' : '#dc2626' }}>{s.status}</span>
            <div style={{ fontSize: 11, color: '#666', marginTop: 2 }}>{s.transport} · {s.tools} tools{s.imported ? ' · imported' : ''}</div>
            {s.detail && <div style={{ fontSize: 11, color: '#f59e0b', marginTop: 2 }}>{s.detail}</div>}
          </div>
          {s.imported && (confirm === `server:${s.name}`
            ? <span style={{ fontSize: 11, color: '#fca5a5' }}>Remove {s.name}?{' '}
                <button onClick={() => removeServer(s.name)} style={{ ...small, background: '#dc2626' }}>Yes</button>{' '}
                <button onClick={() => setConfirm(null)} style={{ ...small, background: '#333' }}>No</button></span>
            : <button onClick={() => setConfirm(`server:${s.name}`)} style={{ ...small, background: '#dc2626' }}>Remove</button>)}
        </div>
      ))}
    </div>
  );
}
