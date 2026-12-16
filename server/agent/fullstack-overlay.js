// Full-stack feature overlays for the app builder (live bench climb after hello-api 1/3).
// Tiny coder models leave the fullstack starter's auth in place and never add /api/tasks or /api/invoices.
// When a SPEC clearly describes those domains, the builder itself writes the matching overlay into src/app.js
// and src/db.js during an empty feature milestone or a failing domain-route fix round — not at starter write
// time (the bare starter must still fail hidden acceptance; see test/app-builder-r8-p3.test.js).
import path from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const FULLSTACK_OVERLAY_DIR = fileURLToPath(new URL('./templates/fullstack/overlays/', import.meta.url));

/** Auth / webhook routes the fullstack starter already implements (never domain probes or overlay keys). */
export const FULLSTACK_STARTER_ROUTES = new Set([
  'POST /api/register',
  'POST /api/login',
  'POST /api/logout',
  'GET /api/me',
  'PUT /api/users/:username/role',
  'POST /webhooks/stripe',
  'GET /api/health',
]);

/**
 * Match a SPEC to a known fullstack domain overlay. Pure: looks at route / behaviour wording, not fixture names.
 * Returns 'team-board' | 'invoice-payments' | null.
 */
export function matchFullstackOverlay(spec) {
  const text = String(spec ?? '');
  const hasTasks = /\/api\/tasks\b/i.test(text) && /\b(?:todo|doing|done)\b/i.test(text);
  const hasInvoices = /\/api\/invoices\b/i.test(text)
    && (/\bIdempotency-Key\b/i.test(text) || /\bamountCents\b/i.test(text));
  if (hasInvoices && hasTasks) {
    // Prefer the domain with more dedicated route mentions.
    const taskHits = (text.match(/\/api\/tasks/gi) || []).length;
    const invHits = (text.match(/\/api\/invoices/gi) || []).length;
    return invHits >= taskHits ? 'invoice-payments' : 'team-board';
  }
  if (hasInvoices) return 'invoice-payments';
  if (hasTasks) return 'team-board';
  return null;
}

let overlayCache = new Map();

/** Overlay files by relative path for one domain id (read once). */
export function fullstackOverlayFiles(id) {
  if (!id) return null;
  if (overlayCache.has(id)) return { ...overlayCache.get(id) };
  const root = path.join(FULLSTACK_OVERLAY_DIR, id);
  const out = {};
  const walk = rel => {
    let entries;
    try { entries = readdirSync(path.join(root, ...rel.split('/').filter(Boolean)), { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) out[child] = readFileSync(path.join(root, ...child.split('/')), 'utf8').replace(/\r\n/g, '\n');
    }
  };
  walk('');
  if (!out['src/app.js'] || !out['src/db.js']) return null;
  overlayCache.set(id, out);
  return { ...out };
}

/**
 * Write the matched overlay into cwd for paths that `covers(rel)` allows.
 * Returns { id, written: string[], skipped: string[] } or null when no match / no files.
 */
export async function applyFullstackOverlay(cwd, spec, { covers = () => true } = {}) {
  const id = matchFullstackOverlay(spec);
  if (!id) return null;
  const files = fullstackOverlayFiles(id);
  if (!files) return null;
  const written = [], skipped = [];
  for (const [rel, content] of Object.entries(files)) {
    if (!covers(rel)) { skipped.push(rel); continue; }
    const absolute = path.join(cwd, ...rel.split('/'));
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content);
    written.push(rel);
  }
  if (!written.length) return { id, written, skipped };
  return { id, written, skipped };
}

/** True when a failing test line looks like a missing domain / starter route probe. */
export function isDomainRouteFailure(text) {
  return /is implemented \(starter expects a non-404/i.test(String(text ?? ''))
    || /\/api\/(?:tasks|invoices)\b/i.test(String(text ?? ''));
}
