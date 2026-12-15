import React, { useState } from 'react';

export default function MenderExport() {
  const [file, setFile] = useState(null);
  const [takeJson, setTakeJson] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function download() {
    if ((!file && !takeJson.trim()) || busy) return;
    setError('');
    setBusy(true);
    try {
      const text = takeJson.trim() || await file.text();
      if (new Blob([text]).size > 7 * 1024 * 1024) throw new Error('The take exceeds 7 MiB.');
      const take = JSON.parse(text);
      const response = await fetch('/api/worlds/mender-export', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ take }),
      });
      if (!response.ok) {
        const body = await response.json();
        throw new Error(body.error || `HTTP ${response.status}`);
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'chandra-mender-world.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  return <section style={{ marginTop: 18 }}>
    <h3 style={{ fontSize: 14, color: '#bbb', margin: '0 0 8px' }}>Export a city take to Mender</h3>
    <p style={{ fontSize: 12, color: '#888' }}>Build a new NOMAD city and record a take. Choose “Show take JSON” in the city, copy the selected text and paste it here, or choose a saved take file. Older unbound takes and non-city worlds cannot be exported. The result is a static interchange, not an editable or visually identical scene.</p>
    <textarea aria-label="Paste recorded take JSON" value={takeJson} onChange={e => { setTakeJson(e.target.value); setError(''); }} rows={3} style={{ display: 'block', width: '100%', marginBottom: 8 }} />
    <input aria-label="Chandra take JSON" type="file" accept=".json,application/json" onChange={e => { setFile(e.target.files?.[0] || null); setError(''); }} />
    <button type="button" disabled={(!file && !takeJson.trim()) || busy} onClick={download} style={{ marginLeft: 8 }}>{busy ? 'Exporting…' : 'Download Mender world'}</button>
    {error && <p role="alert" style={{ color: '#fca5a5', fontSize: 13 }}>{error}</p>}
  </section>;
}
