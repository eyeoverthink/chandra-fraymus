import React, { useCallback, useEffect, useState } from 'react';

/**
 * Email: inbox, read, compose (with files from the shelf), drafts. Pressing Send here is you sending; agents can only
 * draft and ask (their email.send stops for approval). Server: server/email/.
 */
const box = { width: '100%', background: '#111', border: '1px solid #333', borderRadius: 6, padding: '8px 10px', color: '#e0e0e8', fontSize: 13, boxSizing: 'border-box' };
const btn = (on = false) => ({ background: on ? '#2563eb22' : 'transparent', border: `1px solid ${on ? '#3b82f6' : '#333'}`, borderRadius: 6, padding: '5px 12px', color: on ? '#93c5fd' : '#bbb', fontSize: 12.5, cursor: 'pointer' });
const json = async (url, opts) => { const r = await fetch(url, opts); const d = await r.json().catch(() => ({})); if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`); return d; };
const post = (url, body, method = 'POST') => json(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

export default function EmailPanel() {
  const [status, setStatus] = useState(null);
  const [tab, setTab] = useState('inbox');
  const [inbox, setInbox] = useState(null);
  const [query, setQuery] = useState('');
  const [folder, setFolder] = useState('INBOX');
  const [waited, setWaited] = useState(0);
  const [open, setOpen] = useState(null);
  const [drafts, setDrafts] = useState([]);
  const [draft, setDraft] = useState({ id: null, to: '', cc: '', subject: '', body: '', attachments: [] });
  const [shelf, setShelf] = useState([]);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  // In-panel confirm: window.confirm is blocked silently in some browser panes (the Claude app's), so Send did nothing.
  const [ask, setAsk] = useState(null);
  const askFirst = text => new Promise(resolve => setAsk({ text, resolve }));
  const answer = yes => { if (ask) ask.resolve(yes); setAsk(null); };
  const say = (text, bad = false) => setMsg({ text, bad });

  const loadStatus = useCallback(() => json('/api/email/status').then(setStatus).catch(e => say(e.message, true)), []);
  const loadDrafts = useCallback(() => json('/api/email/drafts').then(d => setDrafts(d.drafts || [])).catch(() => {}), []);
  const loadInbox = useCallback(async (q = '', f = 'INBOX') => {
    setBusy(true); setMsg(null);
    const fq = `folder=${encodeURIComponent(f)}`;
    try { setInbox(await json(q ? `/api/email/search?q=${encodeURIComponent(q)}&${fq}` : `/api/email/inbox?limit=30&${fq}`)); }
    catch (e) { say(e.message, true); } finally { setBusy(false); }
  }, []);
  // a big mailbox can take 20+ seconds on the first read: count the seconds so it is clear it is working
  useEffect(() => { if (!busy) { setWaited(0); return undefined; } const t = setInterval(() => setWaited(w => w + 1), 1000); return () => clearInterval(t); }, [busy]);
  useEffect(() => { loadStatus(); loadDrafts(); }, [loadStatus, loadDrafts]);
  useEffect(() => { if (status?.ready && tab === 'inbox' && !inbox) loadInbox(); }, [status, tab, inbox, loadInbox]);
  useEffect(() => {
    if (tab !== 'compose' || shelf.length) return;
    Promise.all(['image', 'video', 'audio', 'document'].map(k => json(`/api/hermes/artifacts?kind=${k}&limit=40`).catch(() => ({ artifacts: [] }))))
      .then(all => setShelf(all.flatMap(a => a.artifacts || []).filter(i => /^\d{13}-/.test(i.id)).map(i => ({ id: i.id, label: `${i.kind}: ${(i.title || i.id).slice(0, 60)}` }))));
  }, [tab, shelf.length]);

  const readMessage = async uid => { setBusy(true); try { setOpen(await json(`/api/email/messages/${uid}?folder=${encodeURIComponent(folder)}`)); } catch (e) { say(e.message, true); } finally { setBusy(false); } };
  const reply = m => { setDraft({ id: null, to: (m.from.match(/<([^>]+)>/) || [null, m.from])[1], cc: '', subject: /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`, body: `\n\n— On ${m.date ? new Date(m.date).toLocaleString() : ''}, ${m.from} wrote:\n> ${(m.text || '').slice(0, 2000).split('\n').join('\n> ')}`, attachments: [], inReplyTo: m.messageId }); setTab('compose'); };
  const saveDraft = async () => {
    setBusy(true); setMsg(null);
    try {
      const body = { to: draft.to, cc: draft.cc, subject: draft.subject, body: draft.body, attachments: draft.attachments, inReplyTo: draft.inReplyTo || null };
      const d = draft.id ? await post(`/api/email/drafts/${draft.id}`, body, 'PUT') : await post('/api/email/drafts', body);
      setDraft(x => ({ ...x, id: d.id })); loadDrafts(); say('Saved as a draft. Nothing has been sent.');
      return d;
    } catch (e) { say(e.message, true); return null; } finally { setBusy(false); }
  };
  const send = async d => {
    if (!(await askFirst(`Send "${d.subject}" to ${d.to.join(', ')}${d.attachments.length ? ` with ${d.attachments.length} attachment(s)` : ''}?`))) return;
    setBusy(true); setMsg(null);
    try { const r = await post(`/api/email/drafts/${d.id}/send`); say(`Sent to ${r.accepted.join(', ') || d.to.join(', ')}.`); loadDrafts(); if (draft.id === d.id) setDraft({ id: null, to: '', cc: '', subject: '', body: '', attachments: [] }); }
    catch (e) { say(e.message, true); loadDrafts(); } finally { setBusy(false); }
  };

  if (!status) return <div style={{ padding: 20, color: '#888' }}>Reading email settings…</div>;

  return (
    <div style={{ padding: 20, color: '#e0e0e8' }}>
      <h2 style={{ fontSize: 19, fontWeight: 700, color: '#60a5fa', margin: '0 0 4px' }}>Email</h2>
      <p style={{ fontSize: 12, color: '#777', margin: '0 0 12px' }}>{status.ready ? `${status.address} · ${status.provider}` : 'Not set up yet'} · agents can read and draft; sending always needs you.</p>

      {!status.ready && (
        <div style={{ background: '#1a1410', border: '1px solid #4a3520', borderRadius: 8, padding: 14, fontSize: 13, lineHeight: 1.5, marginBottom: 12 }}>
          <b style={{ color: '#fbbf24' }}>Set up email</b> — missing: {status.missing.join(', ')}.
          <ol style={{ margin: '8px 0 0 18px', padding: 0 }}>
            <li>Make an <b>app password</b> for Chandra at your mail provider{status.appPasswords ? <> (<a href={status.appPasswords.startsWith('http') ? status.appPasswords : undefined} target="_blank" rel="noopener noreferrer" style={{ color: '#93c5fd' }}>{status.appPasswords}</a>)</> : ''}. It is a separate key you can revoke any time; Gmail needs 2-step verification on for it.</li>
            <li>Save only that key in a file, e.g. <code>C:\Users\you\chandra-mail.txt</code>.</li>
            <li>Add to Chandra's <code>.env</code>: <code>EMAIL_ADDRESS=you@example.com</code>, <code>EMAIL_PROVIDER=gmail</code> (or outlook, yahoo, icloud), <code>EMAIL_APP_PASSWORD_FILE=</code> the file's path. Then restart Chandra.</li>
          </ol>
          <p style={{ margin: '8px 0 0', color: '#aaa' }}>Drafts work now; reading and sending start once it is set up.</p>
        </div>
      )}

      <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
        {['inbox', 'compose', 'drafts'].map(t => <button key={t} data-tab={t} style={btn(tab === t)} onClick={() => { setTab(t); setMsg(null); }}>{t === 'inbox' ? 'Inbox' : t === 'compose' ? (draft.id ? 'Edit draft' : 'Write') : `Drafts (${drafts.filter(d => d.status !== 'sent').length})`}</button>)}
        {status.ready && <button style={btn()} onClick={() => post('/api/email/check').then(r => say(`Connected: ${r.inbox} messages in the inbox.`)).catch(e => say(e.message, true))}>Test connection</button>}
      </div>
      {ask && <div data-ask style={{ border: '1px solid #3b82f6', borderRadius: 8, padding: 10, marginBottom: 10, background: '#0f1626' }}>
        <div style={{ fontSize: 13, color: '#eee', marginBottom: 8 }}>{ask.text}</div>
        <button data-confirm style={btn(true)} onClick={() => answer(true)}>Confirm</button>{' '}
        <button data-cancel style={btn()} onClick={() => answer(false)}>Cancel</button>
      </div>}
      {msg && <div style={{ fontSize: 13, color: msg.bad ? '#fca5a5' : '#86efac', marginBottom: 10 }}>{msg.text}</div>}

      {tab === 'inbox' && (status.ready ? (
        <div>
          <form onSubmit={e => { e.preventDefault(); setOpen(null); loadInbox(query.trim(), folder); }} style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
            <select name="folder" value={folder} onChange={e => { setFolder(e.target.value); setOpen(null); loadInbox(query.trim(), e.target.value); }} style={{ ...box, width: 'auto' }} title="Mailbox folder (Gmail names: [Gmail]/Sent Mail, [Gmail]/Spam)">
              {['INBOX', '[Gmail]/Sent Mail', '[Gmail]/Drafts', '[Gmail]/Spam', '[Gmail]/Starred', '[Gmail]/All Mail'].filter(f => status.provider === 'gmail' || !f.startsWith('[Gmail]')).concat(status.provider === 'gmail' ? [] : ['Sent', 'Drafts', 'Spam']).map(f => <option key={f} value={f}>{f.replace('[Gmail]/', '')}</option>)}
            </select>
            <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search subject, sender or text" style={box} />
            <button type="submit" style={btn()} disabled={busy}>{query.trim() ? 'Search' : 'Refresh'}</button>
          </form>
          {open ? (
            <div style={{ background: '#0e0e16', border: '1px solid #262636', borderRadius: 8, padding: 14 }}>
              <button style={btn()} onClick={() => setOpen(null)}>← Back</button> <button style={btn()} onClick={() => reply(open)}>Reply</button>
              <div style={{ marginTop: 10, fontWeight: 600 }}>{open.subject}</div>
              <div style={{ fontSize: 12, color: '#999', margin: '2px 0 10px' }}>{open.from} · {open.date ? new Date(open.date).toLocaleString() : ''}</div>
              <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 13, margin: 0, maxHeight: 420, overflow: 'auto' }}>{open.text}</pre>
              {open.attachments?.length > 0 && <div style={{ fontSize: 12, color: '#999', marginTop: 8 }}>Attached: {open.attachments.map(a => a.name).join(', ')}</div>}
            </div>
          ) : (
            <div>
              {busy && <div data-loading style={{ color: '#93c5fd', fontSize: 13, marginBottom: 8 }}>{inbox ? 'Loading…' : 'Reading the mailbox…'} {waited} s{waited >= 8 ? ' — a large mailbox can take 20 s or more the first time. Search is faster than browsing.' : ''}</div>}
              {inbox && !busy && !inbox.messages.length && <div style={{ color: '#888', fontSize: 13 }}>No messages in {inbox.folder || folder}{inbox.query ? ` match "${inbox.query}"` : ''}.</div>}
              {inbox && inbox.total != null && !inbox.query && <div style={{ fontSize: 11.5, color: '#777', marginBottom: 6 }}>{inbox.total.toLocaleString()} messages in {inbox.folder}; showing the newest {inbox.messages.length}. {inbox.total > 5000 ? 'Use search to find older mail.' : ''}</div>}
              {inbox?.messages.map(m => (
                <button key={m.uid} onClick={() => readMessage(m.uid)} style={{ display: 'block', width: '100%', textAlign: 'left', background: '#111', border: '1px solid #222', borderRadius: 8, padding: '9px 12px', marginBottom: 6, cursor: 'pointer', color: '#e0e0e8' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: 13 }}>
                    <span style={{ fontWeight: m.seen ? 400 : 700 }}>{m.from}</span><span style={{ color: '#777', fontSize: 11.5, whiteSpace: 'nowrap' }}>{m.date ? new Date(m.date).toLocaleString() : ''}</span>
                  </div>
                  <div style={{ fontSize: 13, color: m.seen ? '#aaa' : '#e0e0e8', marginTop: 2 }}>{m.subject}</div>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : <div style={{ color: '#888', fontSize: 13 }}>The inbox opens once email is set up.</div>)}

      {tab === 'compose' && (
        <div style={{ display: 'grid', gap: 10 }}>
          <input name="to" value={draft.to} onChange={e => setDraft({ ...draft, to: e.target.value })} placeholder="To (addresses, comma between)" style={box} />
          <input name="cc" value={draft.cc} onChange={e => setDraft({ ...draft, cc: e.target.value })} placeholder="Cc (optional)" style={box} />
          <input name="subject" value={draft.subject} onChange={e => setDraft({ ...draft, subject: e.target.value })} placeholder="Subject" style={box} />
          <textarea name="body" rows={10} value={draft.body} onChange={e => setDraft({ ...draft, body: e.target.value })} placeholder="Write your message…" style={{ ...box, resize: 'vertical' }} />
          <div>
            <select name="attach" value="" onChange={e => e.target.value && !draft.attachments.includes(e.target.value) && setDraft({ ...draft, attachments: [...draft.attachments, e.target.value] })} style={box}>
              <option value="">Attach something Chandra made…</option>
              {shelf.map(s => <option key={s.id} value={s.id}>{s.label} — {s.id}</option>)}
            </select>
            {draft.attachments.map(a => <span key={a} style={{ display: 'inline-block', margin: '6px 6px 0 0', fontSize: 12, background: '#1e293b', borderRadius: 999, padding: '2px 10px' }}>{a} <button onClick={() => setDraft({ ...draft, attachments: draft.attachments.filter(x => x !== a) })} style={{ background: 'none', border: 'none', color: '#f87171', cursor: 'pointer' }}>×</button></span>)}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button data-save style={btn()} disabled={busy} onClick={saveDraft}>Save draft</button>
            <button data-send style={{ ...btn(true), fontWeight: 600 }} disabled={busy || !status.ready} title={status.ready ? '' : 'Set up email first'} onClick={async () => { const d = await saveDraft(); if (d) send(d); }}>Send…</button>
          </div>
        </div>
      )}

      {tab === 'drafts' && (
        <div>
          {!drafts.length && <div style={{ color: '#888', fontSize: 13 }}>No drafts yet. Agents' drafts appear here too.</div>}
          {drafts.map(d => (
            <div key={d.id} style={{ background: '#111', border: '1px solid #222', borderRadius: 8, padding: 12, marginBottom: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: 13 }}>
                <span><b>{d.subject}</b> <span style={{ color: '#888' }}>to {d.to.join(', ')}</span></span>
                <span style={{ color: d.status === 'sent' ? '#22c55e' : d.status === 'error' ? '#ef4444' : '#f59e0b', fontSize: 12 }}>{d.status}{d.createdBy !== 'operator' ? ` · by ${d.createdBy}` : ''}</span>
              </div>
              <div style={{ fontSize: 12.5, color: '#aaa', margin: '4px 0', whiteSpace: 'pre-wrap', maxHeight: 60, overflow: 'hidden' }}>{d.body.slice(0, 300)}</div>
              {d.attachments.length > 0 && <div style={{ fontSize: 12, color: '#999' }}>Attached: {d.attachments.join(', ')}</div>}
              {d.error && <div style={{ fontSize: 12, color: '#fca5a5' }}>{d.error}</div>}
              {d.status !== 'sent' && (
                <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                  <button style={btn()} onClick={() => { setDraft({ id: d.id, to: d.to.join(', '), cc: d.cc.join(', '), subject: d.subject, body: d.body, attachments: d.attachments, inReplyTo: d.inReplyTo }); setTab('compose'); }}>Edit</button>
                  <button style={btn(true)} disabled={busy || !status.ready} onClick={() => send(d)}>Send…</button>
                  <button style={btn()} onClick={() => post(`/api/email/drafts/${d.id}`, null, 'DELETE').then(loadDrafts)}>Delete</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
