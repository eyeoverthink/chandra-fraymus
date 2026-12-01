/**
 * Project NOMAD's library as a grounding source: its kiwix-serve, read over HTTP on the tailnet.
 *
 * NOMAD (Crosstalk Solutions' offline knowledge server) runs on fraymus-home and publishes its Kiwix server to the
 * tailnet with `tailscale serve` (http://fraymus-home:8090). kiwix-serve keeps every book's full-text index open, so a
 * search across all of Wikipedia answers in 0.02–0.1 s, where scripts/offline-wiki.py has to start Python and open a
 * 127 GB file for each lookup (8–24 s measured 2026-12-01).
 *
 * Same shape as the other sources (search → [{title, key}], intro, article, coords, url), and the same search rules as
 * the Python reader: title suggestions whose every word is in the query (redirects resolved to the real article), and —
 * only when none fits — a full-text vote over the phrase, its word pairs and its words. Only GET/HEAD requests, only to
 * a private or tailnet host.
 *
 * Config: NOMAD_KIWIX_URL (http://fraymus-home:8090) and NOMAD_KIWIX_BOOK (the catalog name, default wikipedia_en_all;
 * the dated edition, e.g. wikipedia_en_all_maxi_2026-02, is read from the catalog, so a new edition is used by itself).
 * Gotcha: tailscale serve routes by host NAME — http://100.99.98.101:8090 gets Go's "404 page not found".
 */
import { lookup } from 'node:dns/promises';
import { classifyHost } from '../fraymus-os/registry.js';

const clip = (s, n) => String(s ?? '').slice(0, n);
const TIMEOUT_MS = 15_000;
const BOOK_TTL_MS = 10 * 60_000;
const PARALLEL = 8;

export function kiwixHttpConfig(env = process.env) {
  const raw = (env.NOMAD_KIWIX_URL || '').trim().replace(/\/+$/, '');
  const book = (env.NOMAD_KIWIX_BOOK || 'wikipedia_en_all').trim();
  if (!raw) return { ready: false, problems: ['NOMAD_KIWIX_URL is not set'] };
  let url;
  try { url = new URL(raw); } catch { return { ready: false, problems: [`NOMAD_KIWIX_URL is not a URL: ${clip(raw, 80)}`] }; }
  if (!/^https?:$/.test(url.protocol)) return { ready: false, problems: ['NOMAD_KIWIX_URL must be http or https'] };
  if (url.username || url.password || url.search || url.hash) return { ready: false, problems: ['NOMAD_KIWIX_URL must be a plain origin'] };
  if (!/^[\w.-]{1,120}$/.test(book)) return { ready: false, problems: ['NOMAD_KIWIX_BOOK is not a book name'] };
  if (classifyHost(url.hostname) === 'public' && /^[\d.:[\]]+$/.test(url.hostname)) return { ready: false, problems: [`${url.hostname} is a public address; the library must be on this network`] };
  return { ready: true, problems: [], base: `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`, host: url.hostname, book };
}

// --- text out of an article (the same rules as scripts/offline-wiki.py's Intro parser) ---------------------------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', minus: '−' };
export const decodeEntities = s => String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
  return ENTITIES[e.toLowerCase()] ?? m;
});

const SKIP = new Set(['table', 'style', 'script', 'sup', 'figure', 'math']);
/**
 * Paragraph text before the first <h2> (whole: of the whole article, list items too), skipping tables, references,
 * figures and maths — the paragraphs a reader would call the article's opening.
 */
export function articleText(html, { whole = false } = {}) {
  const src = String(html).replace(/<!--[\s\S]*?-->/g, '');
  const paras = [];
  let cur = [], inP = false, skip = 0, done = false, closer = null;
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?(\/?)>|([^<]+)|</g;
  let m;
  while (!done && (m = re.exec(src))) {
    const [, end, rawTag, selfClose, text] = m;
    if (text !== undefined || !rawTag) { if (inP && !skip) cur.push(text ?? '<'); continue; }
    const tag = rawTag.toLowerCase();
    if (!end) {
      if (tag === 'h2' && !whole) { if (paras.length) done = true; }
      else if (tag === 'li' && whole && !skip) { inP = true; cur = []; closer = 'li'; }
      else if (SKIP.has(tag)) { if (!selfClose) skip++; }
      else if (tag === 'p' && !skip) { inP = true; cur = []; closer = 'p'; }
    } else if (SKIP.has(tag) && skip) skip--;
    else if ((tag === 'p' || (tag === 'li' && whole)) && inP) {
      inP = false;
      const t = decodeEntities(cur.join('')).replace(/\s+/g, ' ').trim();
      if (t.length > (closer === 'p' ? 40 : 3)) paras.push(t);
    }
  }
  return paras.join(' ').slice(0, 40000);
}

export const geoOf = html => {
  const m = String(html).match(/<span class="geo"[^>]*>\s*(-?\d+(?:\.\d+)?)\s*;\s*(-?\d+(?:\.\d+)?)\s*<\/span>/);
  return m ? { lat: Number(m[1]), lon: Number(m[2]) } : null;
};
const titleOf = html => { const m = String(html).match(/<title>([^<]*)<\/title>/i); return m ? decodeEntities(m[1]).trim() : null; };

// --- the source ----------------------------------------------------------------------------------------------------

const words = s => (String(s).match(/[A-Za-z0-9']+/g) || []).filter(w => w.length > 1);
const encodePath = p => String(p).split('/').map(encodeURIComponent).join('/');

/** Run fn over items with at most `n` at once, results in order. */
export async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

const stripTags = s => decodeEntities(String(s).replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
const SAFE_SEGMENT = /^[^/\\]+$/;

/**
 * The whole library: its catalog (every book, newest edition first), title suggestions in one book, full-text search
 * over one or several books (kiwix-serve refuses a search whose books differ in language, so callers pass books of one
 * language), and pages. Only GET/HEAD, only to the configured host. The grounding source and the nomad.library_* fleet
 * tools are both built on it.
 */
export function kiwixLibrary(cfg = kiwixHttpConfig(), { fetchImpl = fetch, resolve = lookup } = {}) {
  let hostChecked = null, cat = null, catAt = 0;

  // a host NAME is resolved once: every address it gives must be private, loopback or tailnet
  async function checkHost() {
    if (classifyHost(cfg.host) !== 'public') return;
    const addrs = await resolve(cfg.host, { all: true });
    const pub = addrs.filter(a => classifyHost(a.address) === 'public');
    if (!addrs.length || pub.length) throw new Error(`${cfg.host} resolves to a public address (${pub.map(a => a.address).join(', ')}); the library must be on this network`);
  }

  async function guard() {
    hostChecked ??= checkHost().catch(e => { hostChecked = null; throw e; });
    await hostChecked;
  }

  async function get(path, { accept } = {}) {
    await guard();
    const res = await fetchImpl(`${cfg.base}${path}`, { headers: accept ? { Accept: accept } : {}, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' });
    const body = await res.text();
    if (res.status === 404 && body.trim() === '404 page not found') throw new Error(`tailscale answered, not Kiwix: tailscale serve routes by host name, so use the machine's name (e.g. http://fraymus-home:8090), not ${cfg.host}`);
    if (!res.ok) { const err = new Error(`kiwix ${res.status} for ${clip(path, 120)}`); err.status = res.status; throw err; }
    return { body, url: res.url };
  }

  /** Every book: {content (dated name), name, title, language, summary, category, articles, fullText, updated}. */
  async function catalog() {
    if (cat && Date.now() - catAt < BOOK_TTL_MS) return cat;
    const { body } = await get('/catalog/v2/entries?count=500');
    const tag = (e, t) => (e.match(new RegExp(`<${t}>([^<]*)</${t}>`)) || [])[1] || '';
    cat = body.split('<entry>').slice(1).map(e => ({
      content: (e.match(/href="\/content\/([^"/]+)"/) || [])[1],
      name: tag(e, 'name'),
      title: decodeEntities(tag(e, 'title')),
      language: tag(e, 'language'),
      summary: decodeEntities(tag(e, 'summary')),
      category: tag(e, 'category'),
      articles: Number(tag(e, 'articleCount')) || null,
      fullText: /_ftindex:yes/.test(tag(e, 'tags')),
      updated: tag(e, 'updated'),
    })).filter(e => e.content && SAFE_SEGMENT.test(e.content))
      .sort((a, b) => b.updated.localeCompare(a.updated));
    catAt = Date.now();
    return cat;
  }

  /** The newest edition of a book named by its dated name, its catalog name, or its title (case ignored); else null. */
  async function findBook(ref) {
    const r = String(ref || '').trim(), low = r.toLowerCase();
    if (!r) return null;
    const all = await catalog();
    return all.find(e => e.content === r) || all.find(e => e.name === r) || all.find(e => e.title.toLowerCase() === low)
      || all.find(e => e.name.toLowerCase() === low) || null;
  }

  async function edition(name) {
    const b = await findBook(name);
    if (!b) throw new Error(`the library has no book named ${name}`);
    return b;
  }

  async function suggest(content, q, n = 10) {
    const { body } = await get(`/suggest?content=${encodeURIComponent(content)}&term=${encodeURIComponent(q)}&count=${n}`);
    let list; try { list = JSON.parse(body); } catch { return []; }
    return (Array.isArray(list) ? list : []).filter(s => s.kind === 'path' && s.path).map(s => ({ book: content, title: decodeEntities(s.value || '').trim(), key: s.path }));
  }

  /** Full-text search over one or several books of ONE language: [{book, title, key, snippet}], kiwix-serve's ranking. */
  async function fullText(contents, q, n) {
    const books = [].concat(contents).filter(Boolean);
    if (!books.length) return [];
    const { body } = await get(`/search?${books.map(c => `books.name=${encodeURIComponent(c)}`).join('&')}&pattern=${encodeURIComponent(q)}&pageLength=${n}&format=xml`);
    return [...body.matchAll(/<item>\s*<title>([^<]*)<\/title>\s*<link>([^<]*)<\/link>\s*(?:<description>([\s\S]*?)<\/description>)?/g)]
      .map(m => ({ title: decodeEntities(m[1]).trim(), link: decodeEntities(m[2]), snippet: clip(stripTags(m[3] || ''), 280) }))
      .map(h => { const p = h.link.match(/^\/content\/([^/]+)\/(.+)$/); return p && books.includes(p[1]) ? { book: p[1], title: h.title, key: decodeURIComponent(p[2]), snippet: h.snippet } : null; })
      .filter(Boolean);
  }

  /** A title suggestion may be a redirect ("Immune System", "Great Emu War"): HEAD it, and name the real article. */
  async function canonical(content, hit) {
    await guard();
    const prefix = `/content/${content}/`;
    const res = await fetchImpl(`${cfg.base}${prefix}${encodePath(hit.key)}`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!loc) return hit;
    const path = new URL(loc, cfg.base).pathname;
    if (!path.startsWith(prefix)) return hit;
    const key = decodeURIComponent(path.slice(prefix.length));
    return { ...hit, title: key.replace(/_/g, ' '), key };
  }

  /** A page of a book. The key may not climb out of its book ("..", "." or empty segments are refused). */
  async function page(content, key) {
    if (!SAFE_SEGMENT.test(content)) throw new Error('not a book name');
    // a trailing "/" is a real page in the web-archive books (NHS: …/paracetamol-for-adults/); "." , ".." and an empty
    // segment anywhere else are not
    const segs = String(key).split('/');
    if (segs.some((s, i) => s === '.' || s === '..' || (!s && i !== segs.length - 1)) || !segs[0]) throw new Error(`not a page path: ${clip(key, 80)}`);
    return get(`/content/${content}/${encodePath(key)}`);
  }

  return { cfg, catalog, findBook, edition, suggest, fullText, canonical, page, url: (content, key) => `${cfg.base}/content/${content}/${encodePath(key)}` };
}

export function kiwixHttpSource(cfg = kiwixHttpConfig(), opts = {}) {
  const lib = kiwixLibrary(cfg, opts);
  let edition = null;
  /** The dated edition of the configured book (wikipedia_en_all → wikipedia_en_all_maxi_2026-02), newest first. */
  const book = async () => (edition = await lib.edition(cfg.book));
  const suggest = (b, q) => lib.suggest(b.content, q);
  const fullText = (b, q, n) => lib.fullText([b.content], q, n);
  const canonical = (b, h) => lib.canonical(b.content, h);
  const page = async key => lib.page((await book()).content, key);

  return {
    name: `Wikipedia (NOMAD library on ${cfg.host ?? 'an unset host'})`,
    ready: !!cfg.ready,
    // NOMAD's edition is a snapshot (2026-02 when this was written): "no article fits" there does not mean the live
    // encyclopedia or a newer copy has none, so the next source is asked
    final: false,
    async search(subject, limit = 6) {
      const b = await book();
      const ws = words(subject), asked = new Set(ws.map(w => w.toLowerCase()));
      const pairs = ws.slice(0, -1).map((w, i) => `${w} ${ws[i + 1]}`);
      const titleFits = t => words(t).every(w => asked.has(w.toLowerCase()));
      const tries = [subject, ...pairs, ...(ws.length > 1 ? ws : [])].slice(0, 16);
      // 1. title suggestions whose every word was asked, redirects resolved to the real article. Grounding takes the
      //    first hit whose title is the subject, so when one is found the full-text vote cannot change the answer —
      //    and it is the slow part (a single common word like "history" costs ~1 s across 19 million articles)
      const sugg = (await pool([subject, ...pairs], PARALLEL, q => suggest(b, q))).flat().filter(h => titleFits(h.title));
      const uniq = [...new Map(sugg.map(h => [h.key, h])).values()].slice(0, limit);
      // kept when the suggestion's own title fitted (it did, above), like the Python reader: "Hong Kong/History" leads
      // to "History of Hong Kong", whose "of" was never asked, and that is still the right article
      const keys = await pool(uniq, PARALLEL, h => canonical(b, h).catch(() => h));
      if (keys.length) return [...new Map(keys.map(h => [h.key, { title: h.title, key: h.key }])).values()].slice(0, limit);
      // 2. no title fits: the full-text vote over the phrase, its word pairs and its words (found by more → higher)
      const ft = await pool(tries, PARALLEL, q => fullText(b, q, limit * 2));
      const score = new Map(), first = new Map(), titles = new Map();
      for (const h of ft.flat()) { score.set(h.key, (score.get(h.key) || 0) + 1); if (!first.has(h.key)) first.set(h.key, first.size); titles.set(h.key, h.title); }
      const voted = [...score.keys()].sort((a, b2) => score.get(b2) - score.get(a) || first.get(a) - first.get(b2)).map(k => ({ title: titles.get(k), key: k }));
      const seen = new Set(), hits = [];
      for (const h of voted) { if (seen.has(h.key)) continue; seen.add(h.key); hits.push(h); if (hits.length >= limit) break; }
      return hits;
    },
    async intro(key) { return articleText((await page(key)).body); },
    async article(key) { return articleText((await page(key)).body, { whole: true }); },
    /** Real coordinates of named places, redirects followed: { name: {lat, lon, title} } for those whose article has them. */
    async coords(names) {
      const asked = [...new Set(names.map(n => String(n).trim()).filter(Boolean))].slice(0, 40);
      const found = {};
      const b = await book();
      await pool(asked, PARALLEL, async name => {
        // the title as given, then with a capital first letter; paths are case-sensitive, so when both miss, a title
        // suggestion that equals the name ignoring case ("edinburgh castle" → Edinburgh_Castle)
        const paths = [...new Set([name, name[0].toUpperCase() + name.slice(1)].map(c => c.replace(/ /g, '_')))];
        for (let i = 0; i < paths.length; i++) {
          let p;
          try { p = await page(paths[i]); } catch (e) {
            if (e.status !== 404) throw e;
            if (i === paths.length - 1 && paths.length < 4) {
              const exact = (await suggest(b, name)).find(s => s.title.toLowerCase() === name.toLowerCase());
              if (exact && !paths.includes(exact.key)) paths.push(exact.key);
            }
            continue;
          }
          const g = geoOf(p.body);
          if (g) found[name] = { ...g, title: titleOf(p.body) || name };
          return;
        }
      });
      return found;
    },
    url: key => lib.url(edition?.content ?? cfg.book, key),
    async info() { const b = await book(); return { ready: true, url: cfg.base, book: b.content, title: b.title, articles: b.articles, updated: b.updated }; },
  };
}

export async function kiwixHttpInfo(cfg = kiwixHttpConfig()) {
  if (!cfg.ready) return { ready: false, problems: cfg.problems };
  try { return await kiwixHttpSource(cfg).info(); } catch (e) { return { ready: false, url: cfg.base, problems: [e.message] }; }
}
