import React, { useCallback, useEffect, useState } from 'react';

// Site CMS (first version): staff edit a site's clinics and providers, rebuild a preview, publish (rebuild + quality
// gate → a pending deploy) and Approve & publish (writes data/sites/<slug> and a signed receipt).
const S = {
  container: { padding: 20, color: '#e0e0e8', fontFamily: 'system-ui, sans-serif' },
  section: { marginBottom: 24 },
  title: { fontSize: 14, fontWeight: 600, color: '#a78bfa', margin: '0 0 12px', letterSpacing: 0.5 },
  card: { background: '#12121f', border: '1px solid #222', borderRadius: 8, padding: 14, marginBottom: 10 },
  row: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  btn: { padding: '6px 14px', border: '1px solid #444', borderRadius: 6, background: '#1a1a2e', color: '#ddd', cursor: 'pointer', fontSize: 12 },
  btnPrimary: { padding: '6px 14px', border: 'none', borderRadius: 6, background: '#a78bfa', color: '#111', cursor: 'pointer', fontSize: 12, fontWeight: 600 },
  btnGo: { padding: '8px 16px', border: 'none', borderRadius: 6, background: '#22c55e', color: '#06210f', cursor: 'pointer', fontSize: 13, fontWeight: 700 },
  input: { padding: '6px 10px', border: '1px solid #555', borderRadius: 6, background: '#0a0a14', color: '#e0e0e8', fontSize: 12, width: '100%', boxSizing: 'border-box' },
  label: { display: 'block', fontSize: 11, color: '#aaa', margin: '8px 0 4px' },
  tab: on => ({ padding: '6px 12px', border: '1px solid ' + (on ? '#a78bfa' : '#444'), borderRadius: 6, background: on ? '#a78bfa20' : 'transparent', color: on ? '#c4b5fd' : '#bbb', cursor: 'pointer', fontSize: 12 }),
  item: on => ({ display: 'block', width: '100%', textAlign: 'left', padding: '8px 10px', marginBottom: 4, border: '1px solid ' + (on ? '#a78bfa' : '#2a2a3a'), borderRadius: 6, background: on ? '#a78bfa15' : '#0f0f1a', color: '#ddd', cursor: 'pointer', fontSize: 12 }),
  msg: ok => ({ fontSize: 12, padding: '8px 10px', borderRadius: 6, margin: '8px 0', background: ok ? '#22c55e15' : '#ef444415', color: ok ? '#86efac' : '#fca5a5', border: `1px solid ${ok ? '#22c55e40' : '#ef444440'}` }),
  frame: { width: '100%', height: 520, border: '1px solid #333', borderRadius: 8, background: '#fff' },
  grid: { display: 'grid', gridTemplateColumns: 'minmax(160px, 220px) 1fr', gap: 14 },
};

const api = async (method, path, body) => {
  const r = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || `HTTP ${r.status}`), { data });
  return data;
};
const first = v => (typeof v === 'string' ? v : v && typeof v === 'object' ? Object.values(v)[0] || '' : '');
const listToText = (arr, lang) => (arr || []).map(x => (typeof x === 'string' ? x : x?.[lang] || '')).join(', ');
const textToList = (text, prev, lang) => text.split(',').map(s => s.trim()).filter(Boolean).map((s, i) => (prev?.[i] && typeof prev[i] === 'object' ? { ...prev[i], [lang]: s } : { [lang]: s }));
const loc = (v, lang) => (typeof v === 'string' ? v : v?.[lang] || '');
const setLoc = (v, lang, s) => ({ ...(typeof v === 'object' && v ? v : typeof v === 'string' ? { en: v } : {}), [lang]: s });

function Field({ id, label, value, onChange, multiline, hint }) {
  return (
    <div>
      <label htmlFor={id} style={S.label}>{label}</label>
      {multiline
        ? <textarea id={id} rows={3} style={S.input} value={value} onChange={e => onChange(e.target.value)} aria-describedby={hint ? `${id}-hint` : undefined} />
        : <input id={id} style={S.input} value={value} onChange={e => onChange(e.target.value)} aria-describedby={hint ? `${id}-hint` : undefined} />}
      {hint && <div id={`${id}-hint`} style={{ fontSize: 10, color: '#888', marginTop: 2 }}>{hint}</div>}
    </div>
  );
}

function ClinicForm({ data, lang, set }) {
  const a = data.address || {};
  const hours = (data.hours || []).map(h => `${h.days.join(' ')} ${h.opens}-${h.closes}`).join('; ');
  const parseHours = t => t.split(';').map(s => s.trim()).filter(Boolean).map(s => { const m = s.match(/^(.+?)\s+(\d{2}:\d{2})-(\d{2}:\d{2})$/); return m ? { days: m[1].split(/[\s,]+/).filter(Boolean), opens: m[2], closes: m[3] } : null; }).filter(Boolean);
  return (
    <>
      <Field id="c-name" label={`Name (${lang})`} value={loc(data.name, lang)} onChange={v => set({ ...data, name: setLoc(data.name, lang, v) })} />
      <Field id="c-street" label="Street" value={a.street || ''} onChange={v => set({ ...data, address: { ...a, street: v } })} />
      <div style={{ ...S.row, alignItems: 'flex-start' }}>
        <div style={{ flex: 2 }}><Field id="c-city" label="City" value={a.city || ''} onChange={v => set({ ...data, address: { ...a, city: v } })} /></div>
        <div style={{ flex: 1 }}><Field id="c-region" label="State / region" value={a.region || ''} onChange={v => set({ ...data, address: { ...a, region: v } })} /></div>
        <div style={{ flex: 1 }}><Field id="c-postal" label="Postal code" value={a.postalCode || ''} onChange={v => set({ ...data, address: { ...a, postalCode: v } })} /></div>
      </div>
      <Field id="c-phone" label="Phone" value={data.phone || ''} onChange={v => set({ ...data, phone: v })} />
      <Field id="c-hours" label="Opening hours" value={hours} onChange={v => set({ ...data, hours: parseHours(v) })} hint="e.g. Monday Tuesday Wednesday Thursday Friday 08:00-18:00; Saturday 09:00-13:00" />
      <Field id="c-services" label={`Services (${lang}, comma separated)`} value={listToText(data.services, lang)} onChange={v => set({ ...data, services: textToList(v, data.services, lang) })} />
      <Field id="c-text" label={`Description (${lang})`} multiline value={loc(data.text, lang)} onChange={v => set({ ...data, text: setLoc(data.text, lang, v) })} />
    </>
  );
}

function ProviderForm({ data, lang, set, clinics }) {
  return (
    <>
      <Field id="p-name" label="Name" value={first(data.name)} onChange={v => set({ ...data, name: v })} />
      <Field id="p-cred" label="Credentials" value={first(data.credentials)} onChange={v => set({ ...data, credentials: v })} />
      <Field id="p-spec" label={`Specialties (${lang}, comma separated)`} value={listToText(data.specialties, lang)} onChange={v => set({ ...data, specialties: textToList(v, data.specialties, lang) })} />
      <Field id="p-lang" label="Languages spoken" value={(data.languages || []).join(', ')} onChange={v => set({ ...data, languages: v.split(',').map(s => s.trim()).filter(Boolean) })} hint="Language codes, e.g. en, es" />
      <label htmlFor="p-clinic" style={S.label}>Clinic</label>
      <select id="p-clinic" style={S.input} value={data.clinic || ''} onChange={e => set({ ...data, clinic: e.target.value || undefined })}>
        <option value="">None</option>
        {clinics.map(c => <option key={c.id} value={c.id}>{first(c.data.name)}</option>)}
      </select>
      <div style={{ ...S.row, marginTop: 8 }}>
        <input id="p-new" type="checkbox" checked={data.acceptingNewPatients === true} onChange={e => set({ ...data, acceptingNewPatients: e.target.checked })} />
        <label htmlFor="p-new" style={{ fontSize: 12 }}>Accepting new patients</label>
      </div>
      <Field id="p-bio" label={`Bio (${lang})`} multiline value={loc(data.bio, lang)} onChange={v => set({ ...data, bio: setLoc(data.bio, lang, v) })} />
    </>
  );
}

export default function SiteCms() {
  const [sites, setSites] = useState([]);
  const [slug, setSlug] = useState('');
  const [site, setSite] = useState(null);
  const [tab, setTab] = useState('clinics');
  const [sel, setSel] = useState(null);
  const [draft, setDraft] = useState(null);
  const [lang, setLang] = useState('en');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);
  const [previewKey, setPreviewKey] = useState(0);
  const [previewPath, setPreviewPath] = useState('en/');
  const [approver, setApprover] = useState('');
  const [starter, setStarter] = useState({ slug: '', name: '', city: '' });

  const loadSites = useCallback(() => api('GET', '/api/sites/cms').then(d => { setSites(d.sites); if (!slug && d.sites[0]) setSlug(d.sites[0].slug); }).catch(e => setMsg({ ok: false, text: e.message })), [slug]);
  const loadSite = useCallback(() => slug && api('GET', `/api/sites/cms/${slug}`).then(setSite).catch(e => setMsg({ ok: false, text: e.message })), [slug]);
  useEffect(() => { loadSites(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setSel(null); setDraft(null); loadSite(); }, [slug, loadSite]);

  const run = async (label, fn) => { setBusy(label); setMsg(null); try { await fn(); } catch (e) { setMsg({ ok: false, text: e.message + (e.data?.problems ? ': ' + e.data.problems.slice(0, 3).join('; ') : '') }); } finally { setBusy(''); } };
  const locales = (site?.base?.locales || ['en']).map(l => (typeof l === 'string' ? l : l.code));
  const items = site?.collections?.[tab] || [];
  const pick = it => { setSel(it.id); setDraft(JSON.parse(JSON.stringify(it.data))); };
  const save = () => run('save', async () => { await api('PUT', `/api/sites/cms/${slug}/${tab}/${encodeURIComponent(sel)}`, { data: draft }); await loadSite(); setMsg({ ok: true, text: 'Saved. Rebuild the preview to see it.' }); });
  const rebuild = () => run('preview', async () => { const r = await api('POST', `/api/sites/cms/${slug}/preview`); setPreviewKey(k => k + 1); setMsg({ ok: true, text: `Preview rebuilt: ${r.build.pages.length} pages in ${r.build.ms} ms.` }); });
  const publish = () => run('publish', async () => { const r = await api('POST', `/api/sites/cms/${slug}/publish`, {}); await loadSite(); setMsg({ ok: true, text: `Quality gate passed (Lighthouse min ${r.gate?.lighthouseMin ? Object.values(r.gate.lighthouseMin).join('/') : 'n/a'}, axe ${r.gate?.axe?.violations ?? 0} issues). Waiting for approval.` }); });
  const approve = () => run('approve', async () => { const r = await api('POST', `/api/sites/cms/${slug}/publish/${site.pending.id}/approve`, { approver }); await loadSite(); setMsg({ ok: r.status === 'deployed', text: r.status === 'deployed' ? `Published to /sites/${slug}/ — receipt ${r.receiptId}, site root ${r.siteRoot.slice(0, 16)}…` : `Deploy ${r.status}: ${r.error}` }); });
  const reject = () => run('reject', async () => { await api('POST', `/api/sites/cms/${slug}/publish/${site.pending.id}/reject`, { approver: approver || 'staff' }); await loadSite(); });
  const create = () => run('create', async () => { await api('POST', '/api/sites/cms', { ...starter, starter: 'clinic' }); setSlug(starter.slug); await loadSites(); });

  return (
    <div style={S.container}>
      <section style={S.section} aria-labelledby="cms-site">
        <h2 id="cms-site" style={S.title}>Site</h2>
        <div style={S.row}>
          <label htmlFor="cms-pick" style={{ fontSize: 12 }}>Site</label>
          <select id="cms-pick" style={{ ...S.input, width: 'auto' }} value={slug} onChange={e => setSlug(e.target.value)}>
            {!sites.length && <option value="">No sites yet</option>}
            {sites.map(s => <option key={s.slug} value={s.slug}>{s.name || s.slug} ({s.counts.clinics} clinics, {s.counts.providers} providers)</option>)}
          </select>
          {locales.length > 1 && <>
            <label htmlFor="cms-lang" style={{ fontSize: 12 }}>Editing language</label>
            <select id="cms-lang" style={{ ...S.input, width: 'auto' }} value={lang} onChange={e => setLang(e.target.value)}>{locales.map(l => <option key={l} value={l}>{l}</option>)}</select>
          </>}
        </div>
        <details style={{ marginTop: 10 }}>
          <summary style={{ fontSize: 12, cursor: 'pointer', color: '#bbb' }}>New clinic site from the starter</summary>
          <div style={{ ...S.row, marginTop: 8 }}>
            {['slug', 'name', 'city'].map(k => <div key={k} style={{ flex: 1 }}><Field id={`new-${k}`} label={k[0].toUpperCase() + k.slice(1)} value={starter[k]} onChange={v => setStarter({ ...starter, [k]: v })} /></div>)}
            <button style={{ ...S.btnPrimary, alignSelf: 'flex-end' }} disabled={!starter.slug || !!busy} onClick={create}>Create</button>
          </div>
        </details>
      </section>

      {msg && <div role="status" style={S.msg(msg.ok)}>{msg.text}</div>}

      {site && <section style={S.section} aria-labelledby="cms-content">
        <h2 id="cms-content" style={S.title}>Content</h2>
        <div role="tablist" aria-label="Collections" style={{ ...S.row, marginBottom: 10 }}>
          {['clinics', 'providers'].map(c => <button key={c} role="tab" aria-selected={tab === c} style={S.tab(tab === c)} onClick={() => { setTab(c); setSel(null); setDraft(null); }}>{c[0].toUpperCase() + c.slice(1)} ({site.collections[c].length})</button>)}
        </div>
        <div style={S.grid}>
          <div role="tabpanel" aria-label={tab}>
            {items.map(it => <button key={it.id} style={S.item(sel === it.id)} aria-pressed={sel === it.id} onClick={() => pick(it)}>{first(it.data.name)}</button>)}
            <button style={{ ...S.btn, marginTop: 6 }} onClick={() => { const id = `new-${Date.now().toString(36)}`; setSel(id); setDraft(tab === 'clinics' ? { name: { [lang]: '' }, address: {}, services: [] } : { name: '', languages: [] }); }}>+ Add {tab === 'clinics' ? 'clinic' : 'provider'}</button>
          </div>
          <div style={S.card}>
            {!draft ? <div style={{ fontSize: 12, color: '#888' }}>Choose an item to edit.</div> : <>
              {tab === 'clinics' ? <ClinicForm data={draft} lang={lang} set={setDraft} /> : <ProviderForm data={draft} lang={lang} set={setDraft} clinics={site.collections.clinics} />}
              <div style={{ ...S.row, marginTop: 12 }}>
                <button style={S.btnPrimary} disabled={!!busy} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
                {locales.length > 1 && <span style={{ fontSize: 11, color: '#888' }}>Fill every language: a page never falls back to another language.</span>}
              </div>
            </>}
          </div>
        </div>
      </section>}

      {site && <section style={S.section} aria-labelledby="cms-preview">
        <h2 id="cms-preview" style={S.title}>Preview</h2>
        <div style={{ ...S.row, marginBottom: 8 }}>
          <button style={S.btn} disabled={!!busy} onClick={rebuild}>{busy === 'preview' ? 'Rebuilding…' : 'Rebuild preview'}</button>
          <label htmlFor="cms-ppath" style={{ fontSize: 12 }}>Page</label>
          <select id="cms-ppath" style={{ ...S.input, width: 'auto' }} value={previewPath} onChange={e => setPreviewPath(e.target.value)}>
            {locales.flatMap(l => site.collections.pages.map(p => { const sl = p.data.slug ? loc(p.data.slug, l) : p.id; const path = `${l}/${p.position === 0 ? '' : sl + '/'}`; return <option key={path} value={path}>{`${l}: ${loc(p.data.title, l) || p.id}`}</option>; }))}
          </select>
        </div>
        {previewKey > 0
          ? <iframe key={`${previewKey}-${previewPath}`} title={`Preview of ${slug}, ${previewPath}`} src={`/api/sites/cms/${slug}/preview/${previewPath}`} style={S.frame} />
          : <div style={{ fontSize: 12, color: '#888' }}>Rebuild the preview to see the site.</div>}
      </section>}

      {site && <section style={S.section} aria-labelledby="cms-publish">
        <h2 id="cms-publish" style={S.title}>Publish</h2>
        <div style={S.card}>
          <div style={{ fontSize: 12, color: '#bbb', marginBottom: 8 }}>
            Live: {site.live ? <>since {new Date(site.live.decidedAt).toLocaleString()}, approved by {site.live.approver} (receipt {site.live.receiptId})</> : 'not published yet'}
          </div>
          {!site.pending
            ? <button style={S.btnPrimary} disabled={!!busy} onClick={publish}>{busy === 'publish' ? 'Rebuilding and running the quality gate…' : 'Publish (rebuild + quality gate)'}</button>
            : <>
              <div style={{ fontSize: 12, marginBottom: 8 }}>Waiting for approval: {site.pending.files} files, site root {site.pending.siteRoot.slice(0, 16)}…, gate {site.pending.meta?.gate ? (site.pending.meta.gate.ok ? 'passed' : 'failed') : 'not run'}.</div>
              <div style={S.row}>
                <div style={{ minWidth: 220 }}><Field id="cms-approver" label="Your name (recorded in the receipt)" value={approver} onChange={setApprover} /></div>
                <button style={{ ...S.btnGo, alignSelf: 'flex-end' }} disabled={!approver.trim() || !!busy} onClick={approve}>{busy === 'approve' ? 'Publishing…' : 'Approve & publish'}</button>
                <button style={{ ...S.btn, alignSelf: 'flex-end' }} disabled={!!busy} onClick={reject}>Reject</button>
              </div>
            </>}
        </div>
      </section>}
    </div>
  );
}
