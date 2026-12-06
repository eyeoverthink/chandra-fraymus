/**
 * Draft writing for the outbox. There are NO publishers here on purpose (2026-12-06): the old ones returned
 * "queued" without calling any API, so a row could say a post was on its way when nothing had been sent. A draft is
 * written by the local model (pool), cut to the platform's real limits by code, and a person posts it.
 */
import { PLATFORMS, parseJSON } from './shared.js';
import { sanitizeOllamaContent } from '../fraymus/intelligence/ollama-sanitize.js';
import { poolChat } from '../intelligence/model-pool.js';

const clip = (s, n) => { const t = String(s || '').trim(); return n > 0 && t.length > n ? `${t.slice(0, Math.max(0, n - 1)).trimEnd()}…` : t; };
const tag = h => `#${String(h).replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '')}`;

/** The prompt for one platform. Pure. */
export function draftMessages({ topic, content, file }, platformId) {
  const p = PLATFORMS[platformId];
  if (!p) throw Object.assign(new Error(`unknown platform: ${platformId}`), { status: 400 });
  const system = `You write ONE draft post for ${p.name}. A person will read it, edit it and post it themselves.
Voice: ${p.voice}.
Limits: ${p.title ? `title at most ${p.title} characters; ` : 'no title (leave "title" empty); '}text at most ${p.text} characters including hashtags; ${p.hashtags ? `at most ${p.hashtags} hashtags` : 'no hashtags'}.
Use only what the person gave you. Do not invent numbers, quotes, links, prices, dates or claims. Do not say the post was published.
Answer JSON only: {"title": "...", "text": "...", "hashtags": ["word", ...]}`;
  const user = [topic ? `Topic: ${topic}` : '', content ? `What the person wrote:\n${content}` : '', file ? `Attached file (the person attaches it when posting): ${file.title || file.id}` : ''].filter(Boolean).join('\n\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user || 'Write a short post.' }];
}

/** Tag every http(s) link in a draft with utm_source=chandra, utm_medium=<platform>, utm_campaign=<draft id>, so a
 *  store order that came through it can be traced back by the Learning Loop. A link that already carries utm_source
 *  is left alone; if tagging would push the text past the platform's limit, the text is returned untagged. Pure. */
export function tagLinks(text, draftId, platformId) {
  const p = PLATFORMS[platformId];
  const out = String(text || '').replace(/https?:\/\/[^\s<>"')\]]+/g, link => {
    try {
      const u = new URL(link);
      if (u.searchParams.has('utm_source')) return link;
      u.searchParams.set('utm_source', 'chandra'); u.searchParams.set('utm_medium', platformId); u.searchParams.set('utm_campaign', draftId);
      return u.toString();
    } catch { return link; }
  });
  return p?.text > 0 && out.length > p.text ? String(text || '') : out;
}

/** Turn a model reply (or anything) into a draft that fits the platform. Pure. `trimmed` says when code had to cut. */
export function fitDraft(raw, platformId) {
  const p = PLATFORMS[platformId];
  const title = p.title ? String(raw?.title || '').trim() : '';
  const tags = p.hashtags ? (Array.isArray(raw?.hashtags) ? raw.hashtags : []).map(tag).filter(t => t.length > 1).slice(0, p.hashtags) : [];
  let text = String(raw?.text || raw?.description || raw?.caption || '').trim();
  if (!p.hashtags) text = text.replace(/(^|\s)#[\p{L}\p{N}_]+/gu, '$1').replace(/[ \t]{2,}/g, ' ').trim();
  const tagLine = tags.filter(t => !text.includes(t)).join(' ');
  let full = tagLine ? `${text}\n\n${tagLine}` : text;
  let trimmed = false;
  if (full.length > p.text) {
    trimmed = true;
    const room = p.text - (tagLine ? tagLine.length + 2 : 0);
    full = room > 40 ? `${clip(text, room)}${tagLine ? `\n\n${tagLine}` : ''}` : clip(full, p.text);
  }
  const t = clip(title, p.title);
  if (t.length < title.length) trimmed = true;
  return { title: t, text: full, hashtags: tags, chars: full.length, limit: p.text, trimmed };
}

/** The default writer: the model pool, JSON mode. Throws on failure (the outbox records why). */
export async function modelWriter(input, platformId) {
  const reply = sanitizeOllamaContent(await poolChat(draftMessages(input, platformId), { label: 'distribution:draft', priority: 'interactive', format: 'json', temperature: 0.6, maxTokens: 1200, timeoutMs: 120_000 }));
  const parsed = parseJSON(reply);
  if (!parsed || typeof parsed !== 'object') throw new Error('the model did not answer in the draft shape');
  return parsed;
}

/** Kept name for the optimize route and tool: one platform's draft, not saved. */
export async function optimizeForPlatform(content, platformId, { write = modelWriter } = {}) {
  const input = typeof content === 'string' ? { content } : { topic: content?.topic, content: content?.content || content?.description, file: content?.file };
  return fitDraft(await write(input, platformId), platformId);
}
