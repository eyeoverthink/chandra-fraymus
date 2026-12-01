/**
 * nomad.library_* — Project NOMAD's offline library for every agent: list the books, search them, read a page.
 *
 * NOMAD's kiwix-serve on fraymus-home (NOMAD_KIWIX_URL, see kiwix-http.js) holds ~41 books: Wikipedia, MedlinePlus,
 * NHS medicines, military medicine, Ready.gov, water treatment, StackExchange Q&A (repair, woodworking, outdoors,
 * amateur radio, gardening…), LibreTexts, Wikibooks, and devdocs for Python, Node, JavaScript, React, HTML, CSS, Git.
 * Read-only (GET/HEAD to that one host), so every tool is risk 'safe'.
 *
 * Search, measured on NOMAD 2026-12-01: one full-text request covers every indexed book of the library's main language
 * (0.1–0.9 s). 19 books have no full-text index (every devdocs set, LibreTexts, several prepper guides); those are
 * searched by title in parallel — the only way to find "git rebase" in the Git docs.
 */
import { kiwixHttpConfig, kiwixLibrary, pool } from './kiwix-http.js';
import { htmlToMarkdown } from '../hermes/free-tools.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';

// How long finished I/O waits for the event loop in THIS process. Inside the server a search took 3.9–5.0 s against
// 0.1–1.1 s standalone for the same query; this tells a busy server apart from a slow library.
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
const loopStats = () => { const out = { meanMs: Math.round(loopDelay.mean / 1e6), p99Ms: Math.round(loopDelay.percentile(99) / 1e6), maxMs: Math.round(loopDelay.max / 1e6) }; loopDelay.reset(); return out; };

const clip = (s, n) => String(s ?? '').slice(0, n);
const cap = (v, d, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const words = s => (String(s).toLowerCase().match(/[a-z0-9']+/g) || []).filter(w => w.length > 1);

// Words a question is made of that say nothing about its subject. An agent passes the user's sentence as the query,
// and "what should I do right now if someone has a deep cut…" ranked Wikipedia's general First aid article first.
const FILLER = new Set(('a an the and or but if then so to of in on at by for with from into onto about as is are was were be been being ' +
  'do does did done doing have has had having i me my we us our you your he she it its they them their someone somebody something anyone ' +
  'what whats which who whom whose when where why how should would could can will shall may might must right now just really very please ' +
  'tell explain show give help need want know find look up get make way best good some any there here this that these those than ' +
  'like more most also only even still yet ever immediately quickly not much many whether').split(' '));
/** The words of a question that carry its subject ("deep cut forearm stop bleeding"); the question itself if none do. */
export function contentWords(query) {
  const kept = (String(query).match(/[A-Za-z0-9'][A-Za-z0-9'.+#-]*/g) || []).filter(w => !FILLER.has(w.toLowerCase().replace(/'s$/, '')));
  return kept.length ? kept.join(' ') : String(query).trim();
}

/** A title found by title search in an unindexed book counts when it shares half the query's words (by stem). */
export function titleMatches(title, query) {
  const q = words(query), t = words(title).map(w => w.slice(0, 5));
  if (!q.length) return false;
  const hit = q.filter(w => t.includes(w.slice(0, 5))).length;
  return hit >= Math.ceil(q.length / 2);
}

/** The query for one book's title search: without the words its own title or name says ("Git Docs": git, docs). */
export function forBook(query, book) {
  const own = new Set([...words(book.title), ...words(String(book.name || '').replace(/[_.-]/g, ' '))]);
  const kept = (String(query).match(/[A-Za-z0-9']+/g) || []).filter(w => !own.has(w.toLowerCase()));
  return kept.length ? kept.join(' ') : String(query);
}

/** Newest edition per book name (the catalog is already newest first). */
const newest = list => [...new Map(list.map(b => [b.name || b.content, b])).values()];

/** "book/path/in/book", "/content/book/…" or a full library URL → { content, key }; null when it is none of those. */
export function splitPath(raw, base = '') {
  let p = String(raw || '').trim();
  if (base && p.startsWith(base)) p = p.slice(base.length);
  p = p.replace(/^\/+/, '').replace(/^content\//, '').split(/[?#]/)[0];
  const i = p.indexOf('/');
  if (i <= 0 || i === p.length - 1) return null;
  let key = p.slice(i + 1);
  try { key = decodeURIComponent(key); } catch { /* already decoded */ }
  return { content: p.slice(0, i), key };
}

export function createNomadLibrary(cfg = kiwixHttpConfig(), opts = {}) {
  const lib = cfg.ready ? kiwixLibrary(cfg, opts) : null;
  const notReady = () => ({ error: `NOMAD's library is not configured: ${(cfg.problems || []).join('; ')}` });
  const view = b => ({ book: b.content, title: b.title, language: b.language, articles: b.articles, fullText: b.fullText, category: b.category || undefined, summary: clip(b.summary, 140) || undefined });

  async function books() {
    if (!lib) return notReady();
    const list = newest(await lib.catalog());
    return { library: cfg.base, count: list.length, books: list.map(view) };
  }

  async function search({ query, book, limit, readChars } = {}) {
    if (!lib) return notReady();
    const asked = clip(query, 200).trim();
    if (!asked) return { error: 'query is required' };
    const q = contentWords(asked);
    const n = cap(limit, 8, 1, 20);
    const tStart = Date.now();
    const all = newest(await lib.catalog());
    const timing = { catalogMs: Date.now() - tStart };
    let scope, scopeName;
    if (book) {
      const b = await lib.findBook(book);
      if (!b) return { error: `no book "${clip(book, 80)}" in the library — nomad.library_books lists them`, someBooks: all.slice(0, 12).map(x => x.title) };
      scope = [b]; scopeName = b.title;
    } else {
      // kiwix-serve refuses a search over books of different languages: search the library's main language
      const counts = all.reduce((m, b) => m.set(b.language, (m.get(b.language) || 0) + 1), new Map());
      const lang = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
      scope = all.filter(b => b.language === lang); scopeName = `${scope.length} books (language ${lang})`;
    }
    const indexed = scope.filter(b => b.fullText).map(b => b.content), titleOnly = scope.filter(b => !b.fullText);
    // Full text as a vote: the content words together, then each neighbouring pair ("stop bleeding", "jumper cables").
    // All five words of "deep cut forearm stop bleeding" together find few pages, and odd ones (Bleeding time, a lab
    // test); a page found by more of the searches ranks higher, ties keep the first search's order.
    const qw = q.split(/\s+/), tries = [...new Set([q, ...qw.slice(0, -1).map((w, i) => `${w} ${qw[i + 1]}`)])].slice(0, 7);
    const vote = async () => {
      const lists = await pool(tries, 4, t => lib.fullText(indexed, t, n).catch(e => ({ error: e.message })));
      if (lists.every(l => l.error)) return { error: lists[0].error };
      const score = new Map(), first = new Map(), hit = new Map();
      lists.forEach((l, k) => (l.error ? [] : l).forEach((h, rank) => {
        const id = `${h.book}/${h.key}`;
        score.set(id, (score.get(id) || 0) + 1 + (k === 0 ? 0.5 : 0) + (n - rank) / (10 * n)); // the whole query counts a little more
        if (!first.has(id)) { first.set(id, first.size); hit.set(id, h); }
      }));
      return [...score.keys()].sort((a, b) => score.get(b) - score.get(a) || first.get(a) - first.get(b)).slice(0, n).map(id => hit.get(id));
    };
    const timed = (key, p) => { const s = Date.now(); return Promise.resolve(p).then(v => { timing[key] = Date.now() - s; return v; }); };
    const [ft, sugg] = await Promise.all([
      timed('fullTextMs', indexed.length ? vote() : []),
      // one named book is searched by title as well, so an exact title comes first even in an indexed book; words that
      // name the book itself are dropped for it ("react useEffect" → "useEffect" in React Docs, whose page is "useEffect")
      timed('titlesMs', pool(book ? scope : titleOnly, 8, b => { const bq = forBook(q, b); return lib.suggest(b.content, bq, 5).then(hs => hs.map(h => ({ ...h, q: bq }))).catch(() => []); })),
    ]);
    if (ft.error && !sugg.flat().length) return { error: `the library did not answer: ${clip(ft.error, 160)}` };
    const byTitle = sugg.flat().filter(h => titleMatches(h.title, h.q));
    const seen = new Set(), results = [];
    const titleOf = c => (scope.find(b => b.content === c) || {}).title;
    const add = h => {
      const id = `${h.book}/${h.key}`;
      // found by title AND by full text: one result, with the snippet the full text gave
      if (seen.has(id)) { const r = results.find(x => x.path === id); if (r && h.snippet && !r.snippet) { r.snippet = h.snippet; delete r.foundBy; } return; }
      seen.add(id); results.push({ book: h.book, bookTitle: titleOf(h.book), title: h.title, path: id, ...(h.snippet ? { snippet: h.snippet } : {}), ...(h.snippet === undefined ? { foundBy: 'title' } : {}) }); };
    // named book: title matches first, then full text. Whole library: full text, then up to half as many titles from
    // the unindexed books (docs and guides would otherwise never appear)
    // A title holding EVERY word asked of its book ("git rebase" in the Git docs) is the best answer there is: it leads
    const whole = h => { const t = words(h.title).map(w => w.slice(0, 5)); return words(h.q).every(w => t.includes(w.slice(0, 5))); };
    const strong = byTitle.filter(whole), weak = byTitle.filter(h => !whole(h));
    if (book) { strong.forEach(add); weak.forEach(add); (ft.error ? [] : ft).forEach(add); }
    else { strong.slice(0, 3).forEach(add); (ft.error ? [] : ft).slice(0, n).forEach(add); weak.slice(0, Math.max(2, Math.ceil(n / 2))).forEach(add); }
    const shown = results.slice(0, book ? n : n + 3 + Math.max(2, Math.ceil(n / 2)));
    // the best page's text comes with the results: one call is enough to answer and cite, even when the run was not
    // offered nomad.library_read (pages that are pictures or fail to load are skipped for the next)
    // Which page is "best": the one of the first five whose TITLE shares most of the question's words (Bleeding over
    // First aid for "deep cut … stop bleeding"); ties keep the search's own order. A picture or a near-empty page is
    // skipped for the next.
    const qs = words(q).map(w => w.slice(0, 5));
    const overlap = r => { const t = new Set(words(r.title).map(w => w.slice(0, 5))); return qs.filter(w => t.has(w)).length; };
    const order = shown.slice(0, 5).map((r, i) => ({ r, i, o: overlap(r) })).sort((a, b) => b.o - a.o || a.i - b.i).map(x => x.r);
    let best = null;
    const tBest = Date.now();
    for (const r of order.slice(0, 3)) {
      const page = await read({ path: r.path, maxChars: cap(readChars, 2500, 500, 8000) });
      if (!page.error && page.chars > 200) {
        best = { book: page.bookTitle, title: page.title, path: page.path, text: page.text, truncated: page.truncated, cite: `${page.bookTitle}, "${page.title}" (Project NOMAD offline library)` };
        break;
      }
    }
    timing.bestPageMs = Date.now() - tBest;
    timing.eventLoop = loopStats(); // since the previous search (or since the server started)
    return {
      query: asked, ...(q !== asked ? { searchedFor: q } : {}), scope: scopeName, ms: Date.now() - tStart, timing,
      // Never "cite this" unconditionally: a first-aid question once got Wikipedia "Bleeding time" (a lab test done on
      // the forearm) as its best page, and the agent cited it under an answer it wrote from memory
      ...(best ? { best, instruction: `Read best.text first. Only if it actually answers the question, answer from it and name the source: ${best.cite}. If it does not answer the question, say the offline library had no direct answer, do not cite it, and look at the other results (nomad.library_read) or answer with that caveat.` } : {}), results: shown,
      ...(titleOnly.length && !book ? { note: `${titleOnly.length} books have no full-text index and were searched by title only` } : {}),
      ...(!results.length ? { hint: 'nothing found: try fewer or plainer words, or name a book (nomad.library_books)' } : {}),
    };
  }

  async function read({ path, maxChars } = {}) {
    if (!lib) return notReady();
    const sp = splitPath(path, cfg.base);
    if (!sp) return { error: 'path must be "book/page" as nomad.library_search returns it' };
    const b = (await lib.catalog()).find(x => x.content === sp.content);
    if (!b) return { error: `no book "${clip(sp.content, 80)}" in the library` };
    let p;
    try { p = await lib.page(b.content, sp.key); } catch (e) { return { error: e.status === 404 ? `no page "${clip(sp.key, 120)}" in ${b.title}` : clip(e.message, 200) }; }
    if (!/<(html|body|p|div|h1)\b/i.test(p.body)) return { error: 'that path is not a page (an image or a file)' };
    const { title, markdown } = htmlToMarkdown(p.body, p.url);
    // links become their text: in-library URLs would only spend the agent's characters
    // links become their text (in-library URLs would only spend the agent's characters); reference marks "[ 12 ]" go
    const text = markdown.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s?\[\s?\d{1,3}\s?\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
    const max = cap(maxChars, 8000, 500, 30000);
    return { book: b.content, bookTitle: b.title, title: title || sp.key.replace(/_/g, ' '), path: `${b.content}/${sp.key}`, url: lib.url(b.content, sp.key), chars: text.length, truncated: text.length > max, text: text.slice(0, max) };
  }

  return { ready: !!lib, books, search, read };
}

const str = (maxLength, description, extra = {}) => ({ type: 'string', maxLength, description, ...extra });

export function createNomadLibraryTools(env = process.env) {
  let lib = null;
  const L = () => (lib ??= createNomadLibrary(kiwixHttpConfig(env)));
  return [
    {
      name: 'nomad.library_books', group: 'nomad', risk: 'safe',
      description: "List the books in Project NOMAD's offline library on fraymus-home: Wikipedia, MedlinePlus, NHS medicines, military medicine, Ready.gov, water treatment, food storage, StackExchange Q&A (repair, woodworking, outdoors, amateur radio, gardening, cooking), LibreTexts, Wikibooks, and docs for Python, Node.js, JavaScript, React, HTML, CSS and Git. Works with no internet.",
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => L().books(),
    },
    {
      name: 'nomad.library_search', group: 'nomad', risk: 'safe',
      // The fleet offers each run ~24 of 400+ tools, ranked by words the task shares with the FIRST 80 words of a
      // description — so this opens with the words people ask with, not with what the library is called
      description: "Look up how-to and reference answers offline: first aid, bleeding, wound, cut, burn, injury, illness, symptoms, medicine, drug dose; drinking water, purify, food, cooking, storage, shelter, fire, knots, rope; repair, fix, car, engine, battery, plumbing, electrical, woodworking, garden, radio; science, chemistry, physics, biology, math, history, encyclopedia; programming, Python, JavaScript, React, Node, Git, HTML, CSS. Searches Project NOMAD's library (Wikipedia, MedlinePlus, Q&A sites, survival guides, docs) and returns the best page's text plus more results. Example: {\"query\": \"stop severe bleeding\"}",
      parameters: { type: 'object', properties: {
        query: str(200, 'What to look for, in plain words', { minLength: 1 }),
        book: str(120, 'Optional: one book to search (title or name from nomad.library_books)'),
        limit: { type: 'integer', minimum: 1, description: 'How many results (default 8, at most 20)' },
      }, required: ['query'], additionalProperties: false },
      execute: async ({ args }) => L().search(args),
    },
    {
      name: 'nomad.library_read', group: 'nomad', risk: 'safe',
      description: "Read one page of Project NOMAD's offline library as text (headings, paragraphs, lists, code blocks). Pass the path exactly as nomad.library_search returned it. Cite the book and title when you use what it says.",
      parameters: { type: 'object', properties: {
        path: str(400, 'The page path from nomad.library_search, e.g. "medlineplus.gov_en_all_2025-01/medlineplus.gov/ency/article/000045.htm"', { minLength: 3 }),
        maxChars: { type: 'integer', minimum: 1, description: 'Most characters to return (default 8000, at most 30000)' },
      }, required: ['path'], additionalProperties: false },
      execute: async ({ args }) => L().read(args),
    },
  ];
}
