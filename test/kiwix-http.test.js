import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { groundFacts, groundingSources } from '../server/media/make.js';
import { kiwixHttpConfig, kiwixHttpSource, articleText, decodeEntities, geoOf } from '../server/media/kiwix-http.js';

// A stand-in kiwix-serve, answering in the shapes kiwix-serve 3.8.1 on NOMAD returned on 2026-12-01.
const ARTICLES = {
  Emu_War: { title: 'Emu War', html: `<html><head><title>Emu War</title></head><body><table class="infobox"><tr><td>infobox noise that must not appear</td></tr></table>
    <p>The <b>Emu War</b> was a nuisance wildlife management military operation undertaken in Australia over the later part of 1932 to address public concern over the number of emus in the Campion district of Western Australia.<sup>[1]</sup></p>
    <p>Soldiers armed with Lewis guns were deployed, and the operation was widely reported as a failure &amp; a joke.</p>
    <h2>Background</h2><p>After the First World War, ex-soldiers took up farming in the region and suffered losses.</p><ul><li>Farmers asked for help</li></ul></body></html>` },
  HIV: { title: 'HIV', html: '<html><head><title>HIV</title></head><body><p>The human immunodeficiency viruses are two species of virus that infect humans and attack the immune system over many years.</p></body></html>' },
  Edinburgh_Castle: { title: 'Edinburgh Castle', html: '<html><head><title>Edinburgh Castle</title></head><body><span class="geo">55.94861; -3.20083</span><p>Edinburgh Castle is a historic castle in Edinburgh, Scotland, standing on Castle Rock above the city.</p></body></html>' },
};
const REDIRECTS = { Great_Emu_War: 'Emu_War', 'Emu_War/History': 'History_of_the_Emu_War' };
ARTICLES.History_of_the_Emu_War = { title: 'History of the Emu War', html: '<html><head><title>History of the Emu War</title></head><body><p>The history of the Emu War begins with soldier settlers in Western Australia after the First World War.</p></body></html>' };
const OLD = 'wikipedia_en_all_maxi_2025-06', NEW = 'wikipedia_en_all_maxi_2026-02';
const entry = (content, updated) => `<entry><title>Wikipedia</title><updated>${updated}</updated><name>wikipedia_en_all</name><articleCount>18982214</articleCount><link type="text/html" href="/content/${content}" /></entry>`;

function stub() {
  const seen = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    seen.push(u.pathname + u.search);
    const send = (code, body, type = 'text/html') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
    if (req.headers.host?.startsWith('127.0.0.1')) return send(404, '404 page not found\n', 'text/plain'); // tailscale serve by IP
    if (u.pathname === '/catalog/v2/entries') return send(200, `<feed>${entry(OLD, '2025-06-01T00:00:00Z')}${entry(NEW, '2026-02-15T00:00:00Z')}</feed>`, 'application/atom+xml');
    if (u.pathname === '/suggest') {
      const t = (u.searchParams.get('term') || '').toLowerCase();
      const list = Object.entries(ARTICLES).filter(([, a]) => a.title.toLowerCase().includes(t)).map(([p, a]) => ({ value: a.title, label: a.title, kind: 'path', path: p }));
      if (t.includes('great emu')) list.push({ value: 'Great Emu War', label: 'x', kind: 'path', path: 'Great_Emu_War' });
      if (t === 'emu war history') list.unshift({ value: 'Emu War/History', label: 'x', kind: 'path', path: 'Emu_War/History' });
      return send(200, JSON.stringify([...list, { value: `${t} `, label: 'containing…', kind: 'pattern' }]), 'application/json');
    }
    if (u.pathname === '/search') {
      assert.equal(u.searchParams.get('books.name'), NEW, 'the newest edition is searched');
      const ws = (u.searchParams.get('pattern') || '').toLowerCase().split(/\s+/);
      const items = Object.entries(ARTICLES).filter(([, a]) => ws.every(w => a.html.toLowerCase().includes(w)))
        .map(([p, a]) => `<item>\n      <title>${a.title}</title>\n      <link>/content/${NEW}/${p}</link>\n      <description>…</description></item>`);
      return send(200, `<?xml version="1.0"?><rss><channel><title>Search</title>${items.join('')}</channel></rss>`, 'application/rss+xml');
    }
    const m = u.pathname.match(/^\/content\/([^/]+)\/(.+)$/);
    if (m) {
      const p = decodeURIComponent(m[2]);
      if (REDIRECTS[p]) { res.writeHead(302, { Location: `/content/${m[1]}/${REDIRECTS[p]}` }); return res.end(); }
      if (ARTICLES[p]) return send(200, ARTICLES[p].html);
      return send(404, 'Not Found: no entry');
    }
    send(404, 'nope');
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, seen, port: server.address().port })));
}
// 'localhost' is the name tailscale would route; '127.0.0.1' plays the bare IP it refuses
const nameCfg = port => kiwixHttpConfig({ NOMAD_KIWIX_URL: `http://localhost:${port}` });

test('article text: the opening only, tables and references skipped, entities decoded', () => {
  const t = articleText(ARTICLES.Emu_War.html);
  assert.match(t, /^The Emu War was a nuisance/);
  assert.match(t, /failure & a joke\.$/);
  assert.doesNotMatch(t, /infobox noise|\[1\]|ex-soldiers|Farmers asked/);
  const whole = articleText(ARTICLES.Emu_War.html, { whole: true });
  assert.match(whole, /ex-soldiers took up farming/); assert.match(whole, /Farmers asked for help/);
  assert.equal(decodeEntities('&#x2013; &#8212; &nbsp;&lt;b&gt; &bogus;'), '– —  <b> &bogus;');
  assert.deepEqual(geoOf(ARTICLES.Edinburgh_Castle.html), { lat: 55.94861, lon: -3.20083 });
});

test('NOMAD library: newest edition, title suggestions before the full-text vote, redirects and coordinates', async () => {
  const { server, seen, port } = await stub();
  try {
    const src = kiwixHttpSource(nameCfg(port));
    assert.equal(src.final, false, 'a snapshot is not the last word');
    const hits = await src.search('the emu war in australia');
    assert.equal(hits[0].title, 'Emu War');
    assert.equal(hits[0].key, 'Emu_War');
    assert.equal(seen.filter(s => s.startsWith('/search')).length, 0, 'a title fitted, so the slow full-text vote was skipped');
    // a suggestion that is a redirect is named by the article it leads to (live: "Immune System" → Immune system)
    assert.deepEqual((await src.search('the great emu war'))[0], { title: 'Emu War', key: 'Emu_War' });
    // a fitting suggestion is kept even when the article it leads to has a word that was not asked ("of", "the")
    assert.deepEqual((await src.search('emu war history'))[0], { title: 'History of the Emu War', key: 'History_of_the_Emu_War' });
    // no title fits: the full-text vote finds the article from its words
    assert.equal((await src.search('soldiers lewis guns'))[0].title, 'Emu War');
    assert.ok(seen.some(s => s.startsWith('/search')), 'the vote ran');
    assert.match(await src.intro('Great_Emu_War'), /Lewis guns/, 'a redirect is followed to the article');
    assert.match(src.url('Emu_War'), new RegExp(`/content/${NEW}/Emu_War$`));
    const c = await src.coords(['edinburgh castle', 'Nowhere Special']);
    assert.deepEqual(c, { 'edinburgh castle': { lat: 55.94861, lon: -3.20083, title: 'Edinburgh Castle' } });
    const info = await src.info();
    assert.equal(info.book, NEW); assert.equal(info.articles, 18982214);
    assert.equal(seen.filter(s => s.startsWith('/catalog')).length, 1, 'the edition is read once and cached');

    // grounding through it, end to end
    const r = await groundFacts('a 40 second story short about the emu war', { sources: [src] });
    assert.equal(r.title, 'Emu War'); assert.match(r.source, /NOMAD library/); assert.match(r.text, /1932/);
    assert.match(await r.article(), /ex-soldiers/);
  } finally { server.close(); }
});

test('a miss in NOMAD passes the question on; a miss in a final source does not', async () => {
  const { server, port } = await stub();
  try {
    const nomad = kiwixHttpSource(nameCfg(port));
    const LONG = 'The 2026 Winter Olympics were a multi-sport event held in Milan and Cortina d\'Ampezzo in Italy. '.repeat(4);
    const calls = [];
    const live = { name: 'Wikipedia', ready: true, url: k => k, async search(s) { calls.push(s); return [{ title: 'Winter Olympics', key: 1 }]; }, async intro() { return LONG; } };
    const r = await groundFacts('a short film about the winter olympics', { sources: [nomad, live] });
    assert.equal(r.title, 'Winter Olympics');
    assert.equal(calls.length, 1, 'the live source was asked after NOMAD had nothing');
    assert.match(r.why, /no article whose title matches .* in Wikipedia \(NOMAD library/);

    const never = { name: 'after', ready: true, url: k => k, async search() { throw new Error('must not be asked'); } };
    const r2 = await groundFacts('a short film about the winter olympics', { sources: [live, never].map((s, i) => i ? s : { ...s, async search() { return [{ title: 'Other', key: 2 }]; } }) });
    assert.match(r2.why, /no article whose title matches/);
  } finally { server.close(); }
});

test('the bare-IP trap is named, and the library must be on this network', async () => {
  const { server, port } = await stub();
  try {
    const byIp = kiwixHttpSource(kiwixHttpConfig({ NOMAD_KIWIX_URL: `http://127.0.0.1:${port}` }));
    await assert.rejects(byIp.search('emu war'), /tailscale serve routes by host name/);
  } finally { server.close(); }
  assert.match(kiwixHttpConfig({ NOMAD_KIWIX_URL: 'http://8.8.8.8:8090' }).problems[0], /public address/);
  assert.equal(kiwixHttpConfig({}).ready, false);
  assert.equal(kiwixHttpConfig({ NOMAD_KIWIX_URL: 'ftp://fraymus-home' }).ready, false);
  assert.equal(kiwixHttpConfig({ NOMAD_KIWIX_URL: 'http://u:p@fraymus-home:8090' }).ready, false);
  // a name that resolves to a public address is refused before any request is sent
  let fetched = 0;
  const pub = kiwixHttpSource(kiwixHttpConfig({ NOMAD_KIWIX_URL: 'http://library.example:8090' }), { resolve: async () => [{ address: '93.184.216.34' }], fetchImpl: async () => { fetched++; throw new Error('sent'); } });
  await assert.rejects(pub.search('emu war'), /resolves to a public address/);
  assert.equal(fetched, 0);
});

test('source order: NOMAD first when configured; the modes reorder', () => {
  const names = env => groundingSources({ ...env, OFFLINE_WIKI_ZIM: '', OFFLINE_WIKI_SSH: '' }).map(s => s.name.split(' (')[0] + (s.name.includes('NOMAD') ? ':nomad' : ''));
  assert.deepEqual(names({ NOMAD_KIWIX_URL: 'http://fraymus-home:8090' }), ['Wikipedia:nomad', 'Wikipedia']);
  assert.deepEqual(names({ NOMAD_KIWIX_URL: 'http://fraymus-home:8090', CREATION_GROUNDING_SOURCE: 'online' }), ['Wikipedia', 'Wikipedia:nomad']);
  assert.deepEqual(names({}), ['Wikipedia']);
});
