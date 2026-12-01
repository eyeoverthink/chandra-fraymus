import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { kiwixHttpConfig } from '../server/media/kiwix-http.js';
import { createNomadLibrary, createNomadLibraryTools, titleMatches, splitPath, forBook } from '../server/media/nomad-library-tools.js';
import { checkSchema, assertSchema } from '../server/agent/schema.js';

// A stand-in for NOMAD's kiwix-serve: an indexed English encyclopedia, an UNINDEXED docs set (title search only, like
// every devdocs book on NOMAD), an indexed medical book, and a multilingual book that may not join a cross-book search.
const WIKI = 'wikipedia_en_all_maxi_2026-02', GIT = 'devdocs_en_git_2026-10', MED = 'medlineplus.gov_en_all_2025-01', TED = 'ted_mul_ted-ed_2026-01';
const BOOKS = [
  { content: WIKI, name: 'wikipedia_en_all', title: 'Wikipedia', lang: 'eng', ft: true },
  { content: GIT, name: 'devdocs_en_git', title: 'Git Docs', lang: 'eng', ft: false },
  { content: MED, name: 'medlineplus.gov_en_all', title: 'MedlinePlus', lang: 'eng', ft: true },
  { content: TED, name: 'ted_mul_ted-ed', title: 'TED-Ed', lang: 'eng,fra,spa', ft: true },
];
const PAGES = {
  [`${WIKI}/Rebasing`]: { title: 'Rebasing', html: '<html><head><title>Rebasing</title></head><body><p>In software, rebasing replays commits onto a new base so the history reads as a straight line.</p></body></html>' },
  [`${GIT}/git-rebase`]: { title: 'git rebase', html: '<html><head><title>git rebase</title></head><body><main><h1>git-rebase</h1><p>Reapply commits on top of another base tip, as described in <a href="/content/devdocs_en_git_2026-10/git-commit">git commit</a>. This paragraph is long enough to be the main article body of the page.</p><pre>git rebase --onto main topic</pre><ul><li>--interactive</li></ul><p>More text so the main element is longer than four hundred characters and is chosen as the article body by the converter, which ignores short main elements entirely.</p></main></body></html>' },
  [`${MED}/ency/article/000045.htm`]: { title: 'Bleeding', html: '<html><head><title>Bleeding</title></head><body><p>Bleeding is the loss of blood. Apply direct pressure to stop it.</p></body></html>' },
};

function stub() {
  const seen = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    seen.push({ path: u.pathname, books: u.searchParams.getAll('books.name'), q: u.searchParams.get('pattern') ?? u.searchParams.get('term') });
    const send = (code, body, type = 'text/html') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
    if (u.pathname === '/catalog/v2/entries') return send(200, `<feed>${BOOKS.map(b => `<entry><title>${b.title}</title><updated>2026-10-01T00:00:00Z</updated><summary>${b.title} summary</summary><language>${b.lang}</language><name>${b.name}</name><tags>_ftindex:${b.ft ? 'yes' : 'no'}</tags><articleCount>10</articleCount><link type="text/html" href="/content/${b.content}" /></entry>`).join('')}</feed>`);
    if (u.pathname === '/suggest') {
      const c = u.searchParams.get('content'), t = (u.searchParams.get('term') || '').toLowerCase();
      const list = Object.entries(PAGES).filter(([p, a]) => p.startsWith(`${c}/`) && t.split(' ').every(w => a.title.toLowerCase().includes(w)))
        .map(([p, a]) => ({ value: a.title, label: a.title, kind: 'path', path: p.slice(c.length + 1) }));
      return send(200, JSON.stringify(list), 'application/json');
    }
    if (u.pathname === '/search') {
      const books = u.searchParams.getAll('books.name'), langs = new Set(books.map(c => BOOKS.find(b => b.content === c)?.lang));
      if (langs.size > 1) return send(400, 'Two or more books in different languages would participate in search');
      if (books.some(c => !BOOKS.find(b => b.content === c)?.ft)) return send(400, 'book has no full-text index');
      const ws = (u.searchParams.get('pattern') || '').toLowerCase().split(/\s+/);
      const items = Object.entries(PAGES).filter(([p, a]) => books.some(c => p.startsWith(`${c}/`)) && ws.every(w => a.html.toLowerCase().includes(w)))
        .map(([p, a]) => `<item>\n<title>${a.title}</title>\n<link>/content/${p}</link>\n<description><b>${a.title}</b> snippet text</description></item>`);
      return send(200, `<rss><channel>${items.join('')}</channel></rss>`);
    }
    const m = u.pathname.match(/^\/content\/(.+)$/);
    if (m && PAGES[decodeURIComponent(m[1])]) return send(200, PAGES[decodeURIComponent(m[1])].html);
    send(404, 'Not Found');
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, seen, cfg: kiwixHttpConfig({ NOMAD_KIWIX_URL: `http://localhost:${server.address().port}` }) })));
}

test('helpers: title relevance, paths, and the words a book already says', () => {
  assert.ok(titleMatches('How do you purify water?', 'purify water'));
  assert.ok(titleMatches('Water purification', 'purify water'), 'stems count');
  assert.ok(!titleMatches('Knot tying', 'purify water'));
  assert.deepEqual(splitPath(`${GIT}/git-rebase`), { content: GIT, key: 'git-rebase' });
  assert.deepEqual(splitPath(`/content/${MED}/ency/article/000045.htm`), { content: MED, key: 'ency/article/000045.htm' });
  assert.deepEqual(splitPath(`http://fraymus-home:8090/content/${WIKI}/Black_hole?x=1`, 'http://fraymus-home:8090'), { content: WIKI, key: 'Black_hole' });
  assert.equal(splitPath('no-slash'), null); assert.equal(splitPath(`${WIKI}/`), null);
  assert.equal(forBook('react useEffect', { title: 'React Docs', name: 'devdocs_en_react' }), 'useEffect');
  assert.equal(forBook('git rebase', { title: 'Git Docs', name: 'devdocs_en_git' }), 'rebase');
  assert.equal(forBook('git', { title: 'Git Docs', name: 'devdocs_en_git' }), 'git', 'never an empty query');
});

test('search: one full-text request over the indexed books of one language, titles from the unindexed ones', async () => {
  const { server, seen, cfg } = await stub();
  try {
    const L = createNomadLibrary(cfg);
    const r = await L.search({ query: 'git rebase' });
    assert.equal(r.results[0].bookTitle, 'Git Docs', 'a title holding every word asked leads');
    assert.equal(r.results[0].path, `${GIT}/git-rebase`);
    assert.equal(r.results[0].foundBy, 'title');
    // the best page's text comes with the results, so one call is enough even when nomad.library_read was not offered
    assert.equal(r.best.title, 'git rebase'); assert.match(r.best.text, /git rebase --onto main topic/);
    assert.match(r.note, /1 books have no full-text index/);
    const ft = seen.filter(s => s.path === '/search');
    assert.deepEqual(ft.map(s => s.q), ['git rebase'], 'a two-word query has no other pair to vote with');
    for (const s of ft) assert.deepEqual(s.books.sort(), [MED, WIKI].sort(), 'each request covers every indexed book of one language, never the multilingual or unindexed ones');
    // a longer question: filler dropped, then the phrase and each neighbouring pair vote
    seen.length = 0;
    const longer = await L.search({ query: 'what should I do right now about git rebase conflicts?' });
    assert.equal(longer.searchedFor, 'git rebase conflicts');
    assert.deepEqual(seen.filter(s => s.path === '/search').map(s => s.q), ['git rebase conflicts', 'git rebase', 'rebase conflicts']);
    assert.equal(seen.find(s => s.path === '/suggest').q, 'rebase conflicts', 'the docs set is searched without its own name ("git")');

    const one = await L.search({ query: 'bleeding', book: 'medlineplus' });
    assert.equal(one.scope, 'MedlinePlus');
    assert.equal(one.results[0].title, 'Bleeding'); assert.match(one.results[0].snippet, /Bleeding snippet/);
    assert.equal(one.best, undefined, 'a page with almost no text is not offered as the answer');
    assert.match((await L.search({ query: 'x', book: 'Encyclopaedia Galactica' })).error, /no book .* nomad\.library_books/);
    assert.match((await L.search({ query: '  ' })).error, /query is required/);
    assert.match((await L.search({ query: 'zebra unicorn' })).hint, /nothing found/);

    const b = await L.books();
    assert.equal(b.count, 4); assert.equal(b.books.find(x => x.title === 'Git Docs').fullText, false);
  } finally { server.close(); }
});

test('read: a page as text with its code kept and links reduced to words; nothing outside a known book', async () => {
  const { server, cfg } = await stub();
  try {
    const L = createNomadLibrary(cfg);
    const r = await L.read({ path: `${GIT}/git-rebase` });
    assert.equal(r.bookTitle, 'Git Docs');
    assert.match(r.text, /```\ngit rebase --onto main topic\n```/);
    assert.match(r.text, /described in git commit\./);
    assert.doesNotMatch(r.text, /\]\(|http/);
    const tiny = await L.read({ path: `${GIT}/git-rebase`, maxChars: 1 });
    assert.equal(tiny.text.length, Math.min(500, tiny.chars), 'clamped to the 500-character floor, not refused');
    assert.equal((await L.read({ path: `${GIT}/git-rebase`, maxChars: 600 })).truncated, false);
    assert.match((await L.read({ path: `${GIT}/../../etc/passwd` })).error, /not a page path/);
    assert.match((await L.read({ path: `${GIT}/a//b` })).error, /not a page path/);
    // a trailing slash is a real page in the web-archive books (NHS medicines); it reaches the server, which says no page
    assert.match((await L.read({ path: `${MED}/medicines/paracetamol/` })).error, /no page/);
    assert.match((await L.read({ path: 'secret_book/x' })).error, /no book/);
    assert.match((await L.read({ path: `${WIKI}/No_such_page` })).error, /no page/);
    assert.match((await L.read({ path: 'nope' })).error, /book\/page/);
  } finally { server.close(); }
});

test('the tools: valid fleet schemas, read-only, and a clear answer when NOMAD is not configured', async () => {
  const tools = createNomadLibraryTools({});
  assert.deepEqual(tools.map(t => t.name), ['nomad.library_books', 'nomad.library_search', 'nomad.library_read']);
  for (const t of tools) {
    checkSchema(t.parameters);
    assert.equal(t.risk, 'safe'); assert.equal(t.group, 'nomad');
  }
  // the per-run offer ranks tools by words shared with a description's first 80 words: before the description spoke
  // the words people ask with, a first-aid question ranked the library #395 of 408 and it was never offered
  const { rankTools } = await import('../server/fleet/tool-select.js');
  const filler = Array.from({ length: 60 }, (_, i) => ({ name: `other.tool_${i}`, description: 'Does something unrelated with files and agents.' }));
  for (const ask of ['What should I do if a deep cut will not stop bleeding?', 'How do I make river water safe to drink?', 'My car battery is dead, how do I connect jumper cables?']) {
    const pos = rankTools([...filler, ...tools], ask).findIndex(r => r.t.name === 'nomad.library_search');
    assert.ok(pos === 0, `library_search should rank first among unrelated tools for "${ask}" (was #${pos + 1})`);
  }
  assertSchema({ query: 'purify water', limit: 50 }, tools[1].parameters); // a big limit is clamped, never refused
  assert.match((await tools[1].execute({ args: { query: 'x' } })).error, /not configured: NOMAD_KIWIX_URL is not set/);

  const { server, cfg } = await stub();
  try {
    const live = createNomadLibraryTools({ NOMAD_KIWIX_URL: cfg.base });
    const r = await live[1].execute({ args: { query: 'bleeding', limit: 50 } });
    assert.equal(r.results[0].title, 'Bleeding');
  } finally { server.close(); }
});
