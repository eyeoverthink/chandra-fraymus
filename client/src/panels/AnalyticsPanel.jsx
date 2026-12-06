import React, { useState, useEffect, useCallback } from 'react';

// Analytics (2026-12-06): every number here has a source, shown beside it — 'manual' (a person typed it in the
// Record tab), 'youtube-rss' (read from YouTube's public feed of a watched channel, no API key), or 'agent'.
// Nothing is collected from other platforms automatically; there is no API access to them.

async function json(url, opts) {
  const r = await fetch(url, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `${url} answered ${r.status}`);
  return d;
}
const post = (url, body) => json(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const SOURCE_WORD = { manual: 'typed in by a person', 'youtube-rss': 'YouTube public feed', agent: 'recorded by an agent' };
const RECORD_PLATFORMS = ['youtube', 'x', 'instagram', 'facebook', 'tiktok', 'linkedin', 'reddit', 'threads', 'bluesky', 'pinterest', 'podcast', 'other'];

export default function AnalyticsPanel({ wsEvent }) {
  const [tab, setTab] = useState('overview');
  const [overview, setOverview] = useState(null);
  const [topPerformers, setTopPerformers] = useState([]);
  const [insights, setInsights] = useState([]);
  const [generating, setGenerating] = useState(false);
  const [searchTopic, setSearchTopic] = useState('');
  const [topicResults, setTopicResults] = useState([]);
  const [expanded, setExpanded] = useState(null);
  const [msg, setMsg] = useState(null);
  const say = (text, bad = false) => setMsg({ text, bad });
  const [yt, setYt] = useState(null);
  const [ytLoading, setYtLoading] = useState(false);
  const [posted, setPosted] = useState([]);
  const [form, setForm] = useState({ platform: 'youtube', topic: '', url: '', distributionRunId: '', views: '', likes: '', shares: '', comments: '' });
  const setF = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const loadOverview = useCallback(() => {
    json('/api/analytics/overview').then(d => setOverview(d)).catch(e => say(`overview: ${e.message}`, true));
  }, []);

  const loadTop = useCallback(() => {
    json('/api/analytics/top?limit=15').then(d => setTopPerformers(d.top || [])).catch(e => say(`top: ${e.message}`, true));
  }, []);

  const loadInsights = useCallback(() => {
    json('/api/analytics/insights?limit=20').then(d => setInsights(d.insights || [])).catch(e => say(`insights: ${e.message}`, true));
  }, []);

  const loadPosted = useCallback(() => {
    json('/api/distribution/outbox?status=posted&limit=100').then(d => setPosted(d.drafts || [])).catch(e => say(`posted drafts: ${e.message}`, true));
  }, []);

  const loadYouTube = useCallback(async (fresh = false) => {
    setYtLoading(true);
    try { setYt(await json(`/api/analytics/youtube${fresh ? '?fresh=1' : ''}`)); }
    catch (e) { say(`YouTube views: ${e.message}`, true); }
    finally { setYtLoading(false); }
  }, []);
  useEffect(() => { if (tab === 'youtube' && !yt) loadYouTube(); if (tab === 'record') loadPosted(); }, [tab, yt, loadYouTube, loadPosted]);

  const recordResult = async () => {
    const metrics = Object.fromEntries(['views', 'likes', 'shares', 'comments'].map(k => [k, Number(form[k]) || 0]));
    try {
      const d = await post('/api/analytics/record', { platform: form.platform, topic: form.topic.trim() || null, url: form.url.trim() || null, distributionRunId: form.distributionRunId || null, metrics });
      say(`Recorded (engagement ${d.engagementRate.toFixed(1)}%). Source: typed in by you.`);
      setForm(f => ({ ...f, views: '', likes: '', shares: '', comments: '' }));
      loadOverview(); loadTop();
    } catch (e) { say(e.message, true); }
  };

  const recordVideo = async (videoId, distributionRunId = null) => {
    try {
      const d = await post('/api/analytics/youtube/record', { videoId, distributionRunId });
      say(`Saved ${d.views.toLocaleString()} views for “${d.title}” (from YouTube's public feed).`);
      loadOverview(); loadTop();
    } catch (e) { say(e.message, true); }
  };

  useEffect(() => { loadOverview(); loadTop(); loadInsights(); }, [loadOverview, loadTop, loadInsights]);
  useEffect(() => {
    if (wsEvent?.type === 'analytics') { loadOverview(); loadTop(); loadInsights(); }
  }, [wsEvent, loadOverview, loadTop, loadInsights]);

  const generateInsights = async () => {
    setGenerating(true);
    try {
      const d = await post('/api/analytics/insights');
      if (d.note) say(d.note, true);
      else if (!d.insights?.length) say('The model gave no usable insights this time.', true);
      loadInsights();
    } catch (e) { say(e.message, true); }
    finally { setGenerating(false); }
  };

  const searchByTopic = async () => {
    if (!searchTopic.trim()) return;
    try {
      const d = await json(`/api/analytics/topic/${encodeURIComponent(searchTopic.trim())}`);
      setTopicResults(d.analytics || []);
    } catch (e) { say(e.message, true); }
  };

  const TABS = [
    { id: 'overview', label: 'Overview' },
    { id: 'record', label: 'Record a result' },
    { id: 'youtube', label: 'YouTube views' },
    { id: 'top', label: 'Top Performers' },
    { id: 'insights', label: 'AI Insights' },
    { id: 'search', label: 'By Topic' },
  ];

  const s = {
    container: { padding: 20, height: '100%', overflowY: 'auto', color: '#e0e0e8' },
    tabs: { display: 'flex', gap: 4, marginBottom: 20, borderBottom: '1px solid #222' },
    tab: (active) => ({
      padding: '8px 16px', cursor: 'pointer', fontSize: 12, fontWeight: 600, background: 'transparent',
      border: 'none', borderBottom: active ? '2px solid #10b981' : '2px solid transparent',
      color: active ? '#10b981' : '#888', transition: 'all 0.2s',
    }),
    card: { background: '#111118', borderRadius: 10, padding: 16, border: '1px solid #222', marginBottom: 12 },
    input: { width: '100%', padding: '10px 14px', background: '#0a0a12', border: '1px solid #333', borderRadius: 8, color: '#e0e0e8', fontSize: 13, outline: 'none', boxSizing: 'border-box' },
    btn: (color, disabled) => ({
      padding: '10px 20px', background: disabled ? '#333' : color, border: 'none', borderRadius: 8,
      color: '#fff', fontSize: 13, fontWeight: 600, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1,
    }),
    badge: (color) => ({ display: 'inline-block', padding: '2px 8px', borderRadius: 10, fontSize: 10, fontWeight: 600, background: color + '20', color }),
    stat: { textAlign: 'center', padding: 12 },
    statVal: { fontSize: 22, fontWeight: 700, color: '#10b981' },
    statLabel: { fontSize: 10, color: '#666', marginTop: 2 },
    bar: (pct, color) => ({ height: 6, borderRadius: 3, background: '#1a1a2e', overflow: 'hidden', marginTop: 4 }),
    barFill: (pct, color) => ({ height: '100%', width: `${Math.min(pct, 100)}%`, background: color, borderRadius: 3 }),
  };

  return (
    <div style={s.container}>
      <div style={{ fontSize: 12, color: '#999', lineHeight: 1.5, marginBottom: 12 }}>
        How your posts did. Numbers come from two places only: what you <b>record</b> yourself (copy them from the platform), and
        <b> YouTube views</b> read from the public feed of channels you watch on the Outlier Board — no API key. Other platforms are not read automatically.
      </div>
      <div style={s.tabs}>
        {TABS.map(t => <button key={t.id} onClick={() => setTab(t.id)} style={s.tab(tab === t.id)}>{t.label}</button>)}
      </div>
      {msg && <div style={{ fontSize: 12.5, color: msg.bad ? '#f87171' : '#86efac', marginBottom: 10 }}>{msg.text}</div>}

      {tab === 'record' && (
        <div style={s.card}>
          <div style={{ fontSize: 12, color: '#999', marginBottom: 10 }}>Copy the numbers from the platform's own page for your post. They are stored as “typed in by a person”.</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <select value={form.platform} onChange={e => setF('platform', e.target.value)} style={s.input}>
              {RECORD_PLATFORMS.map(p => <option key={p} value={p}>{p}</option>)}
            </select>
            <select value={form.distributionRunId} onChange={e => { const d = posted.find(x => x.id === e.target.value); setForm(f => ({ ...f, distributionRunId: e.target.value, ...(d ? { platform: d.platform, topic: d.content_topic || f.topic, url: d.published_url || f.url } : {}) })); }} style={s.input}>
              <option value="">Not linked to a posted draft</option>
              {posted.map(d => <option key={d.id} value={d.id}>{d.platformName}: {String(d.content_topic || '').slice(0, 50)}</option>)}
            </select>
            <input value={form.topic} onChange={e => setF('topic', e.target.value)} placeholder="Topic" style={s.input} />
            <input value={form.url} onChange={e => setF('url', e.target.value)} placeholder="Link to the post (optional)" style={s.input} />
            {['views', 'likes', 'shares', 'comments'].map(k => (
              <input key={k} type="number" min="0" value={form[k]} onChange={e => setF(k, e.target.value)} placeholder={k} style={s.input} />
            ))}
          </div>
          <div style={{ marginTop: 12 }}>
            <button onClick={recordResult} disabled={!['views', 'likes', 'shares', 'comments'].some(k => Number(form[k]) > 0)} style={s.btn('#10b981', !['views', 'likes', 'shares', 'comments'].some(k => Number(form[k]) > 0))}>Record</button>
          </div>
        </div>
      )}

      {tab === 'youtube' && (
        <div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 12 }}>
            <button onClick={() => loadYouTube(true)} disabled={ytLoading} style={s.btn('#ef4444', ytLoading)}>{ytLoading ? 'Reading…' : 'Read feeds now'}</button>
            <span style={{ fontSize: 11, color: '#777' }}>{yt?.source || 'Reads the public RSS feed of each channel watched on the Outlier Board.'}{yt ? ` Cached ${yt.cachedForMinutes} min.` : ''}</span>
          </div>
          {yt?.linked?.length > 0 && (
            <div style={s.card}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8, color: '#10b981' }}>Your posted links</div>
              {yt.linked.map(l => (
                <div key={l.draftId} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0', borderBottom: '1px solid #1a1a2e', fontSize: 12 }}>
                  <div><span style={s.badge('#3b82f6')}>{l.platform}</span> {l.title || l.topic} <a href={l.url} target="_blank" rel="noreferrer" style={{ color: '#666', fontSize: 10 }}>{l.url}</a></div>
                  {l.views != null
                    ? <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}><b>{l.views.toLocaleString()} views</b><button style={s.btn('#10b981', false)} onClick={() => recordVideo(l.videoId, l.draftId)}>Save</button></div>
                    : <span style={{ color: '#777', fontSize: 11 }}>{l.why}</span>}
                </div>
              ))}
            </div>
          )}
          {yt && !yt.channels.length && <div style={{ textAlign: 'center', padding: 30, color: '#666', fontSize: 13 }}>No channels are watched yet. Add yours on the Outlier Board (Channels tab) and its videos' views appear here.</div>}
          {yt?.channels.map(c => (
            <div key={c.id} style={s.card}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{c.title || c.handle || c.id} <span style={{ fontSize: 11, color: '#777', fontWeight: 400 }}>{c.subscribers ? `${c.subscribers.toLocaleString()} subscribers · ` : ''}read {c.readAt ? new Date(c.readAt).toLocaleTimeString() : 'never'}</span></div>
              {c.error && <div style={{ fontSize: 11, color: '#f87171', marginTop: 4 }}>Feed error: {c.error}</div>}
              {c.videos.map(v => (
                <div key={v.videoId} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '5px 0', borderBottom: '1px solid #1a1a2e', fontSize: 12 }}>
                  <a href={v.url} target="_blank" rel="noreferrer" style={{ color: '#ddd', textDecoration: 'none', flex: 1 }}>{v.isShort ? '▮ ' : ''}{v.title}</a>
                  <span style={{ color: '#777', fontSize: 10, margin: '0 10px' }}>{v.publishedAt ? new Date(v.publishedAt).toLocaleDateString() : ''}</span>
                  <b style={{ width: 90, textAlign: 'right' }}>{v.views.toLocaleString()}</b>
                  <button style={{ ...s.btn('#10b981', false), padding: '4px 10px', marginLeft: 8, fontSize: 11 }} onClick={() => recordVideo(v.videoId)}>Save</button>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}

      {tab === 'overview' && overview && (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10, marginBottom: 20 }}>
            <div style={s.stat}><div style={s.statVal}>{overview.total || 0}</div><div style={s.statLabel}>Total Entries</div></div>
            <div style={s.stat}><div style={{ ...s.statVal, color: '#3b82f6' }}>{overview.byPlatform?.length || 0}</div><div style={s.statLabel}>Platforms</div></div>
            <div style={s.stat}><div style={{ ...s.statVal, color: '#f59e0b' }}>{overview.topTopics?.length || 0}</div><div style={s.statLabel}>Topics Tracked</div></div>
          </div>
          {overview.bySource?.length > 0 && (
            <div style={{ fontSize: 11, color: '#888', marginBottom: 12 }}>
              Where these numbers came from: {overview.bySource.map(b => `${b.c} ${SOURCE_WORD[b.source] || b.source}`).join(' · ')}
            </div>
          )}

          {overview.byPlatform?.length > 0 && (
            <div style={s.card}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 12, color: '#10b981' }}>By Platform</div>
              {overview.byPlatform.map((p, i) => (
                <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 0', borderBottom: '1px solid #1a1a2e' }}>
                  <div>
                    <span style={{ fontSize: 13, fontWeight: 600 }}>{p.platform}</span>
                    <span style={{ fontSize: 11, color: '#888', marginLeft: 8 }}>{p.posts} posts</span>
                  </div>
                  <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
                    <span style={{ fontSize: 11, color: '#3b82f6' }}>{(p.total_views || p.views || 0).toLocaleString()} views</span>
                    <span style={{ fontSize: 11, color: '#10b981' }}>{(p.avg_engagement || 0).toFixed(1)}% eng</span>
                    {p.revenue > 0 && <span style={{ fontSize: 11, color: '#f59e0b' }}>${p.revenue.toFixed(2)}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}

          {overview.topTopics?.length > 0 && (
            <div style={s.card}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 12, color: '#8b5cf6' }}>Top Topics</div>
              {overview.topTopics.slice(0, 8).map((t, i) => {
                const maxEng = Math.max(...overview.topTopics.map(x => x.avg_engagement || 0), 1);
                return (
                  <div key={i} style={{ marginBottom: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                      <span>{t.content_topic}</span>
                      <span style={{ color: '#10b981' }}>{(t.avg_engagement || 0).toFixed(1)}%</span>
                    </div>
                    <div style={s.bar()}>
                      <div style={s.barFill((t.avg_engagement / maxEng) * 100, '#8b5cf6')} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {overview.recentTrend?.length > 0 && (
            <div style={s.card}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 12, color: '#06b6d4' }}>14-Day Trend</div>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 4, height: 80 }}>
                {overview.recentTrend.slice().reverse().map((d, i) => {
                  const maxViews = Math.max(...overview.recentTrend.map(x => x.views || 0), 1);
                  const h = Math.max(4, ((d.views || 0) / maxViews) * 70);
                  return (
                    <div key={i} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                      <div style={{ width: '100%', height: h, background: '#06b6d4', borderRadius: 2, minWidth: 4 }}
                        title={`${d.day}: ${d.views} views, ${d.posts} posts`} />
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {!overview.total && <div style={{ textAlign: 'center', padding: 40, color: '#555' }}>No results recorded yet. Use “Record a result” to type in a post's numbers, or “YouTube views” to save views read from YouTube's public feed.</div>}
        </div>
      )}

      {tab === 'top' && (
        <div>
          {topPerformers.length === 0 && <div style={{ textAlign: 'center', padding: 40, color: '#555' }}>No performance data yet</div>}
          {topPerformers.map((item, i) => (
            <div key={item.id || i} style={s.card} onClick={() => setExpanded(expanded === i ? null : i)}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' }}>
                <div>
                  <span style={{ fontSize: 14, fontWeight: 700, color: '#10b981', marginRight: 8 }}>#{i + 1}</span>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>{item.content_topic || 'Untitled'}</span>
                  <span style={s.badge('#3b82f6')}>{item.platform}</span>
                  <span style={{ fontSize: 10, color: '#666', marginLeft: 6 }}>{SOURCE_WORD[item.source] || item.source || ''}</span>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: '#10b981' }}>{(item.engagement_rate || 0).toFixed(1)}%</div>
                  <div style={{ fontSize: 10, color: '#888' }}>{(item.views || 0).toLocaleString()} views</div>
                </div>
              </div>
              {expanded === i && (
                <div style={{ marginTop: 10, display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8 }}>
                  <div style={{ fontSize: 11, color: '#888' }}>Likes: <span style={{ color: '#e0e0e8' }}>{item.likes || 0}</span></div>
                  <div style={{ fontSize: 11, color: '#888' }}>Shares: <span style={{ color: '#e0e0e8' }}>{item.shares || 0}</span></div>
                  <div style={{ fontSize: 11, color: '#888' }}>Comments: <span style={{ color: '#e0e0e8' }}>{item.comments || 0}</span></div>
                  <div style={{ fontSize: 11, color: '#888' }}>CTR: <span style={{ color: '#e0e0e8' }}>{(item.click_through_rate || 0).toFixed(1)}%</span></div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {tab === 'insights' && (
        <div>
          <div style={{ marginBottom: 16 }}>
            <button onClick={generateInsights} disabled={generating || (overview?.total || 0) < 3} style={s.btn('#10b981', generating || (overview?.total || 0) < 3)}>
              {generating ? 'Generating...' : 'Generate AI Insights'}
            </button>
            {(overview?.total || 0) < 3 && <span style={{ fontSize: 11, color: '#777', marginLeft: 10 }}>Needs at least 3 recorded results ({overview?.total || 0} so far). The local model reads only the recorded numbers.</span>}
          </div>
          {insights.length === 0 && <div style={{ textAlign: 'center', padding: 40, color: '#555' }}>No insights yet — generate them from accumulated analytics data</div>}
          {insights.map((ins, i) => (
            <div key={ins.id || i} style={{ ...s.card, borderLeft: `3px solid ${ins.insight_type === 'recommendation' ? '#3b82f6' : ins.insight_type === 'warning' ? '#f59e0b' : '#10b981'}` }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <span style={s.badge(ins.insight_type === 'recommendation' ? '#3b82f6' : ins.insight_type === 'warning' ? '#f59e0b' : '#10b981')}>
                  {ins.insight_type || 'pattern'}
                </span>
                <span style={{ fontSize: 10, color: '#555' }}>
                  {ins.confidence ? `${(ins.confidence * 100).toFixed(0)}% confidence` : ''}
                </span>
              </div>
              <div style={{ fontSize: 13, lineHeight: 1.5 }}>{ins.insight}</div>
              {(ins.topic || ins.platform) && (
                <div style={{ fontSize: 11, color: '#888', marginTop: 6 }}>
                  {ins.topic && <span>Topic: {ins.topic}</span>}
                  {ins.topic && ins.platform && <span> · </span>}
                  {ins.platform && <span>Platform: {ins.platform}</span>}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {tab === 'search' && (
        <div>
          <div style={{ display: 'flex', gap: 10, marginBottom: 16 }}>
            <input value={searchTopic} onChange={e => setSearchTopic(e.target.value)} placeholder="Search by topic..."
              style={{ ...s.input, flex: 1 }} onKeyDown={e => e.key === 'Enter' && searchByTopic()} />
            <button onClick={searchByTopic} style={s.btn('#8b5cf6', false)}>Search</button>
          </div>
          {topicResults.length === 0 && <div style={{ textAlign: 'center', padding: 40, color: '#555' }}>Search for a topic to see its analytics</div>}
          {topicResults.map((item, i) => (
            <div key={item.id || i} style={s.card}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>{item.content_topic || 'Untitled'}</span>
                  <span style={s.badge('#3b82f6')}>{item.platform}</span>
                </div>
                <span style={{ fontSize: 13, fontWeight: 700, color: '#10b981' }}>{(item.engagement_rate || 0).toFixed(1)}%</span>
              </div>
              <div style={{ display: 'flex', gap: 14, marginTop: 6, fontSize: 11, color: '#888' }}>
                <span>{(item.views || 0).toLocaleString()} views</span>
                <span>{item.likes || 0} likes</span>
                <span>{item.shares || 0} shares</span>
                <span>{new Date(item.collected_at).toLocaleDateString()}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
