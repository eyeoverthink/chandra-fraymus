/**
 * Citation shots: the source page a narration line comes from, opened in the headless browser with the quoted sentence
 * highlighted, filmed with a slow push-in — grounding a viewer can see (outline §13, from the "AI agent makes shorts"
 * video). A shot is made only when the sentence is really on the page: the best-matching sentence must share enough
 * content words with the quote (`MATCH_MIN`), so a line the source does not support gets no citation shot.
 *
 * Pages: Wikipedia (https, *.wikipedia.org) or the offline library (NOMAD_KIWIX_URL's host). Nothing else is opened.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from '../config.js';
import { withBrowserPage } from './page-builder.js';
import { kiwixHttpConfig } from './kiwix-http.js';
import { animateStill } from './looks/convert.js';
import { noteMedia } from './media-meta.js';

export const MATCH_MIN = 0.5;
const STOP = new Set('a an the of and or to in on at by for with from as is are was were be been it its this that these those which who whom whose than then there their they he she his her them we our you your i not no so but if into over under about after before also can could would should may might will just only very more most such its'.split(' '));
export const contentWords = s => String(s || '').toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w));

/** Split paragraph text into sentences (keeps abbreviations like "U.S." mostly intact). */
export function sentences(text) {
  return String(text || '').replace(/\[\d+\]/g, '').split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/).map(s => s.trim()).filter(s => s.length > 20);
}

/** The sentence among the page's paragraphs that best supports the quote: share of the quote's content words it holds. */
export function bestSentence(paragraphs, quote) {
  const q = [...new Set(contentWords(quote))];
  if (!q.length) return null;
  let best = null;
  paragraphs.forEach((p, pi) => sentences(p).forEach(s => {
    const have = new Set(contentWords(s));
    const score = q.filter(w => have.has(w) || have.has(w.replace(/s$/, '')) || have.has(`${w}s`)).length / q.length;
    if (!best || score > best.score) best = { paragraph: pi, sentence: s, score: +score.toFixed(3) };
  }));
  return best;
}

/** Is this a page a citation shot may open? Wikipedia over https, or the configured offline library. */
export function citationAllowed(url, env = process.env) {
  let u; try { u = new URL(url); } catch (_) { return { ok: false, why: 'not a URL' }; }
  if (u.username || u.password) return { ok: false, why: 'URLs with credentials are not opened' };
  if (u.protocol === 'https:' && /(^|\.)wikipedia\.org$/i.test(u.hostname)) return { ok: true, source: 'wikipedia' };
  const k = kiwixHttpConfig(env);
  if (k.ready && /^https?:$/.test(u.protocol) && u.hostname === k.host) return { ok: true, source: 'offline library' };
  return { ok: false, why: 'only Wikipedia pages and the offline library are opened for citation shots' };
}

const HIGHLIGHT = `(text) => {
  const ps = [...document.querySelectorAll('p')];
  const norm = s => s.replace(/\\s+/g, ' ');
  for (const p of ps) {
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    const nodes = []; let all = '';
    while (walker.nextNode()) { nodes.push([walker.currentNode, all.length]); all += walker.currentNode.textContent; }
    const flat = norm(all).replace(/\\[\\d+\\]/g, ''), key = norm(text).slice(0, 60);
    if (!flat.includes(key)) continue;
    // map the sentence start in the raw text by its first words, then wrap the matching text nodes
    const head = text.split(' ').slice(0, 5).join(' ');
    const start = norm(all).indexOf(head);
    if (start < 0) continue;
    // the end by the sentence's last words: the page text still holds reference marks ([2]) the sentence had removed
    const tail = text.split(' ').slice(-4).join(' ');
    const at = norm(all).indexOf(tail, start);
    const end = Math.min(all.length, at >= 0 ? at + tail.length : start + text.length);
    for (const [node, off] of nodes) {
      const a = Math.max(start, off), b = Math.min(end, off + node.textContent.length);
      if (a >= b) continue;
      const range = document.createRange(); range.setStart(node, a - off); range.setEnd(node, b - off);
      const mark = document.createElement('mark'); mark.style.cssText = 'background:#ffe066;color:#111;padding:3px 0';
      range.surroundContents(mark);
    }
    // the sentence's first line in the middle, so a long sentence is read from its start
    const first = p.querySelector('mark');
    // centred works whichever element scrolls (with overflow-x hidden the body does, and window.scrollY stays 0)
    (first || p).scrollIntoView({ block: 'center', inline: 'nearest' });
    return true;
  }
  return false;
}`;

/**
 * Open the page, find the sentence that supports the quote, highlight it and take a screenshot; optionally film it.
 * Returns {png, sentence, score, source, url, clip?}. Throws when the page does not support the quote.
 */
export async function citationShot({ url, quote, seconds = 5, format = '16:9', film = true }) {
  const allowed = citationAllowed(url);
  if (!allowed.ok) throw Object.assign(new Error(allowed.why), { status: 400 });
  if (contentWords(quote).length < 3) throw Object.assign(new Error('give the sentence the narration says (at least a few content words)'), { status: 400 });
  const [w, h] = format === '9:16' ? [720, 1280] : format === '1:1' ? [1000, 1000] : [1280, 720];
  const out = await withBrowserPage(async page => {
    await page.setViewport({ width: w, height: h, deviceScaleFactor: 1.5 });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const paragraphs = await page.$$eval('p', ps => ps.map(p => p.innerText));
    const best = bestSentence(paragraphs, quote);
    if (!best || best.score < MATCH_MIN) return { best, shot: null };
    // fixed headers and cookie bars would sit on top of the sentence
    await page.addStyleTag({ content: 'header,.vector-header-container,.mw-header,#cookie,.cookie,[role=banner]{display:none!important} html{font-size:115%!important;overflow-x:hidden!important} body{max-width:100vw!important;overflow-x:hidden!important;box-sizing:border-box}' });
    const marked = await page.evaluate(`(${HIGHLIGHT})(${JSON.stringify(best.sentence)})`);
    return { best, shot: marked ? await page.screenshot({ type: 'png' }) : null, marked };
  });
  if (!out.best || out.best.score < MATCH_MIN) throw Object.assign(new Error(`the page does not support that line: the closest sentence shares ${Math.round((out.best?.score || 0) * 100)} % of its words${out.best ? ` ("${out.best.sentence.slice(0, 120)}")` : ''}`), { status: 422, code: 'not_supported' });
  if (!out.shot) throw new Error('the sentence was found but could not be highlighted on the page');
  const dir = join(DATA_DIR, 'media'); mkdirSync(dir, { recursive: true });
  const name = `${Date.now()}-${randomUUID().slice(0, 8)}.png`;
  writeFileSync(join(dir, name), out.shot);
  noteMedia(name, 'citation', [out.best.sentence, { url, source: allowed.source, score: out.best.score }], { source: 'looks' });
  const result = { png: name, sentence: out.best.sentence, score: out.best.score, source: allowed.source, url };
  if (film) result.clip = (await animateStill(out.shot, { move: 'push-in', seconds, format, source: 'looks', note: `citation: ${out.best.sentence.slice(0, 120)}` })).file;
  return result;
}

export function createCitationTools() {
  return [{ name: 'looks.citation', group: 'looks', risk: 'safe', ownsReply: true, network: 'external',   // r5 R5-6: opens a public page in a browser
    description: 'Make a citation shot: open a Wikipedia page or a page of the offline library, highlight the sentence that supports a line of narration, and film it with a slow push-in. Refused when the page does not support the line (the closest sentence must share at least half its words). Returns the picture and the clip.',
    parameters: { type: 'object', properties: { url: { type: 'string', maxLength: 500, description: 'The source page: https://*.wikipedia.org/... or an offline library page' }, quote: { type: 'string', minLength: 10, maxLength: 400, description: 'The line of narration the page should support' }, seconds: { type: 'integer', minimum: 2, maximum: 12 }, format: { type: 'string', enum: ['16:9', '9:16', '1:1'] } }, required: ['url', 'quote'], additionalProperties: false },
    execute: async ({ args }) => {
      const r = await citationShot(args);
      return { ...r, replyToUser: `Citation shot made from ${r.source}: the highlighted sentence is "${r.sentence.slice(0, 200)}" (${Math.round(r.score * 100)} % of the line's words). Picture ${r.png}${r.clip ? `, clip ${r.clip}` : ''}.` };
    } }];
}

export function installCitationRoutes(app) {
  app.post('/api/looks/citation', (req, res, next) => citationShot(req.body || {}).then(r => res.json(r)).catch(e => (e.status ? res.status(e.status).json({ error: e.message, code: e.code }) : next(e))));
}
