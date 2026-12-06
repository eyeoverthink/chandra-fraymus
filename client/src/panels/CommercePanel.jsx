import React, { useState, useEffect, useCallback } from 'react';

const PIPELINES = [
  { id: 'content', label: 'Content-to-Commerce', endpoint: '/api/commerce/pipeline', runsEndpoint: '/api/commerce/runs', color: '#6366f1',
    fields: [{ key: 'topic', label: 'Topic', required: true }, { key: 'contentType', label: 'Type', options: ['both', 'digital', 'physical'] }] },
  { id: 'apparel', label: 'Apparel Production', endpoint: '/api/apparel/pipeline', runsEndpoint: '/api/apparel/runs', color: '#ec4899',
    fields: [{ key: 'niche', label: 'Niche', required: true }, { key: 'season', label: 'Season' }, { key: 'productTypes', label: 'Product Types (comma separated, optional)' }] },
  { id: 'shopper', label: 'Mystery Shopper', endpoint: '/api/shopper/audit', runsEndpoint: '/api/shopper/runs', color: '#f59e0b',
    fields: [{ key: 'storeUrl', label: 'Store URL (optional; the configured store is audited)' }, { key: 'autoApply', label: 'Apply automated fixes to the LIVE store', type: 'toggle', live: true }] },
  { id: 'fixer', label: 'Store Fixer', endpoint: '/api/fixer/pipeline', runsEndpoint: '/api/fixer/runs', color: '#10b981',
    fields: [{ key: 'auditReport', label: 'Audit Report (JSON)', multiline: true, latestAudit: true },
      { key: 'mode', label: 'What to do with the results', options: ['Draft only (nothing published)', 'Apply to live store'], live: true }] },
];

export default function CommercePanel({ wsEvent }) {
  const [activePipeline, setActivePipeline] = useState('content');
  const [runs, setRuns] = useState({});
  const [form, setForm] = useState({});
  const [running, setRunning] = useState(null);
  const [result, setResult] = useState(null);
  const [expandedRun, setExpandedRun] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [config, setConfig] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [askLive, setAskLive] = useState(false); // in-panel confirm: window.confirm is blocked in the app pane

  const loadRuns = useCallback(() => {
    for (const p of PIPELINES) {
      fetch(p.runsEndpoint).then(r => r.json()).then(d => {
        setRuns(prev => ({ ...prev, [p.id]: d.runs || [] }));
      }).catch(e => setLoadError(`Could not load ${p.label} history: ${e.message}`));
    }
    fetch('/api/commerce/jobs').then(r => r.json()).then(d => setJobs(d.jobs || [])).catch(e => setLoadError(`Could not load launches: ${e.message}`));
  }, []);

  useEffect(() => { loadRuns(); fetch('/api/commerce/config').then(r => r.json()).then(setConfig).catch(() => setConfig(null)); }, [loadRuns]);
  // a launched run keeps going on the server: refresh the history every 5 s while any run says 'running'
  const anyRunning = jobs.some(j => j.status === 'running') || Object.values(runs).some(list => list.some(r => r.status === 'running'));
  useEffect(() => {
    if (!anyRunning) return undefined;
    const t = setInterval(loadRuns, 5000);
    return () => clearInterval(t);
  }, [anyRunning, loadRuns]);
  useEffect(() => {
    if (wsEvent?.type && ['commerce', 'event'].includes(wsEvent.type)) loadRuns();
  }, [wsEvent, loadRuns]);

  const pipeline = PIPELINES.find(p => p.id === activePipeline);
  const pipelineRuns = runs[activePipeline] || [];

  const wantsLive = pipeline && ((pipeline.id === 'shopper' && form.autoApply === true) || (pipeline.id === 'fixer' && form.mode === 'Apply to live store'));

  const launch = async (confirmed = false) => {
    if (!pipeline || running) return;
    if (wantsLive && confirmed !== true) { setAskLive(true); return; }
    setAskLive(false);
    setRunning(pipeline.id);
    setResult(null);
    try {
      const body = { ...form };
      if (pipeline.id === 'apparel') body.productTypes = String(form.productTypes || '').split(',').map(x => x.trim()).filter(Boolean);
      if (pipeline.id === 'shopper') body.autoApply = form.autoApply === true;
      if (pipeline.id === 'fixer') { body.draft = form.mode !== 'Apply to live store'; delete body.mode; }
      const res = await fetch(pipeline.endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch { data = { error: `HTTP ${res.status}: ${text.slice(0, 200) || 'empty reply'}` }; }
      if (!res.ok && res.status !== 202 && !data.error) data = { error: `HTTP ${res.status}`, ...data };
      setResult(data);
      loadRuns();
    } catch (e) {
      // the browser got no answer at all: the server was unreachable or restarting
      setResult({ error: `Could not reach Chandra (${e.message}). If it was restarting, check Run History, then launch again.` });
    } finally {
      setRunning(null);
    }
  };

  const useLatestAudit = async () => {
    try {
      const r = await fetch('/api/fixer/latest-audit');
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setForm(prev => ({ ...prev, auditReport: JSON.stringify(d, null, 2) }));
    } catch (e) { setResult({ error: `Latest audit: ${e.message}` }); }
  };

  // shopper / fixer / apparel rows store TEXT UTC 'YYYY-MM-DD HH:MM:SS'; the content pipeline stores epoch ms
  const asDate = v => (typeof v === 'string' && /^\d{4}-\d\d-\d\d \d/.test(v) ? new Date(v.replace(' ', 'T') + 'Z') : new Date(v));
  const runTitle = (r, i) => r.topic || r.niche || r.store_domain || (r.audit_run_id ? `Fix from audit ${String(r.audit_run_id).slice(0, 8)}` : null) || `Run #${i + 1}`;
  const runStatus = r => r.status || r.apply_status || (r.overall_grade ? 'done' : 'done');
  const statusColor = s => ['done', 'approved', 'published_draft', 'success', 'applied', 'queued', 'draft'].includes(s) ? '#22c55e' : s === 'needs_revision' ? '#f59e0b' : s === 'error' ? '#ef4444' : s === 'running' ? '#f59e0b' : '#666';

  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 20, fontWeight: 700, color: '#6366f1', marginBottom: 8 }}>Commerce Pipelines</h2>
      <p style={{ fontSize: 12, color: '#666', marginBottom: 20 }}>
        4 AI pipelines — Content-to-Commerce, Apparel Production, Mystery Shopper, Store Fixer — written by Chandra's model pool, working with Shopify and Printify. (The Edit-Rebuild video pipeline lives in the Media panel.)
      </p>
      {config && (
        <p style={{ fontSize: 11, color: '#888', marginBottom: 12 }}>
          Shopify: <span style={{ color: config.shopify ? '#22c55e' : '#f59e0b' }}>{config.shopify ? 'configured' : 'not configured (store domain or access token missing)'}</span>
          {' · '}Printify: <span style={{ color: config.printify ? '#22c55e' : '#f59e0b' }}>{config.printify ? 'configured' : 'not configured (token or shop id missing)'}</span>
        </p>
      )}
      {loadError && <p style={{ fontSize: 12, color: '#f87171', marginBottom: 12 }}>{loadError}</p>}

      <div style={{ display: 'flex', gap: 8, marginBottom: 24 }}>
        {PIPELINES.map(p => (
          <button key={p.id} onClick={() => { setActivePipeline(p.id); setResult(null); setForm({}); }}
            style={{
              flex: 1, padding: '12px 8px', border: 'none', borderRadius: 10, cursor: 'pointer',
              background: activePipeline === p.id ? `${p.color}20` : '#111118',
              color: activePipeline === p.id ? p.color : '#888',
              borderColor: activePipeline === p.id ? p.color + '40' : '#222',
              fontSize: 12, fontWeight: 600, transition: 'all 0.15s',
            }}>
            {p.label}
          </button>
        ))}
      </div>

      {pipeline && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20, marginBottom: 24 }}>
          <div style={{ background: '#111118', borderRadius: 12, padding: 20, border: `1px solid ${pipeline.color}30` }}>
            <h3 style={{ fontSize: 14, fontWeight: 600, color: pipeline.color, marginBottom: 14 }}>
              Launch {pipeline.label}
            </h3>
            {pipeline.fields.map(f => (
              <div key={f.key} style={{ marginBottom: 10 }}>
                <label style={{ fontSize: 11, color: f.live ? '#fbbf24' : '#888', display: 'block', marginBottom: 4 }}>
                  {f.label}{f.required ? ' *' : ''}
                  {f.latestAudit && <button onClick={useLatestAudit} style={{ marginLeft: 8, padding: '2px 8px', borderRadius: 4, border: '1px solid #333', background: '#1a1a2e', color: '#10b981', fontSize: 10, cursor: 'pointer' }}>Use latest audit</button>}
                </label>
                {f.type === 'toggle' ? (
                  <button onClick={() => setForm(prev => ({ ...prev, [f.key]: !prev[f.key] }))}
                    style={{
                      padding: '6px 14px', borderRadius: 6, border: '1px solid #333', cursor: 'pointer',
                      background: form[f.key] ? '#22c55e20' : '#1a1a2e', color: form[f.key] ? '#22c55e' : '#888',
                      fontSize: 12,
                    }}>
                    {form[f.key] ? 'ON' : 'OFF'}
                  </button>
                ) : f.options ? (
                  <select value={form[f.key] || f.options[0]}
                    onChange={e => setForm(prev => ({ ...prev, [f.key]: e.target.value }))}
                    style={{ width: '100%', padding: '8px 10px', borderRadius: 6, border: '1px solid #333', background: '#1a1a2e', color: '#e0e0e8', fontSize: 12 }}>
                    {f.options.map(o => <option key={o} value={o}>{o}</option>)}
                  </select>
                ) : f.multiline ? (
                  <textarea value={form[f.key] || ''} onChange={e => setForm(prev => ({ ...prev, [f.key]: e.target.value }))}
                    rows={4} style={{ width: '100%', padding: '8px 10px', borderRadius: 6, border: '1px solid #333', background: '#1a1a2e', color: '#e0e0e8', fontSize: 12, resize: 'vertical' }} />
                ) : (
                  <input value={form[f.key] || ''} onChange={e => setForm(prev => ({ ...prev, [f.key]: e.target.value }))}
                    style={{ width: '100%', padding: '8px 10px', borderRadius: 6, border: '1px solid #333', background: '#1a1a2e', color: '#e0e0e8', fontSize: 12 }} />
                )}
              </div>
            ))}
            {askLive && wantsLive && (
              <div style={{ background: '#2a1a0a', border: '1px solid #f59e0b', borderRadius: 8, padding: 12, marginTop: 6, fontSize: 12, color: '#fcd34d' }}>
                {pipeline.id === 'fixer'
                  ? 'This will publish pages and collections and adjust prices on the live Shopify store.'
                  : 'This will apply the audit\'s automated fixes to the live Shopify store.'} Continue?
                <div style={{ marginTop: 8 }}>
                  <button onClick={() => launch(true)} style={{ padding: '6px 14px', borderRadius: 6, border: 'none', background: '#dc2626', color: '#fff', fontSize: 12, cursor: 'pointer', marginRight: 8 }}>Yes, change the live store</button>
                  <button onClick={() => setAskLive(false)} style={{ padding: '6px 14px', borderRadius: 6, border: '1px solid #333', background: '#1a1a2e', color: '#ccc', fontSize: 12, cursor: 'pointer' }}>Cancel</button>
                </div>
              </div>
            )}
            <button onClick={() => launch()} disabled={!!running}
              style={{
                width: '100%', padding: '10px', borderRadius: 8, border: 'none', cursor: 'pointer',
                background: running ? '#333' : pipeline.color, color: '#fff', fontSize: 13, fontWeight: 600,
                marginTop: 6, opacity: running ? 0.6 : 1,
              }}>
              {running === pipeline.id ? 'Running...' : `Launch ${pipeline.label}`}
            </button>
          </div>

          <div style={{ background: '#111118', borderRadius: 12, padding: 20, border: '1px solid #222' }}>
            <h3 style={{ fontSize: 14, fontWeight: 600, color: '#e0e0e8', marginBottom: 12 }}>
              Run History ({pipelineRuns.length})
            </h3>
            {jobs.filter(j => j.pipeline === activePipeline).slice(0, 5).map(j => (
              <div key={j.id} style={{ padding: '8px 12px', marginBottom: 6, borderRadius: 8, background: '#0a0a14', border: `1px solid ${j.status === 'error' ? '#ef444455' : '#1a1a2e'}`, fontSize: 11 }}>
                <span style={{ color: '#e0e0e8' }}>Launch: {j.label}</span>{' '}
                <span style={{ color: j.status === 'error' ? '#ef4444' : j.status === 'running' ? '#f59e0b' : '#22c55e', fontWeight: 600 }}>{j.status}</span>
                {j.error && <div style={{ color: '#fca5a5', marginTop: 4 }}>{j.error}</div>}
              </div>
            ))}
            {pipelineRuns.length === 0 && <div style={{ color: '#555', fontSize: 12 }}>No finished runs yet. Runs appear here as soon as a pipeline starts and are filled in when it finishes.</div>}
            <div style={{ maxHeight: 320, overflowY: 'auto' }}>
              {pipelineRuns.slice(0, 20).map((r, i) => (
                <div key={r.id || i} onClick={() => setExpandedRun(expandedRun === (r.id || i) ? null : (r.id || i))}
                  style={{
                    padding: '10px 12px', marginBottom: 6, borderRadius: 8, cursor: 'pointer',
                    background: expandedRun === (r.id || i) ? '#1a1a2e' : '#0a0a14',
                    border: '1px solid #1a1a2e',
                  }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: 12, color: '#e0e0e8' }}>
                      {runTitle(r, i)}
                    </span>
                    <span style={{ fontSize: 10, color: statusColor(runStatus(r)), fontWeight: 600 }}>
                      {runStatus(r)}
                    </span>
                  </div>
                  <div style={{ fontSize: 10, color: '#555', marginTop: 4 }}>
                    {asDate(r.created_at).toLocaleString()}
                    {r.score != null && ` · Score: ${r.score}/10`}
                    {r.grade && ` · Grade: ${r.grade}`}
                    {r.overall_grade && ` · Grade: ${r.overall_grade}`}
                    {r.scores?.overall != null && ` · Overall: ${r.scores.overall}`}
                    {r.products_created != null && ` · Products: ${r.products_created}`}
                  </div>
                  {expandedRun === (r.id || i) && (
                    <div style={{ marginTop: 8, fontSize: 11, color: '#888' }}>
                      {r.issues && Array.isArray(r.issues) && r.issues.length > 0 && (
                        <div>Issues: {r.issues.join(', ')}</div>
                      )}
                      {r.scores && typeof r.scores === 'object' && (
                        <div>Scores: {Object.entries(r.scores).map(([k, v]) => `${k}: ${v}`).join(', ')}</div>
                      )}
                      {r.stages && typeof r.stages === 'object' && Object.keys(r.stages).length > 0 && (
                        <div>Stages: {Object.keys(r.stages).join(' → ')}</div>
                      )}
                      {r.content_type && <div>Type: {r.content_type}</div>}
                      {Array.isArray(r.automated_fixes) && <div>Automated fixes: {r.automated_fixes.length} · Manual fixes: {(r.manual_fixes || []).length} · Strategic: {(r.strategic || []).length}</div>}
                      {r.pages_generated != null && <div>Pages: {r.pages_generated} · Collections: {r.collections_created} · Templates: {r.templates_created} · Prices adjusted: {r.prices_adjusted} · Apply: {r.apply_status}</div>}
                      {r.product_types && <div>Product types: {r.product_types}</div>}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {result && (
        <div style={{ background: '#111118', borderRadius: 12, padding: 20, border: `1px solid ${result.error ? '#ef4444' : '#22c55e'}30` }}>
          <h3 style={{ fontSize: 14, fontWeight: 600, color: result.error ? '#ef4444' : '#22c55e', marginBottom: 10 }}>
            {result.error ? 'Pipeline Error' : result.status === 'running' ? 'Pipeline Started' : 'Pipeline Result'}
          </h3>
          {result.error && <p style={{ fontSize: 12, color: '#fca5a5', marginBottom: 8 }}>{result.error}</p>}
          {result.status === 'running' && <p style={{ fontSize: 12, color: '#a5b4fc', marginBottom: 8 }}>{result.message} It takes a few minutes; the run below updates by itself.</p>}
          {!result.error && result.status !== 'running' && (
            <pre style={{ fontSize: 11, color: '#888', whiteSpace: 'pre-wrap', maxHeight: 300, overflow: 'auto' }}>
              {JSON.stringify(result, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
