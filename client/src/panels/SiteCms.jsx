import React, { useCallback, useEffect, useState } from 'react';

// Site CMS: staff edit pages section by section (text per language, item numbers, images), clinics, providers and
// hotel properties; upload images (alt text required in every language); rebuild a preview and share it with a signed,
// expiring, read-only link; publish (rebuild + quality gate → a pending deploy), approve (the approver is the signed-in
// token's user, or "local"), and restore an earlier release (a new pending deploy, approved and receipted as usual).
const S = {
  container: { padding: 20, color: '#e0e0e8', fontFamily: 'system-ui, sans-serif' },
  section: { marginBottom: 24 },
  title: { fontSize: 14, fontWeight: 600, color: '#a78bfa', margin: '0 0 12px', letterSpacing: 0.5 },
  sub: { fontSize: 12, fontWeight: 600, color: '#c4b5fd', margin: '12px 0 6px' },
  card: { background: '#12121f', border: '1px solid #222', borderRadius: 8, padding: 14, marginBottom: 10 },
  row: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  btn: { padding: '6px 14px', minHeight: 28, border: '1px solid #444', borderRadius: 6, background: '#1a1a2e', color: '#ddd', cursor: 'pointer', fontSize: 12 },
  btnSm: { padding: '2px 8px', minWidth: 28, minHeight: 28, border: '1px solid #444', borderRadius: 6, background: '#1a1a2e', color: '#ddd', cursor: 'pointer', fontSize: 12 },
  btnPrimary: { padding: '6px 14px', minHeight: 28, border: 'none', borderRadius: 6, background: '#a78bfa', color: '#111', cursor: 'pointer', fontSize: 12, fontWeight: 600 },
  btnGo: { padding: '8px 16px', border: 'none', borderRadius: 6, background: '#22c55e', color: '#06210f', cursor: 'pointer', fontSize: 13, fontWeight: 700 },
  input: { padding: '6px 10px', border: '1px solid #555', borderRadius: 6, background: '#0a0a14', color: '#e0e0e8', fontSize: 12, width: '100%', boxSizing: 'border-box' },
  label: { display: 'block', fontSize: 11, color: '#aaa', margin: '8px 0 4px' },
  tab: on => ({ padding: '6px 12px', minHeight: 28, border: '1px solid ' + (on ? '#a78bfa' : '#444'), borderRadius: 6, background: on ? '#a78bfa20' : 'transparent', color: on ? '#c4b5fd' : '#bbb', cursor: 'pointer', fontSize: 12 }),
  item: on => ({ display: 'block', width: '100%', textAlign: 'left', padding: '8px 10px', marginBottom: 4, border: '1px solid ' + (on ? '#a78bfa' : '#2a2a3a'), borderRadius: 6, background: on ? '#a78bfa15' : '#0f0f1a', color: '#ddd', cursor: 'pointer', fontSize: 12 }),
  msg: ok => ({ fontSize: 12, padding: '8px 10px', borderRadius: 6, margin: '8px 0', background: ok ? '#22c55e15' : '#ef444415', color: ok ? '#86efac' : '#fca5a5', border: `1px solid ${ok ? '#22c55e40' : '#ef444440'}` }),
  badge: { display: 'inline-block', marginLeft: 6, padding: '1px 6px', borderRadius: 999, background: '#f59e0b22', border: '1px solid #f59e0b66', color: '#fcd34d', fontSize: 10, fontWeight: 600 },
  frame: { width: '100%', height: 520, border: '1px solid #333', borderRadius: 8, background: '#fff' },
  grid: { display: 'grid', gridTemplateColumns: 'minmax(160px, 220px) 1fr', gap: 14 },
  thumb: { width: 96, height: 72, objectFit: 'cover', borderRadius: 4, border: '1px solid #333', background: '#222' },
};

const api = async (method, path, body) => {
  const r = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || `HTTP ${r.status}`), { data });
  return data;
};
// a locale cell is a string, or a machine translation { text, needsReview: true } waiting for a person
const cell = x => (x && typeof x === 'object' ? x.text || '' : x || '');
const needsReview = (v, lang) => !!(v && typeof v === 'object' && v[lang] && typeof v[lang] === 'object' && v[lang].needsReview);
const anyReview = v => JSON.stringify(v || {}).includes('"needsReview":true');
const first = v => (typeof v === 'string' ? v : v && typeof v === 'object' ? cell(Object.values(v)[0]) : '');
const listToText = (arr, lang) => (arr || []).map(x => (typeof x === 'string' ? x : cell(x?.[lang]))).join(', ');
const textToList = (text, prev, lang) => text.split(',').map(s => s.trim()).filter(Boolean).map((s, i) => (prev?.[i] && typeof prev[i] === 'object' ? { ...prev[i], [lang]: s } : { [lang]: s }));
const loc = (v, lang) => (typeof v === 'string' ? v : cell(v?.[lang]));
const setLoc = (v, lang, s) => ({ ...(typeof v === 'object' && v ? v : typeof v === 'string' ? { en: v } : {}), [lang]: s });
// round 23: a town or district per language; the languages not typed here keep their name (the server fills them)
const setPlace = (v, lang, s) => ({ ...(typeof v === 'object' && v ? v : {}), [lang]: s });
const get = (o, path) => path.split('.').reduce((x, k) => (x == null ? x : x[k]), o);

function Field({ id, label, value, onChange, multiline, hint, review, type }) {
  return (
    <div>
      <label htmlFor={id} style={S.label}>{label}{review && <span style={S.badge} title="Machine-translated: check it and save to mark it reviewed">needs review</span>}</label>
      {multiline
        ? <textarea id={id} rows={3} style={S.input} value={value} onChange={e => onChange(e.target.value)} aria-describedby={hint ? `${id}-hint` : undefined} />
        : <input id={id} type={type || 'text'} style={S.input} value={value} onChange={e => onChange(e.target.value)} aria-describedby={hint ? `${id}-hint` : undefined} />}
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
      <Field id="c-name" label={`Name (${lang})`} value={loc(data.name, lang)} review={needsReview(data.name, lang)} onChange={v => set({ ...data, name: setLoc(data.name, lang, v) })} />
      <Field id="c-street" label="Street" value={a.street || ''} onChange={v => set({ ...data, address: { ...a, street: v } })} />
      <div style={{ ...S.row, alignItems: 'flex-start' }}>
        <div style={{ flex: 2 }}><Field id="c-city" label={`City (${lang})`} value={loc(a.city, lang)} onChange={v => set({ ...data, address: { ...a, city: setPlace(a.city, lang, v) } })} /></div>
        <div style={{ flex: 1 }}><Field id="c-region" label="State / region" value={a.region || ''} onChange={v => set({ ...data, address: { ...a, region: v } })} /></div>
        <div style={{ flex: 1 }}><Field id="c-postal" label="Postal code" value={a.postalCode || ''} onChange={v => set({ ...data, address: { ...a, postalCode: v } })} /></div>
      </div>
      <div style={{ ...S.row, alignItems: 'flex-start' }}>
        <div style={{ flex: 1 }}><Field id="c-district" label={`District (${lang})`} value={loc(a.district, lang)} onChange={v => set({ ...data, address: { ...a, district: setPlace(a.district, lang, v) } })} /></div>
        <div style={{ flex: 2 }}><Field id="c-aliases" label="Other names for this place (comma separated)" value={(data.aliases || []).join(', ')} onChange={v => set({ ...data, aliases: v.split(',').map(s => s.trimStart()) })} hint="Old names and other spellings people search for, e.g. Chittagong for Chattogram. Visitors never see them; the clinic finder matches them." /></div>
      </div>
      <Field id="c-phone" label="Phone" value={data.phone || ''} onChange={v => set({ ...data, phone: v })} />
      <Field id="c-hours" label="Opening hours" value={hours} onChange={v => set({ ...data, hours: parseHours(v) })} hint="e.g. Monday Tuesday Wednesday Thursday Friday 08:00-18:00; Saturday 09:00-13:00" />
      <Field id="c-services" label={`Services (${lang}, comma separated)`} value={listToText(data.services, lang)} onChange={v => set({ ...data, services: textToList(v, data.services, lang) })} />
      <Field id="c-text" label={`Description (${lang})`} multiline value={loc(data.text, lang)} review={needsReview(data.text, lang)} onChange={v => set({ ...data, text: setLoc(data.text, lang, v) })} />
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
      <Field id="p-bio" label={`Bio (${lang})`} multiline value={loc(data.bio, lang)} review={needsReview(data.bio, lang)} onChange={v => set({ ...data, bio: setLoc(data.bio, lang, v) })} />
    </>
  );
}

function PropertyForm({ data, lang, set }) {
  const a = data.address || {};
  return (
    <>
      <Field id="h-name" label="Name" value={first(data.name)} onChange={v => set({ ...data, name: v })} />
      <div style={{ ...S.row, alignItems: 'flex-start' }}>
        <div style={{ flex: 2 }}><Field id="h-street" label="Street" value={a.street || ''} onChange={v => set({ ...data, address: { ...a, street: v } })} /></div>
        <div style={{ flex: 1 }}><Field id="h-city" label={`City (${lang})`} value={loc(a.city, lang)} onChange={v => set({ ...data, address: { ...a, city: setPlace(a.city, lang, v) } })} /></div>
        <div style={{ flex: 1 }}><Field id="h-country" label="Country code" value={a.country || ''} onChange={v => set({ ...data, address: { ...a, country: v.toUpperCase().slice(0, 2) } })} /></div>
      </div>
      <Field id="h-code" label="Booking code (sent to the booking engine)" value={data.bookingCode || ''} onChange={v => set({ ...data, bookingCode: v })} />
      <Field id="h-text" label={`Description (${lang})`} multiline value={loc(data.text, lang)} review={needsReview(data.text, lang)} onChange={v => set({ ...data, text: setLoc(data.text, lang, v) })} />
    </>
  );
}

// One section: its own text fields (per language), its items' fields, numbers, image. Saves only what changed.
function SectionEditor({ slug, page, section, fields, lang, locales, images, onSaved, run }) {
  const [draft, setDraft] = useState({});
  useEffect(() => setDraft({}), [section.id, page.id]);
  const f = fields[section.type] || {};
  const dot = p => p.replace(/\[(\d+)\]/g, '.$1');
  const val = path => (path in draft ? draft[path] : (() => { const parts = dot(path).split('.'); const v = get(section, parts.slice(0, -1).join('.')); return v == null ? '' : typeof v === 'object' ? cell(v[parts.at(-1)]) : v; })());
  const num = path => (path in draft ? draft[path] : get(section, dot(path)) ?? '');
  const put = (path, v) => setDraft(d => ({ ...d, [path]: v }));
  const save = () => run('section', async () => {
    const set = Object.fromEntries(Object.entries(draft).map(([k, v]) => [k, /\.(sleeps|sizeM2|from)$/.test(k) ? Number(v) : v]));
    await api('PATCH', `/api/sites/cms/${slug}/pages/${page.id}/sections/${section.id}`, { set });
    setDraft({}); await onSaved('Section saved. Rebuild the preview to see it.');
  });
  const imagePick = (prefix, current) => images.length > 0 && (
    <div>
      <label htmlFor={`img-${prefix}`} style={S.label}>Image</label>
      <select id={`img-${prefix}`} style={S.input} value={(draft[`${prefix}image`]?.src) ?? current?.src ?? ''} onChange={e => put(`${prefix}image`, e.target.value ? { src: e.target.value } : null)}>
        <option value="">{current?.src ? `Keep ${current.src}` : 'No image'}</option>
        {images.map(im => <option key={im.src} value={im.src}>{im.src} — {cell(im.alt[lang]) || first(im.alt)}</option>)}
      </select>
    </div>
  );
  return (
    <div>
      <div style={S.sub}>{section.type} · {section.id}</div>
      {(f.text || []).map(k => <Field key={k} id={`s-${k}`} label={`${k} (${lang})`} multiline={['text', 'body', 'notice'].includes(k)} value={val(`${k}.${lang}`)} review={needsReview(section[k], lang)} onChange={v => put(`${k}.${lang}`, v)} />)}
      {f.cta && section.cta && <Field id="s-cta" label={`Button / link text (${lang})`} value={val(`cta.label.${lang}`)} review={needsReview(section.cta?.label, lang)} onChange={v => put(`cta.label.${lang}`, v)} />}
      {f.image && section.image && <Field id="s-alt" label={`Image alt text (${lang})`} value={val(`image.alt.${lang}`)} review={needsReview(section.image?.alt, lang)} onChange={v => put(`image.alt.${lang}`, v)} />}
      {f.image && imagePick('', section.image)}
      {f.source && <div style={{ fontSize: 11, color: '#999', marginTop: 8 }}>This section lists the {f.source} collection: edit its entries in the {f.source} tab.</div>}
      {f.items && (section.items || []).map((it, i) => (
        <details key={i} style={{ ...S.card, padding: 8, marginTop: 8 }}>
          <summary style={{ cursor: 'pointer', fontSize: 12 }}>Item {i + 1}: {cell(it.title?.[lang]) || cell(it.q?.[lang]) || first(it.title) || first(it.name) || first(it.caption) || '(untitled)'}{anyReview(it) && <span style={S.badge}>needs review</span>}</summary>
          {f.items.text.map(k => <Field key={k} id={`i${i}-${k}`} label={`${k} (${lang})`} multiline={['text', 'a', 'quote'].includes(k)} value={val(`items[${i}].${k}.${lang}`)} review={needsReview(it[k], lang)} onChange={v => put(`items[${i}].${k}.${lang}`, v)} />)}
          {(f.items.numbers || []).map(k => <Field key={k} id={`i${i}-${k}`} type="number" label={k === 'price.from' ? 'Price from' : k} value={String(num(`items[${i}].${k}`))} onChange={v => put(`items[${i}].${k}`, v)} />)}
          {f.items.image && it.image && <Field id={`i${i}-alt`} label={`Image alt text (${lang})`} value={val(`items[${i}].image.alt.${lang}`)} review={needsReview(it.image?.alt, lang)} onChange={v => put(`items[${i}].image.alt.${lang}`, v)} />}
          {f.items.image && imagePick(`items[${i}].`, it.image)}
        </details>
      ))}
      <div style={{ ...S.row, marginTop: 12 }}>
        <button style={S.btnPrimary} disabled={!Object.keys(draft).length} onClick={save}>Save section</button>
        {locales.length > 1 && <span style={{ fontSize: 11, color: '#888' }}>Fill every language: a page never falls back to another language. Saving a machine translation marks it reviewed.</span>}
      </div>
    </div>
  );
}

function PagesTab({ site, slug, lang, fields, addable, reload, run, setMsg }) {
  const pages = site.collections.pages;
  const [pid, setPid] = useState(pages[0]?.id || '');
  const [sid, setSid] = useState('');
  const [addType, setAddType] = useState(addable[0] || 'intro');
  const page = pages.find(p => p.id === pid)?.data;
  const section = page?.sections?.find(s => s.id === sid);
  const move = (i, d) => run('order', async () => { const ids = page.sections.map(s => s.id); const [x] = ids.splice(i, 1); ids.splice(i + d, 0, x); await api('POST', `/api/sites/cms/${slug}/pages/${pid}/order`, { order: ids }); await reload(); });
  const remove = s => run('remove', async () => { if (!window.confirm(`Remove the ${s.type} section "${loc(s.title, lang) || s.id}" from this page?`)) return; await api('DELETE', `/api/sites/cms/${slug}/pages/${pid}/sections/${s.id}`); setSid(''); await reload(); });
  const add = () => run('add', async () => { const r = await api('POST', `/api/sites/cms/${slug}/pages/${pid}/sections`, { type: addType, after: sid || undefined }); await reload(); setSid(r.page.sections.at(sid ? r.page.sections.findIndex(s => s.id === sid) + 1 : -1).id); setMsg({ ok: true, text: 'Section added. Fill its title in every language before the preview will build.' }); });
  return (
    <div style={S.grid}>
      <div>
        <label htmlFor="cms-page" style={S.label}>Page</label>
        <select id="cms-page" style={S.input} value={pid} onChange={e => { setPid(e.target.value); setSid(''); }}>
          {pages.map(p => <option key={p.id} value={p.id}>{loc(p.data.title, lang) || p.id}{anyReview(p.data) ? ' (needs review)' : ''}</option>)}
        </select>
        <div style={S.sub}>Sections</div>
        <ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {(page?.sections || []).map((s, i) => (
            <li key={s.id} style={{ ...S.row, gap: 4, flexWrap: 'nowrap', marginBottom: 4 }}>
              <button style={{ ...S.item(sid === s.id), marginBottom: 0, flex: 1 }} aria-pressed={sid === s.id} onClick={() => setSid(s.id)}>{s.type}: {loc(s.title, lang) || s.id}{anyReview(s) && <span style={S.badge}>review</span>}</button>
              <button style={S.btnSm} aria-label={`Move ${s.id} up`} disabled={i <= 1} onClick={() => move(i, -1)}>↑</button>
              <button style={S.btnSm} aria-label={`Move ${s.id} down`} disabled={i === 0 || i === page.sections.length - 1} onClick={() => move(i, 1)}>↓</button>
              <button style={S.btnSm} aria-label={`Remove ${s.id}`} disabled={i === 0} onClick={() => remove(s)}>×</button>
            </li>
          ))}
        </ol>
        <div style={{ ...S.row, marginTop: 8, flexWrap: 'nowrap' }}>
          <label htmlFor="cms-add" className="sr-only" style={{ position: 'absolute', left: -9999 }}>Section type to add</label>
          <select id="cms-add" style={{ ...S.input, width: 'auto' }} value={addType} onChange={e => setAddType(e.target.value)}>{addable.map(t => <option key={t} value={t}>{t}</option>)}</select>
          <button style={S.btn} disabled={!page} onClick={add}>+ Add</button>
        </div>
      </div>
      <div style={S.card}>
        {!section ? <div style={{ fontSize: 12, color: '#888' }}>Choose a section to edit.</div>
          : <SectionEditor slug={slug} page={page} section={section} fields={fields} lang={lang} locales={site.locales} images={site.images} run={run} onSaved={async text => { await reload(); setMsg({ ok: true, text }); }} />}
      </div>
    </div>
  );
}

function ImagesTab({ site, slug, reload, run, setMsg }) {
  const [file, setFile] = useState(null);
  const [alt, setAlt] = useState({});
  const upload = () => run('upload', async () => {
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) throw new Error('Images can be at most 4 MB.');
    const data = await new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = fail; r.readAsDataURL(file); });
    const r = await api('POST', `/api/sites/cms/${slug}/images`, { name: file.name, mime: file.type, data, alt });
    setFile(null); setAlt({}); await reload(); setMsg({ ok: true, text: `Uploaded ${r.src} (${r.width}×${r.height}). Pick it in a section's Image field.` });
  });
  return (
    <div style={S.card}>
      <label htmlFor="img-file" style={S.label}>Image (JPEG or PNG, up to 4 MB)</label>
      <input id="img-file" type="file" accept="image/jpeg,image/png" onChange={e => setFile(e.target.files?.[0] || null)} />
      {site.locales.map(l => <Field key={l} id={`img-alt-${l}`} label={`Alt text (${l}) — what the image shows`} value={alt[l] || ''} onChange={v => setAlt({ ...alt, [l]: v })} />)}
      <div style={{ ...S.row, marginTop: 10 }}>
        <button style={S.btnPrimary} disabled={!file || site.locales.some(l => !(alt[l] || '').trim())} onClick={upload}>Upload</button>
        <span style={{ fontSize: 11, color: '#888' }}>Alt text is required in every language.</span>
      </div>
      <div style={S.sub}>Uploaded ({site.images.length})</div>
      <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexWrap: 'wrap', gap: 10 }}>
        {site.images.map(im => <li key={im.src} style={{ fontSize: 11, maxWidth: 140 }}><img src={`/api/sites/cms/${encodeURIComponent(slug)}/media/${encodeURIComponent(im.src)}`} alt={first(im.alt)} style={S.thumb} /><div>{im.src}</div></li>)}
      </ul>
    </div>
  );
}

// What a person must look at before publishing: sample facts the starter invented (edit them, or confirm they are
// true), strings with no text in a language yet, and English interface copies. Machine translations are listed too.
// Round 21: every line carries the control that fixes it (r.action from the server): Confirm, "Type it" (the text right
// here), or a button that opens the Site settings control (emergency number, form address, translations). No line
// points at something the CMS cannot do.
const KIND_LABEL = { photos: 'Add real photos', placeholder: 'Sample fact', translate: 'Not translated', ui: 'Interface in English', review: 'Machine translation', native: 'Native review', language: 'Language', emergency: 'Emergency number', formUrl: 'Form address', claim: 'Claim', bidi: 'Hidden character', siteUrl: 'Site address', placeholderHost: 'Example address' };
const langName = code => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code; } catch { return code; } };
function TypeIt({ r, slug, run, reload, setMsg }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const id = `typeit-${r.collection}-${r.id}-${r.path}`.replace(/[^a-zA-Z0-9_-]/g, '-');
  const save = () => run('text', async () => { await api('PATCH', `/api/sites/cms/${slug}/text`, { collection: r.collection, id: r.id, path: r.path, value }); setOpen(false); setValue(''); await reload(); setMsg({ ok: true, text: 'Saved. Rebuild the preview to see it.' }); });
  if (!open) return <button style={S.btn} onClick={() => setOpen(true)}>{r.action.label}</button>;
  return (
    <span style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
      <label htmlFor={id} style={{ position: 'absolute', left: -9999 }}>Text</label>
      <input id={id} style={{ ...S.input, width: 220 }} value={value} autoFocus onChange={e => setValue(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && value.trim()) save(); }} />
      <button style={S.btnPrimary} disabled={!value.trim()} onClick={save}>Save</button>
      <button style={S.btnSm} aria-label="Cancel" onClick={() => setOpen(false)}>×</button>
    </span>
  );
}
// Round 24: "Confirm all N" on more than 20 sample facts asks the owner to type N first (the server refuses it otherwise)
function ConfirmCount({ r, onConfirm }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const n = r.action.typeCount;
  const id = `count-${r.field}-${n}`.replace(/[^a-zA-Z0-9_-]/g, '-');
  if (!open) return <button style={S.btn} onClick={() => setOpen(true)}>{r.action.label}</button>;
  return (
    <span style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
      <label htmlFor={id} style={{ fontSize: 11 }}>Type {n} to confirm</label>
      <input id={id} style={{ ...S.input, width: 70 }} inputMode="numeric" value={value} autoFocus onChange={e => setValue(e.target.value)} />
      <button style={S.btnPrimary} disabled={value.trim() !== String(n)} onClick={() => onConfirm(r, value.trim())}>Confirm all {n}</button>
      <button style={S.btnSm} aria-label="Cancel" onClick={() => setOpen(false)}>×</button>
    </span>
  );
}
function ReviewList({ review: raw, slug, run, reload, setMsg, onPhotos, onOpen }) {
  // photos first: the server puts "add real photos" at the top while placeholder art remains; keep it there
  const review = [...raw.filter(r => r.kind === 'photos'), ...raw.filter(r => r.kind !== 'photos')];
  if (!review.length) return null;
  const confirm = (r, count) => run('confirm', async () => { await api('POST', `/api/sites/cms/${slug}/review/confirm`, r.group ? { field: r.field, items: r.items.map(x => ({ collection: x.collection, id: x.id, path: x.path })), ...(count ? { count } : {}) } : { collection: r.collection, id: r.id, path: r.path }); await reload(); setMsg({ ok: true, text: `Confirmed: ${r.label || r.path || r.id}. Rebuild the preview to see it.` }); });
  const claim = r => run('claim', async () => { await api('POST', `/api/sites/cms/${slug}/review/claim`, { key: r.action.key }); await reload(); setMsg({ ok: true, text: 'Confirmed as true for your business.' }); });
  const button = r => {
    const a = r.action;
    if (!a) return null;
    if (a.type === 'confirm' && a.typeCount) return <span style={{ display: 'flex', gap: 4 }}>{a.hoursFile && <button style={S.btn} onClick={() => onOpen?.(a.hoursFile)}>{a.hoursFile.label}</button>}<ConfirmCount r={r} onConfirm={confirm} /></span>;
    if (a.type === 'confirm' && a.hoursFile) return <span style={{ display: 'flex', gap: 4 }}><button style={S.btn} onClick={() => onOpen?.(a.hoursFile)}>{a.hoursFile.label}</button><button style={S.btn} onClick={() => confirm(r)}>{`Confirm all ${r.items.length}`}</button></span>;
    if (a.type === 'confirm') return <button style={S.btn} onClick={() => confirm(r)} title={r.kind === 'native' ? 'A native speaker has read these pages' : r.group ? `The sample ${r.field} is true for all ${r.items.length} items` : 'The sample is true for this business'}>{r.group ? `Confirm all ${r.items.length}` : 'Confirm'}</button>;
    if (a.type === 'claim') return <button style={S.btn} onClick={() => claim(r)} title="This is true for your business">Confirm</button>;
    if (a.type === 'images') return onPhotos ? <button style={S.btn} onClick={onPhotos}>{a.label}</button> : null;
    if (a.type === 'text') return <TypeIt r={r} slug={slug} run={run} reload={reload} setMsg={setMsg} />;
    // round 22: the booking address line also offers to take the booking form off the site
    if (a.remove?.type === 'removeBooking') return <span style={{ display: 'flex', gap: 4 }}><button style={S.btn} onClick={() => onOpen?.(a)}>{a.label}</button><button style={S.btn} onClick={() => run('booking', async () => { await api('POST', `/api/sites/cms/${slug}/settings/remove-booking`); await reload(); setMsg({ ok: true, text: 'The booking form is off the site. Rebuild the preview to see it.' }); })}>{a.remove.label}</button></span>;
    return <button style={S.btn} onClick={() => onOpen?.(a)}>{a.label}</button>;
  };
  return (
    <details style={{ marginTop: 10 }} open={review.some(r => r.kind && r.kind !== 'review')}>
      <summary style={{ fontSize: 12, cursor: 'pointer', color: '#bbb' }}>Review list ({review.length})</summary>
      <ul style={{ listStyle: 'none', padding: 0, margin: '8px 0 0', maxHeight: 320, overflow: 'auto', fontSize: 12 }}>
        {review.map((r, i) => (
          <li key={i} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '4px 0', borderBottom: '1px solid #333', opacity: r.blocking === false ? 0.75 : 1 }}>
            <span style={{ ...S.badge, minWidth: 120 }}>{KIND_LABEL[r.kind || 'review'] || r.kind}</span>
            {/* round 20: the owner reads the server's plain sentence; where it lives (collection, path) is only a tooltip */}
            <span style={{ flex: 1 }} title={r.kind === 'photos' ? undefined : [r.collection, r.id, r.path].filter(Boolean).join(' / ')}>
              {r.message || (r.kind === 'photos' ? <>{r.label}. Upload them in the Images tab (alt text in every language) and pick them in each section.</> : r.label || r.kind)}
              {/* round 23: a language's untranslated texts are one line; the first ones can still be typed one by one */}
              {r.texts?.length > 0 && <details style={{ marginTop: 4 }}><summary style={{ cursor: 'pointer', color: '#999' }}>Show {r.texts.length < (r.textCount || 0) ? `the first ${r.texts.length} of ${r.textCount}` : `all ${r.texts.length}`} texts</summary>
                <ul style={{ listStyle: 'none', padding: 0, margin: '4px 0 0' }}>{r.texts.map(x => <li key={`${x.collection}/${x.id}/${x.path}`} style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '2px 0' }}><span style={{ flex: 1 }}>“{String(x.text || '').slice(0, 80)}”</span><TypeIt r={{ ...x, action: { label: 'Type it' } }} slug={slug} run={run} reload={reload} setMsg={setMsg} /></li>)}</ul></details>}
            </span>
            {button(r)}
          </li>))}
      </ul>
      <div style={{ fontSize: 11, color: '#888', marginTop: 6 }}>Publishing waits until every sample fact is edited or confirmed and every string has text in each language (or that language is published in English for now). Each line has the button that fixes it.</div>
    </details>
  );
}

// Round 21: the settings a brief used to be the only place for. The emergency number (and the owner's confirmation that
// it is right), the address each form sends to, and per language: a translation file (export, fill, import with a
// preview) and "Publish in English for now". Every change here is recorded with who made it.
const readFile = file => new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = fail; r.readAsText(file, 'utf-8'); });
function SiteSettings({ site, slug, run, reload, setMsg, focus, open, setOpen }) {
  const st = site.settings || {};
  const [num, setNum] = useState(st.emergency?.given || '');
  const [sure, setSure] = useState(false);
  const [urls, setUrls] = useState({ requestUrl: st.requestUrl || '', bookingUrl: st.bookingUrl || '' });
  // round 22: the site's public address (search engines and shared links use it); a placeholder name blocks publishing
  const [siteUrl, setSiteUrl] = useState(st.siteUrl?.set ? st.siteUrl.url : '');
  const [tLang, setTLang] = useState(focus?.locale || site.locales.find(l => l !== 'en') || site.locales[0]);
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  useEffect(() => { setNum(st.emergency?.given || ''); setUrls({ requestUrl: st.requestUrl || '', bookingUrl: st.bookingUrl || '' }); setSiteUrl(st.siteUrl?.set ? st.siteUrl.url : ''); }, [slug, st.emergency?.given, st.requestUrl, st.bookingUrl, st.siteUrl?.url]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (focus?.locale) setTLang(focus.locale); const el = focus && document.getElementById(focus.type === 'emergency' ? 'set-emergency' : focus.type === 'formUrl' ? `set-${focus.field}` : focus.type === 'siteUrl' ? 'set-siteUrl' : focus.type === 'hoursFile' ? 'set-hfile' : 'set-tlang'); if (el) { el.scrollIntoView({ block: 'center' }); el.focus(); } }, [focus]);
  const saveNumber = () => run('emergency', async () => { const r = await api('POST', `/api/sites/cms/${slug}/settings/emergency`, { number: num, confirm: sure }); await reload(); setSure(false); setMsg({ ok: !r.emergency.blocked, text: r.emergency.blocked ? r.messages.join(' ') : `Emergency number saved${r.emergency.override ? ' and confirmed as right for your business' : ''}. Rebuild the preview to see it.` }); });
  const saveSiteUrl = () => run('siteurl', async () => { const r = await api('POST', `/api/sites/cms/${slug}/settings/site-url`, { url: siteUrl }); await reload(); setMsg({ ok: true, text: `Site address saved: ${r.url}. Search engines and shared links will use it once you publish.` }); });
  const saveUrl = field => run('url', async () => { await api('POST', `/api/sites/cms/${slug}/settings/form-url`, { field, url: urls[field] }); await reload(); setMsg({ ok: true, text: 'Address saved.' }); });
  const englishNow = (code, on) => run('english', async () => { await api('POST', `/api/sites/cms/${slug}/settings/english-for-now`, { locale: code, on }); await reload(); setMsg({ ok: true, text: on ? `${langName(code)} will be published in English for now, out of the language menu until it is translated.` : `${langName(code)} waits for its translation again before publishing.` }); });
  const doImport = apply => run('import', async () => {
    if (!file) return;
    const content = await readFile(file);
    const format = /\.(xlf|xliff)$/i.test(file.name) ? 'xliff' : 'csv';
    const r = await api('POST', `/api/sites/cms/${slug}/translations/${tLang}/import`, { format, content, apply });
    setPreview(apply ? null : r);
    if (apply) { setFile(null); await reload(); setMsg({ ok: !r.refused?.length, text: `${r.changed} ${langName(tLang)} text(s) imported; ${r.missingAfter} still to translate.${r.refused?.length ? ` ${r.refusedMessage}` : ''}` }); }
  });
  const exportHref = fmt => `/api/sites/cms/${encodeURIComponent(slug)}/translations/${encodeURIComponent(tLang)}/export?format=${fmt}`;
  // round 24: opening hours per clinic (export one line per clinic, fill the "hours" column, preview, import)
  const [hFile, setHFile] = useState(null);
  const [hPreview, setHPreview] = useState(null);
  const hasClinics = (site.collections?.clinics || []).length > 0;
  const doHours = apply => run('hours', async () => {
    if (!hFile) return;
    const r = await api('POST', `/api/sites/cms/${slug}/hours/import`, { content: await readFile(hFile), apply });
    setHPreview(apply ? null : r);
    if (apply) { setHFile(null); await reload(); setMsg({ ok: !r.refused?.length, text: `Opening hours imported for ${r.changed} clinic(s); ${r.missingAfter} still have sample hours.${r.refused?.length ? ` ${r.refusedMessage}` : ''}` }); }
  });
  return (
    <details style={{ marginTop: 10 }} open={open} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary style={{ fontSize: 12, cursor: 'pointer', color: '#bbb' }}>Site settings and translations</summary>
      <div style={{ ...S.card, marginTop: 8 }}>
        <div style={S.sub}>Site address</div>
        <Field id="set-siteUrl" label="Your site's public web address (https://…)" value={siteUrl} onChange={setSiteUrl} hint={st.siteUrl?.set ? `Search engines and shared links use ${st.siteUrl.url}.` : `Not set yet: ${st.siteUrl?.message || 'no address is given yet'}. Publishing waits until it is set.`} />
        <button style={{ ...S.btnPrimary, marginTop: 6 }} disabled={!siteUrl.trim()} onClick={saveSiteUrl}>Save site address</button>
        {st.emergency && <>
          <div style={S.sub}>Emergency number</div>
          <Field id="set-emergency" label="The number visitors are told to call in an emergency" value={num} onChange={setNum} hint={st.emergency.override ? `Confirmed as right for your business${st.emergency.confirmedBy ? ` by ${st.emergency.confirmedBy}` : ''}.` : 'Digits only (a + in front is fine). It is printed on every page.'} />
          <div style={{ ...S.row, marginTop: 6 }}>
            <input id="set-emergency-sure" type="checkbox" checked={sure} onChange={e => setSure(e.target.checked)} />
            <label htmlFor="set-emergency-sure" style={{ fontSize: 12 }}>This number is right for my business (recorded as your word)</label>
            <button style={S.btnPrimary} disabled={!num.trim()} onClick={saveNumber}>Save number</button>
          </div>
        </>}
        {['requestUrl', 'bookingUrl'].filter(f => st[f] != null).map(f => (
          <div key={f}>
            <div style={S.sub}>{f === 'requestUrl' ? 'Request form address' : 'Booking address'}</div>
            <Field id={`set-${f}`} label={f === 'requestUrl' ? 'Where appointment requests are sent (public https address)' : 'Where the booking form sends visitors (public https address)'} value={urls[f]} onChange={v => setUrls({ ...urls, [f]: v })} />
            <button style={{ ...S.btnPrimary, marginTop: 6 }} disabled={!urls[f].trim()} onClick={() => saveUrl(f)}>Save address</button>
          </div>))}
        {hasClinics && <>
          <div style={S.sub}>Opening hours</div>
          <div style={S.row}>
            <a style={S.btn} href={`/api/sites/cms/${encodeURIComponent(slug)}/hours/export`} download>Export hours CSV</a>
            <label htmlFor="set-hfile" style={{ fontSize: 12 }}>Filled file</label>
            <input id="set-hfile" type="file" accept=".csv,text/csv" onChange={e => { setHFile(e.target.files?.[0] || null); setHPreview(null); }} />
            <button style={S.btn} disabled={!hFile} onClick={() => doHours(false)}>Preview import</button>
            {hPreview && hPreview.changed > 0 && <button style={S.btnPrimary} onClick={() => doHours(true)}>Import hours for {hPreview.changed} clinic(s)</button>}
          </div>
          <div style={{ fontSize: 11, color: '#888', margin: '4px 0' }}>One line per clinic. Type its hours in the "hours" column, like Mon–Fri 08:00–17:00; Sat 09:00–13:00 (the "sample" column shows the hours we filled in). Imported hours are your own, so those clinics leave the Review list.</div>
          {hPreview && <div role="status" style={{ fontSize: 11, marginTop: 6 }}>
            {hPreview.changed} clinic(s) change, {hPreview.unchanged} unchanged, {hPreview.skipped} left empty{hPreview.refused?.length ? `, ${hPreview.refused.length} line(s) that will not be imported` : ''}.
            <ul style={{ maxHeight: 160, overflow: 'auto', paddingLeft: 18 }}>{hPreview.changes.slice(0, 50).map(c => <li key={c.key}>{c.clinic}: <s>{c.before || '(sample)'}</s> → {c.after}</li>)}</ul>
            {hPreview.refused?.length > 0 && <ul style={{ maxHeight: 160, overflow: 'auto', paddingLeft: 18, color: '#f99' }}>{hPreview.refused.slice(0, 50).map(x => <li key={`${x.line}-${x.key}`}>{x.message}</li>)}</ul>}
          </div>}
        </>}
        <div style={S.sub}>Translations</div>
        <div style={S.row}>
          <label htmlFor="set-tlang" style={{ fontSize: 12 }}>Language</label>
          <select id="set-tlang" style={{ ...S.input, width: 'auto' }} value={tLang} onChange={e => { setTLang(e.target.value); setPreview(null); }}>{site.locales.map(l => <option key={l} value={l}>{langName(l)}</option>)}</select>
          <a style={S.btn} href={exportHref('csv')} download>Export CSV</a>
          <a style={S.btn} href={exportHref('xliff')} download>Export XLIFF</a>
        </div>
        <div style={{ fontSize: 11, color: '#888', margin: '4px 0' }}>Every text of the language, with its English source and a note on where it appears. Fill the "current" column (or the XLIFF targets) and import the file here; you see the changes before anything is saved.</div>
        <div style={S.row}>
          <label htmlFor="set-tfile" style={{ fontSize: 12 }}>Filled file</label>
          <input id="set-tfile" type="file" accept=".csv,.xlf,.xliff,text/csv,application/xliff+xml" onChange={e => { setFile(e.target.files?.[0] || null); setPreview(null); }} />
          <button style={S.btn} disabled={!file} onClick={() => doImport(false)}>Preview import</button>
          {preview && preview.changed > 0 && <button style={S.btnPrimary} onClick={() => doImport(true)}>Import {preview.changed} change(s)</button>}
        </div>
        {preview && <div role="status" style={{ fontSize: 11, marginTop: 6 }}>
          {preview.changed} change(s), {preview.unchanged} unchanged, {preview.skipped} left empty{preview.refused?.length ? `, ${preview.refused.length} line(s) that will not be imported` : ''}.
          <ul style={{ maxHeight: 160, overflow: 'auto', paddingLeft: 18 }}>{preview.changes.slice(0, 50).map(c => <li key={c.key}>{c.context}: <s>{c.before || '(empty)'}</s> → {c.after}</li>)}</ul>
          {/* round 22: each line that cannot be used, with its line number and why; the other lines still import */}
          {preview.refused?.length > 0 && <ul style={{ maxHeight: 160, overflow: 'auto', paddingLeft: 18, color: '#f99' }}>{preview.refused.slice(0, 50).map(x => <li key={`${x.line}-${x.key}`}>{x.message}</li>)}</ul>}
        </div>}
        <div style={{ ...S.row, marginTop: 8 }}>
          {site.locales.filter(l => l !== 'en').map(l => {
            const on = !!st.englishForNow?.[l];
            return <span key={l} style={{ fontSize: 12 }}>
              <input id={`set-efn-${l}`} type="checkbox" checked={on} onChange={e => englishNow(l, e.target.checked)} />{' '}
              <label htmlFor={`set-efn-${l}`}>Publish {langName(l)} in English for now{on && st.hiddenLocales?.includes(l) ? ' (out of the language menu until translated)' : ''}</label>
            </span>;
          })}
        </div>
      </div>
    </details>
  );
}

// "New site from brief": three short steps → POST /api/sites/cms { slug, brief }. Facts left empty are filled with
// marked samples (shown in the review list), never silently.
const VERTICAL_CHOICES = [['hospitality', 'Hotel or hotel group'], ['clinic', 'Clinic or practice'], ['restaurant', 'Restaurant'], ['professional', 'Professional services'], ['retail', 'Shop']];
const PHOTO_TYPES = ['image/jpeg', 'image/png'];
const PHOTO_MAX = 4 * 1024 * 1024;
const LOCATION_HINT = { hospitality: 'One hotel per line: Name | City | Country code (e.g. Aurelia Nice | Nice | FR)', clinic: 'One clinic per line: Name | Street | City | State/region | Postal code | Country code (optional)', restaurant: '', professional: '', retail: '' };
function BriefWizard({ busy, run, onCreated }) {
  const [step, setStep] = useState(0);
  const [b, setB] = useState({ slug: '', vertical: 'hospitality', name: '', locales: 'en', tagline: '', phone: '', email: '', street: '', city: '', region: '', postalCode: '', country: '', url: '', siteUrl: '', locations: '', emergency: '', emergencySure: false });
  const [photos, setPhotos] = useState({});
  const set = (k, v) => setB({ ...b, [k]: v });
  const brief = () => {
    const locales = b.locales.split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
    const out = { vertical: b.vertical, brand: { name: b.name.trim(), ...(b.tagline.trim() ? { tagline: b.tagline.trim() } : {}) }, locales: locales.length ? locales : ['en'] };
    const address = Object.fromEntries(['street', 'city', 'region', 'postalCode', 'country'].map(k => [k, b[k].trim()]).filter(([, v]) => v));
    if (address.country) address.country = address.country.toUpperCase();
    out.contact = { ...(b.phone.trim() ? { phone: b.phone.trim() } : {}), ...(b.email.trim() ? { email: b.email.trim() } : {}), ...(Object.keys(address).length ? { address } : {}) };
    const urlKey = { hospitality: 'bookingUrl', clinic: 'requestUrl', restaurant: 'reservationsUrl' }[b.vertical];
    if (urlKey && b.url.trim()) out[urlKey] = b.url.trim();
    // round 22: the site's own public address (canonical links, sitemap); empty: set it later in Site settings
    if (b.siteUrl.trim()) out.siteUrl = b.siteUrl.trim();
    // round 21: the emergency number visitors are told to call (clinics), and the owner's word that it is right
    if (b.vertical === 'clinic' && b.emergency.trim()) { out.emergencyNumber = b.emergency.trim(); if (b.emergencySure) out.emergencyNumberOverride = true; }
    const rows = b.locations.split('\n').map(l => l.split('|').map(x => x.trim())).filter(r => r[0]);
    if (b.vertical === 'hospitality' && rows.length) out.properties = rows.map(([name, city, country]) => ({ name, city, ...(country ? { country: country.toUpperCase() } : {}) }));
    if (b.vertical === 'clinic' && rows.length) out.clinics = rows.map(([name, street, city, region, postalCode, country]) => ({ name, street, city, ...(region ? { region } : {}), ...(postalCode ? { postalCode } : {}), ...(country ? { country: country.toUpperCase() } : {}) }));
    return out;
  };
  const urlLabel = { hospitality: 'Booking engine URL (https)', clinic: 'Appointment request receiver URL (https, BAA-covered)', restaurant: 'Table reservations URL (https, optional)' }[b.vertical];
  // photos first: real photos replace the placeholder art at creation (hero + one per hotel/clinic row)
  const localeList = (() => { const l = b.locales.split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(Boolean); return l.length ? l : ['en']; })();
  const rows = b.locations.split('\n').map(l => l.split('|').map(x => x.trim())).filter(r => r[0]);
  const slots = [['hero', 'Main photo (home page)'], ...(b.vertical === 'hospitality' ? rows.map((r, i) => [`property#${i}`, `Hotel: ${r[0]}`]) : b.vertical === 'clinic' ? rows.map((r, i) => [`clinic#${i}`, `Clinic: ${r[0]}`]) : [])];
  const photoProblems = Object.entries(photos).flatMap(([slot, p]) => !p?.file ? [] : [
    ...(!PHOTO_TYPES.includes(p.file.type) ? [`${slot}: ${p.file.name} is not a JPEG or PNG`] : []),
    ...(p.file.size > PHOTO_MAX ? [`${slot}: ${p.file.name} is over 4 MB`] : []),
    ...localeList.filter(l => !(p.alt?.[l] || '').trim()).map(l => `${slot}: describe the photo in ${l} (alt text)`),
  ]);
  const setPhoto = (slot, patch) => setPhotos(ps => ({ ...ps, [slot]: { ...(ps[slot] || { alt: {} }), ...patch } }));
  const create = () => run('create', async () => {
    const r = await api('POST', '/api/sites/cms', { slug: b.slug, brief: brief() });
    const failed = [];
    for (const [slot, p] of Object.entries(photos)) {
      if (!p?.file) continue;
      try {
        const data = await new Promise((ok, fail) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(',')[1]); fr.onerror = fail; fr.readAsDataURL(p.file); });
        await api('POST', `/api/sites/cms/${b.slug}/images`, { name: p.file.name, mime: p.file.type, data, alt: Object.fromEntries(localeList.map(l => [l, p.alt[l].trim()])), attach: slot });
      } catch (e) { failed.push(`${slot}: ${e.message}`); }
    }
    setStep(0); setPhotos({});
    await onCreated(b.slug, r.brief, failed);
  });
  const steps = [
    <>{[['slug', 'Site id (letters, digits, -)'], ['name', 'Brand name'], ['locales', 'Languages (e.g. en, fr, es)'], ['tagline', 'Tagline (optional; other languages are translated or marked)']].map(([k, l]) => <Field key={k} id={`bw-${k}`} label={l} value={b[k]} onChange={v => set(k, v)} />)}
      <label htmlFor="bw-vertical" style={S.label}>Kind of business</label>
      <select id="bw-vertical" style={S.input} value={b.vertical} onChange={e => set('vertical', e.target.value)}>{VERTICAL_CHOICES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></>,
    <>{[['phone', 'Phone'], ['email', 'Email'], ['street', 'Street'], ['city', 'City'], ['region', 'State / region (US: two letters)'], ['postalCode', 'Postal code'], ['country', 'Country code (US, FR, GB…)']].map(([k, l]) => <Field key={k} id={`bw-${k}`} label={l} value={b[k]} onChange={v => set(k, v)} />)}
      <Field id="bw-siteUrl" label="Your website address (https://…, optional)" value={b.siteUrl} onChange={v => set('siteUrl', v)} hint="The address people will type to reach the site. Leave it empty if you do not know it yet; publishing waits until it is set in Site settings." />
      {urlLabel && <Field id="bw-url" label={urlLabel} value={b.url} onChange={v => set('url', v)} />}
      {b.vertical === 'clinic' && <>
        <Field id="bw-emergency" label="Emergency number (what visitors should call, e.g. 112)" value={b.emergency} onChange={v => set('emergency', v)} hint="Leave it empty to use the number we have for your clinics' country; you confirm it before publishing." />
        <div style={{ ...S.row, marginTop: 6 }}>
          <input id="bw-emergency-sure" type="checkbox" checked={b.emergencySure} disabled={!b.emergency.trim()} onChange={e => set('emergencySure', e.target.checked)} />
          <label htmlFor="bw-emergency-sure" style={{ fontSize: 12 }}>This number is right for my business</label>
        </div>
      </>}
      {LOCATION_HINT[b.vertical] && <Field id="bw-loc" label={LOCATION_HINT[b.vertical]} multiline value={b.locations} onChange={v => set('locations', v)} />}</>,
    <><div style={{ fontSize: 12, color: '#bbb', marginBottom: 6 }}>Real photos make the biggest difference. Add any you have (JPEG or PNG, up to 4 MB); every photo needs a description in each language. Anything left empty gets placeholder art, listed first in the review list.</div>
      {slots.map(([slot, label]) => (
        <fieldset key={slot} style={{ ...S.card, padding: 8 }}>
          <legend style={{ fontSize: 12 }}>{label}</legend>
          <label htmlFor={`bw-ph-${slot}`} style={S.label}>Photo file</label>
          <input id={`bw-ph-${slot}`} type="file" accept="image/jpeg,image/png" onChange={e => setPhoto(slot, { file: e.target.files?.[0] || null })} />
          {photos[slot]?.file && localeList.map(l => <Field key={l} id={`bw-ph-${slot}-${l}`} label={`What the photo shows (${l})`} value={photos[slot]?.alt?.[l] || ''} onChange={v => setPhoto(slot, { alt: { ...(photos[slot]?.alt || {}), [l]: v } })} />)}
        </fieldset>))}
      {photoProblems.length > 0 && <ul role="alert" style={{ ...S.msg(false), paddingLeft: 24 }}>{photoProblems.map(p => <li key={p}>{p}</li>)}</ul>}</>,
    <><div style={{ fontSize: 12, color: '#bbb', marginBottom: 6 }}>{Object.values(photos).filter(p => p?.file).length} photo(s) will be uploaded after the site is created. This brief will be sent. Anything it does not say (prices, room counts, opening hours, policies…) is filled with a marked sample that must be edited or confirmed before publishing.</div>
      <pre style={{ fontSize: 11, maxHeight: 200, overflow: 'auto', background: '#111', padding: 8 }}>{JSON.stringify(brief(), null, 1)}</pre></>,
  ];
  const can = [b.slug.trim() && b.name.trim(), true, photoProblems.length === 0, photoProblems.length === 0][step];
  const last = steps.length - 1;
  return (
    <details style={{ marginTop: 10 }}>
      <summary style={{ fontSize: 12, cursor: 'pointer', color: '#bbb' }}>New site from a brief</summary>
      <div role="group" aria-label={`New site from a brief, step ${step + 1} of ${steps.length}`} style={{ marginTop: 8 }}>
        <div style={{ fontSize: 12, marginBottom: 6 }}>Step {step + 1} of {steps.length}: {['Basics', 'Facts and locations', 'Photos', 'Check and create'][step]}</div>
        {steps[step]}
        <div style={{ ...S.row, marginTop: 8 }}>
          {step > 0 && <button style={S.btn} onClick={() => setStep(step - 1)}>Back</button>}
          {step < last && <button style={S.btnPrimary} disabled={!can} onClick={() => setStep(step + 1)}>Next</button>}
          {step === last && <button style={S.btnPrimary} disabled={!!busy || !can} onClick={create}>{busy === 'create' ? 'Creating…' : 'Create site'}</button>}
        </div>
      </div>
    </details>
  );
}

export default function SiteCms() {
  const [sites, setSites] = useState([]);
  const [slug, setSlug] = useState('');
  const [site, setSite] = useState(null);
  const [types, setTypes] = useState({ fields: {}, addable: [] });
  const [tab, setTab] = useState('pages');
  const [sel, setSel] = useState(null);
  const [draft, setDraft] = useState(null);
  const [lang, setLang] = useState('en');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);
  const [previewKey, setPreviewKey] = useState(0);
  const [previewPath, setPreviewPath] = useState('en/');
  const [shareHours, setShareHours] = useState('72');
  const [starter, setStarter] = useState({ slug: '', name: '', city: '' });
  const [focus, setFocus] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // round 21: a review line or a refusal opens the control that fixes it
  const openControl = a => { if (a.type === 'images') { setTab('images'); setSel(null); setDraft(null); return; } setSettingsOpen(true); setFocus({ ...a, at: Date.now() }); };

  const loadSites = useCallback(() => api('GET', '/api/sites/cms').then(d => { setSites(d.sites); if (!slug && d.sites[0]) setSlug(d.sites[0].slug); }).catch(e => setMsg({ ok: false, text: e.message })), [slug]);
  const loadSite = useCallback(() => slug && api('GET', `/api/sites/cms/${slug}`).then(s => { setSite(s); if (!s.locales.includes(lang)) setLang(s.locales[0]); }).catch(e => setMsg({ ok: false, text: e.message })), [slug, lang]);
  useEffect(() => { loadSites(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setSel(null); setDraft(null); loadSite(); if (slug) api('GET', `/api/sites/cms/${slug}/section-types`).then(setTypes).catch(() => {}); }, [slug]); // eslint-disable-line react-hooks/exhaustive-deps

  // round 20: a refusal shows the owner's plain sentences (messages); the developer lines (problems) stay out of view
  // round 21: a publish refusal lists every problem with the button that fixes it (e.data.actions[i] for messages[i])
  const run = async (label, fn) => { setBusy(label); setMsg(null); try { await fn(); } catch (e) { const ms = e.data?.messages || []; setMsg({ ok: false, text: ms.length > 1 ? e.message.replace(/ The first: .*$/s, '') : e.message, items: ms.length > 1 ? ms.map((m, i) => ({ message: m, action: e.data?.actions?.[i] || null })) : null }); } finally { setBusy(''); } };
  const locales = site?.locales || ['en'];
  const reviewCounts = { review: (site?.review || []).filter(r => !r.kind || r.kind === 'review').length, blocking: (site?.review || []).filter(r => r.kind && r.kind !== 'review' && r.kind !== 'photos').length };
  const collTabs = ['clinics', 'providers', 'properties'].filter(c => c !== 'properties' || site?.collections?.properties?.length || site?.collections?.pages?.some(p => p.data.sections?.some(s => s.source === 'properties')));
  const items = site?.collections?.[tab] || [];
  const pick = it => { setSel(it.id); setDraft(JSON.parse(JSON.stringify(it.data))); };
  const save = () => run('save', async () => { await api('PUT', `/api/sites/cms/${slug}/${tab}/${encodeURIComponent(sel)}`, { data: draft }); await loadSite(); setMsg({ ok: true, text: 'Saved. Rebuild the preview to see it.' }); });
  const rebuild = () => run('preview', async () => { const r = await api('POST', `/api/sites/cms/${slug}/preview`); setPreviewKey(k => k + 1); setMsg({ ok: true, text: `Preview rebuilt: ${r.build.pages.length} pages in ${r.build.ms} ms${r.build.translations?.needsReview ? `; ${r.build.translations.needsReview} machine-translated string(s) need review` : ''}.` }); });
  const share = () => run('share', async () => { const r = await api('POST', `/api/sites/cms/${slug}/shares`, { hours: Number(shareHours) }); await loadSite(); const url = `${location.origin}${r.url}`; try { await navigator.clipboard.writeText(url); } catch { /* clipboard blocked */ } setMsg({ ok: true, text: `Share link (read-only, until ${new Date(r.expiresAt).toLocaleString()}): ${url}` }); });
  const revoke = id => run('revoke', async () => { await api('DELETE', `/api/sites/cms/${slug}/shares/${id}`); await loadSite(); });
  const publish = () => run('publish', async () => { const r = await api('POST', `/api/sites/cms/${slug}/publish`, {}); await loadSite(); setMsg({ ok: true, text: `Quality gate passed on ${r.gate?.pages ?? '?'} pages (Lighthouse min ${r.gate?.lighthouse?.min ? Object.values(r.gate.lighthouse.min).join('/') : 'n/a'}, axe ${r.gate?.axe?.violations ?? 0} issues). Waiting for approval.` }); });
  const approve = () => run('approve', async () => { const r = await api('POST', `/api/sites/cms/${slug}/publish/${site.pending.id}/approve`, {}); await loadSite(); setMsg({ ok: r.status === 'deployed', text: r.status === 'deployed' ? `Published to /sites/${slug}/ by ${r.approver} — receipt ${r.receiptId}, site root ${r.siteRoot.slice(0, 16)}…` : `Deploy ${r.status}: ${r.error}` }); });
  const reject = () => run('reject', async () => { await api('POST', `/api/sites/cms/${slug}/publish/${site.pending.id}/reject`, {}); await loadSite(); });
  const restore = id => run('rollback', async () => { await api('POST', `/api/sites/cms/${slug}/releases/${id}/rollback`, {}); await loadSite(); setMsg({ ok: true, text: 'Restore requested: approve it below to put that release back live.' }); });
  const create = () => run('create', async () => { await api('POST', '/api/sites/cms', { ...starter, starter: 'clinic' }); setSlug(starter.slug); await loadSites(); });

  return (
    <div style={S.container}>
      <section style={S.section} aria-labelledby="cms-site">
        <h2 id="cms-site" style={S.title}>Site</h2>
        <div style={S.row}>
          <label htmlFor="cms-pick" style={{ fontSize: 12 }}>Site</label>
          <select id="cms-pick" style={{ ...S.input, width: 'auto' }} value={slug} onChange={e => setSlug(e.target.value)}>
            {!sites.length && <option value="">No sites yet</option>}
            {sites.map(s => <option key={s.slug} value={s.slug}>{s.name || s.slug} ({s.counts.pages} pages)</option>)}
          </select>
          {locales.length > 1 && <>
            <label htmlFor="cms-lang" style={{ fontSize: 12 }}>Editing language</label>
            <select id="cms-lang" style={{ ...S.input, width: 'auto' }} value={lang} onChange={e => setLang(e.target.value)}>{locales.map(l => <option key={l} value={l}>{langName(l)}</option>)}</select>
          </>}
          {reviewCounts.review > 0 && <span style={S.badge}>{reviewCounts.review} machine translation(s) need review</span>}
          {reviewCounts.blocking > 0 && <span style={{ ...S.badge, background: '#7a3b00' }}>{reviewCounts.blocking} item(s) block publishing</span>}
        </div>
        {site && <ReviewList review={site.review || []} slug={slug} run={run} reload={loadSite} setMsg={setMsg} onPhotos={() => { setTab('images'); setSel(null); setDraft(null); }} onOpen={openControl} />}
        {site && <SiteSettings site={site} slug={slug} run={run} reload={loadSite} setMsg={setMsg} focus={focus} open={settingsOpen} setOpen={setSettingsOpen} />}
        <BriefWizard busy={busy} run={run} onCreated={async (s, report, failed = []) => { setSlug(s); await loadSites(); setMsg({ ok: failed.length === 0, text: `Site ${s} created from the brief: ${report?.pages?.length ?? '?'} pages, ${report?.placeholders?.count ?? 0} sample fact(s) and ${report?.needsTranslation ?? 0} untranslated string(s) to check before publishing.${failed.length ? ` Photos not attached: ${failed.join('; ')}.` : ''} Rebuild the preview to see it.` }); }} />
        <details style={{ marginTop: 10 }}>
          <summary style={{ fontSize: 12, cursor: 'pointer', color: '#bbb' }}>New clinic site from the starter</summary>
          <div style={{ ...S.row, marginTop: 8 }}>
            {['slug', 'name', 'city'].map(k => <div key={k} style={{ flex: 1 }}><Field id={`new-${k}`} label={k[0].toUpperCase() + k.slice(1)} value={starter[k]} onChange={v => setStarter({ ...starter, [k]: v })} /></div>)}
            <button style={{ ...S.btnPrimary, alignSelf: 'flex-end' }} disabled={!starter.slug || !!busy} onClick={create}>Create</button>
          </div>
        </details>
      </section>

      {msg && <div role="status" style={S.msg(msg.ok)}>{msg.text}{msg.items && <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{msg.items.map((x, i) => <li key={i} style={{ marginBottom: 4 }}>{x.message}{' '}{x.action && ['translations', 'emergency', 'formUrl', 'siteUrl', 'images'].includes(x.action.type) ? <button style={S.btnSm} onClick={() => openControl(x.action)}>{x.action.label}</button> : x.action && x.action.type !== 'none' ? <span style={{ color: '#bbb' }}>(its button is in the Review list)</span> : null}</li>)}</ul>}</div>}

      {site && <section style={S.section} aria-labelledby="cms-content">
        <h2 id="cms-content" style={S.title}>Content</h2>
        <div role="tablist" aria-label="Content" style={{ ...S.row, marginBottom: 10 }}>
          {['pages', ...collTabs, 'images'].map(c => <button key={c} role="tab" aria-selected={tab === c} style={S.tab(tab === c)} onClick={() => { setTab(c); setSel(null); setDraft(null); }}>{c[0].toUpperCase() + c.slice(1)} ({c === 'images' ? site.images.length : site.collections[c].length})</button>)}
        </div>
        <div role="tabpanel" aria-label={tab}>
          {tab === 'pages' && <PagesTab site={site} slug={slug} lang={lang} fields={types.fields} addable={types.addable} reload={loadSite} run={run} setMsg={setMsg} />}
          {tab === 'images' && <ImagesTab site={site} slug={slug} reload={loadSite} run={run} setMsg={setMsg} />}
          {collTabs.includes(tab) && <div style={S.grid}>
            <div>
              {items.map(it => <button key={it.id} style={S.item(sel === it.id)} aria-pressed={sel === it.id} onClick={() => pick(it)}>{first(it.data.name)}{anyReview(it.data) && <span style={S.badge}>review</span>}</button>)}
              <button style={{ ...S.btn, marginTop: 6 }} onClick={() => { const id = `new-${Date.now().toString(36)}`; setSel(id); setDraft(tab === 'clinics' ? { name: { [lang]: '' }, address: {}, services: [] } : tab === 'properties' ? { name: '', address: {} } : { name: '', languages: [] }); }}>+ Add {tab.slice(0, -1).replace(/ie$/, 'y')}</button>
            </div>
            <div style={S.card}>
              {!draft ? <div style={{ fontSize: 12, color: '#888' }}>Choose an item to edit.</div> : <>
                {tab === 'clinics' && <ClinicForm data={draft} lang={lang} set={setDraft} />}
                {tab === 'providers' && <ProviderForm data={draft} lang={lang} set={setDraft} clinics={site.collections.clinics} />}
                {tab === 'properties' && <PropertyForm data={draft} lang={lang} set={setDraft} />}
                <div style={{ ...S.row, marginTop: 12 }}>
                  <button style={S.btnPrimary} disabled={!!busy} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
                  {locales.length > 1 && <span style={{ fontSize: 11, color: '#888' }}>Fill every language: a page never falls back to another language.</span>}
                </div>
              </>}
            </div>
          </div>}
        </div>
      </section>}

      {site && <section style={S.section} aria-labelledby="cms-preview">
        <h2 id="cms-preview" style={S.title}>Preview and share</h2>
        <div style={{ ...S.row, marginBottom: 8 }}>
          <button style={S.btn} disabled={!!busy} onClick={rebuild}>{busy === 'preview' ? 'Rebuilding…' : 'Rebuild preview'}</button>
          <label htmlFor="cms-ppath" style={{ fontSize: 12 }}>Page</label>
          <select id="cms-ppath" style={{ ...S.input, width: 'auto' }} value={previewPath} onChange={e => setPreviewPath(e.target.value)}>
            {locales.flatMap(l => site.collections.pages.map(p => { const sl = p.data.slug ? loc(p.data.slug, l) : p.id; const path = `${l}/${p.position === 0 ? '' : sl + '/'}`; return <option key={path} value={path}>{`${l}: ${loc(p.data.title, l) || p.id}`}</option>; }))}
          </select>
          <label htmlFor="cms-share-h" style={{ fontSize: 12 }}>Share for (hours)</label>
          <input id="cms-share-h" type="number" min="1" max="720" style={{ ...S.input, width: 80 }} value={shareHours} onChange={e => setShareHours(e.target.value)} />
          <button style={S.btn} disabled={!!busy || previewKey === 0} onClick={share} title={previewKey === 0 ? 'Rebuild the preview first' : ''}>Create share link</button>
        </div>
        {site.shares.filter(s => s.active).length > 0 && <ul style={{ fontSize: 11, color: '#bbb', margin: '0 0 8px', paddingLeft: 18 }}>
          {site.shares.filter(s => s.active).map(s => <li key={s.id}>Link {s.id.slice(0, 6)}… by {s.createdBy}, expires {new Date(s.expiresAt).toLocaleString()} <button style={S.btnSm} onClick={() => revoke(s.id)}>Revoke</button></li>)}
        </ul>}
        {previewKey > 0
          ? <iframe key={`${previewKey}-${previewPath}`} title={`Preview of ${slug}, ${previewPath}`} src={`/api/sites/cms/${encodeURIComponent(slug)}/preview/${String(previewPath).split('/').map(encodeURIComponent).join('/')}`} style={S.frame} />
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
              <div style={{ fontSize: 12, marginBottom: 8 }}>Waiting for approval{site.pending.meta?.rollbackOf ? ` (restore of ${site.pending.meta.rollbackOf})` : ''}: {site.pending.files} files, site root {site.pending.siteRoot.slice(0, 16)}…, gate {site.pending.meta?.gate ? (site.pending.meta.gate.ok ? `passed on ${site.pending.meta.gate.pages} pages` : 'failed') : 'not run'}. Your sign-in is recorded as the approver in the signed receipt.</div>
              <div style={S.row}>
                <button style={S.btnGo} disabled={!!busy} onClick={approve}>{busy === 'approve' ? 'Publishing…' : 'Approve & publish'}</button>
                <button style={S.btn} disabled={!!busy} onClick={reject}>Reject</button>
              </div>
            </>}
          {site.releases.length > 0 && <>
            <div style={S.sub}>Releases</div>
            <ul style={{ listStyle: 'none', padding: 0, margin: 0, fontSize: 12 }}>
              {site.releases.map(r => <li key={r.deployId} style={{ ...S.row, marginBottom: 4 }}>
                <span>{new Date(r.decidedAt).toLocaleString()} · {r.pages ?? '?'} pages · approved by {r.approver}{r.rollbackOf ? ` · restore of ${r.rollbackOf}` : ''}{r.live ? ' · live' : ''}</span>
                {!r.live && <button style={S.btnSm} disabled={!!busy || !!site.pending || !r.available} onClick={() => restore(r.deployId)}>{r.available ? 'Restore' : 'Not kept'}</button>}
              </li>)}
            </ul>
          </>}
        </div>
      </section>}
    </div>
  );
}
