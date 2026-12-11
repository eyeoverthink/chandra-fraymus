// Phone save processor. Page text, titles and file contents are untrusted: they stay on the save row
// (fetched_text) and agents reach them only through an untrusted tool. Memory gets one trusted note, built
// from what Vaughn typed and the url host / file name, never from fetched content.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { nextUnprocessed, updatePhoneSave } from './inbox.js';
import { fetchPublicText } from '../extension-tools.js';
import { storeMemory } from '../fleet/agent-memory.js';

const MAX_REDIRECTS = 3;
const REFUSAL = /private\/reserved|default ports|only ordinary public/i;
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

function memoryNote(row) {
  const what = row.kind === 'link' ? 'a link' : row.kind === 'file' ? 'a file' : 'a note';
  const date = new Date(row.received_at || Date.now()).toISOString().slice(0, 10);
  let label = '';
  if (row.kind === 'link') { try { label = new URL(row.url).host; } catch { label = 'unknown host'; } }
  else if (row.kind === 'file') label = basename(String(row.file_path || 'file')).replace(/^[0-9a-f-]{36}-/i, '');
  const where = label ? `: ${label}` : '';
  return `Vaughn saved ${what} from his phone on ${date}${where}. His note: "${clip(row.note, 300)}". Saved item id ${row.id}; search it with phone.saves_search.`;
}

async function processOne(row, { fetchText, remember }) {
  let patch = { status: 'processed' };
  if (row.kind === 'link') {
    let page = await fetchText(row.url);
    // requestPublicPage never follows redirects; re-fetch each hop through fetchText so the public-address check reruns
    for (let hops = 0; page && page.status >= 300 && page.status < 400; hops++) {
      if (!page.redirect || page.redirectBlocked) throw new Error('not a public address: redirect target is blocked or missing');
      if (hops >= MAX_REDIRECTS) throw new Error('too many redirects');
      page = await fetchText(page.redirect);
    }
    if (!page || typeof page.text !== 'string') throw new Error('no page text returned');
    patch = { status: 'processed', fetchedText: page.text, title: page.title ? String(page.title).slice(0, 300) : undefined };
  } else if (row.kind === 'file') {
    if (/^text\/(plain|markdown)$/.test(row.file_mime || '')) patch.fetchedText = readFileSync(row.file_path, 'utf8');
    else patch.notes = 'stored; not analysed';
  }
  remember('concierge', 'phone_save', `phone_save:${row.id}`, memoryNote(row), { source: 'phone' });
  updatePhoneSave(row.id, patch);
}

export async function processPhoneSaves({ limit = 5, fetchText = fetchPublicText, remember = storeMemory } = {}) {
  let processed = 0, failed = 0;
  for (const row of nextUnprocessed(limit)) {
    try { await processOne(row, { fetchText, remember }); processed++; }
    catch (e) {
      const msg = String(e?.message || e);
      const notes = /^not a public address/.test(msg) ? msg : REFUSAL.test(msg) ? `not a public address: ${msg}` : `fetch failed: ${msg}`;
      updatePhoneSave(row.id, { status: 'failed', notes });
      failed++;
    }
  }
  return { processed, failed };
}

let timer = null, busy = false;
export function startPhoneProcessor({ intervalMs = 60_000 } = {}) {
  if (process.env.PHONE_BRIDGE !== '1' || process.env.NODE_TEST_CONTEXT || timer) return false;
  timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await processPhoneSaves(); } catch (e) { console.warn('[phone] processor:', e?.message || e); } finally { busy = false; }
  }, intervalMs);
  timer.unref?.();
  return true;
}
export function stopPhoneProcessor() { if (timer) clearInterval(timer); timer = null; }
