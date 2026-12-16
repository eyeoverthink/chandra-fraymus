// App-builder helpers for small models (gauntlet r5 app bench, 2026-12-07: qwen3:14b passed 0 of 3 hidden acceptance tests).
// The failures were mechanical, not about the spec: require() in a "type":"module" project, a planned file never created,
// an import of a name the other file never exported, and a retry that ran out of context. This module holds the parts
// the builder does itself instead of asking the model:
//   - starterProject: a builder-written project (package.json with "type":"module", the app module, a run script, a
//     node:test example) written BEFORE the first milestone, so the model edits working files instead of creating them;
//   - esmFixup / fixProjectEsm: rewrite simple CommonJS (const x = require('y'), module.exports = ..., exports.x = ...)
//     to import/export in an ES-module project, and add a missing .js to relative imports; every rewrite is reported;
//   - importProblems: `import { a } from './x.js'` where x.js does not export a (Node fails the whole file at load);
//   - retryGoal / rewritePrompt / createFilesGoal: the small, fresh, capped context a retry, a fix round, a whole-file
//     rewrite or a "create X" step gets (r7 P1: retry and fix prompts never exceed fixPromptCap characters).
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FULLSTACK_STARTER_ROUTES } from './fullstack-overlay.js';

const clip = (text, n) => { const s = String(text ?? ''); return s.length > n ? `${s.slice(0, n)}\n…[${s.length - n} more characters]` : s; };

// ── starter project ───────────────────────────────────────────────────────────────────────────────────

/** Opt-in starter templates (request.template). R8 P3: 'fullstack'. */
export const STARTER_TEMPLATES = ['fullstack'];
/**
 * 'fullstack' (opted in with request.template), 'express' (packages allowed and the spec names Express), 'node-http'
 * (an HTTP API) or 'library' (no server).
 */
export function starterKind(request) {
  if (request?.template === 'fullstack') return 'fullstack';
  const spec = String(request?.spec ?? '');
  if (request?.installDependencies && /\bexpress\b/i.test(spec)) return 'express';
  if (/\bhttp\b|\bapi\b|endpoint|route|server|\b(?:GET|POST|PUT|PATCH|DELETE)\s+\//i.test(spec)) return 'node-http';
  return 'library';
}
/** The module the spec names for its app ("Export createApp() from src/app.js"), else src/app.js. */
export function appEntry(spec) {
  const named = /\bfrom\s+(src\/[\w./-]+\.m?js)\b/i.exec(String(spec ?? ''))?.[1];
  return named && !named.includes('..') ? named : 'src/app.js';
}
const slug = text => String(text ?? 'app').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'app';

const NODE_HTTP_APP = `// Starter written by the app builder (not by the model): edit it to implement the spec.
import http from 'node:http';

/** The raw request body as text. */
export function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; if (raw.length > limit) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

/** The request body parsed as JSON ({} when empty); invalid JSON rejects with status 400. */
export async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}

/** Send a JSON reply with a status code. A second reply on the same request is ignored, so a handler that forgot \`return\` after answering doesn't crash with ERR_HTTP_HEADERS_SENT. */
export function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

// In-memory data, at module level so other exported functions (for example a test-only helper) can reach it.
export const db = {};

/** createApp() returns an http.Server that is NOT listening (tests call server.listen(0)). */
export function createApp() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);
      // One \`if\` per route, for example:
      // if (req.method === 'POST' && url.pathname === '/items') { const body = await readJson(req); ...; return sendJson(res, 201, item); }
      // if (req.method === 'GET' && parts[0] === 'items' && parts.length === 2) { const item = ...; return item ? sendJson(res, 200, item) : sendJson(res, 404, { error: 'not found' }); }
      void db; void parts;
      return sendJson(res, 404, { error: 'not found' });
    } catch (error) {
      return sendJson(res, error.status || 500, { error: error.message });
    }
  });
}
`;
const EXPRESS_APP = `// Starter written by the app builder (not by the model): edit it to implement the spec.
import http from 'node:http';
import express from 'express';

// In-memory data, at module level so other exported functions (for example a test-only helper) can reach it.
export const db = {};

/** createApp() returns an http.Server that is NOT listening (tests call server.listen(0)). */
export function createApp() {
  const app = express();
  app.use(express.json());
  // Routes, for example: app.post('/items', (req, res) => { ...; res.status(201).json(item); });
  void db;
  app.use((req, res) => res.status(404).json({ error: 'not found' }));
  app.use((error, req, res, next) => { void next; res.status(error.status || 500).json({ error: error.message }); });
  return http.createServer(app);
}
`;
const LIBRARY_APP = `// Starter written by the app builder (not by the model): edit it to implement the spec.

/** An example export; replace it with the spec's functions. */
export function hello(name = 'world') {
  return \`hello \${name}\`;
}
`;
const serverScript = entry => `// Run script written by the app builder: npm start (PORT, default 3000).
import { createApp } from './${path.posix.relative('src', entry)}';

const port = Number(process.env.PORT) || 3000;
createApp().listen(port, () => console.log(\`listening on http://localhost:\${port}\`));
`;
/**
 * HTTP routes named in the SPEC (e.g. `GET /health`, `POST /api/items`). Used so the starter's own tests fail until
 * the model implements those routes (live bench: a 404-only starter test "passed" while hidden acceptance needed /health).
 * Cap (default 3) keeps starter prompts small for tiny models.
 * `skip` is a Set of `"METHOD /path"` keys to ignore (fullstack: skip auth/webhook routes the starter already has so
 * probes and rewrite hints target /api/tasks and /api/invoices instead of POST /api/register).
 */
export function httpRoutesFromSpec(spec, { max = 3, skip = null } = {}) {
  const seen = new Set(), out = [];
  for (const m of String(spec ?? '').matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[A-Za-z0-9._~!$&'()*+,;=:@/%-]*)/gi)) {
    const method = m[1].toUpperCase(), pathName = m[2].replace(/[.,;:)\]}'"]+$/, '');
    if (!pathName || pathName === '/') continue;
    const key = `${method} ${pathName}`;
    if (seen.has(key)) continue;
    if (skip?.has?.(key)) continue;
    seen.add(key);
    out.push({ method, path: pathName });
    if (out.length >= max) break;
  }
  return out;
}
/** True for the builder's generic examples and generated route probes (never count as covering a Tests: bullet). */
export function isStarterExampleTest(name) {
  const n = String(name ?? '');
  return n === 'an unknown route is 404 with a JSON error' || n === 'hello greets by name'
    || / is implemented \(starter expects a non-404/.test(n);
}
const httpTest = (entry, routes = []) => {
  const routeTests = routes.map(({ method, path: routePath }) => {
    const name = `${method} ${routePath} is implemented (starter expects a non-404; edit src/app.js)`;
    const nameLit = JSON.stringify(name);
    const pathLit = JSON.stringify(routePath);
    const methodLit = JSON.stringify(method);
    const failMsg = JSON.stringify(`implement ${method} ${routePath} in createApp()`);
    if (method === 'GET' && /\/health$/i.test(routePath)) {
      return `
test(${nameLit}, async () => {
  const res = await fetch(base + ${pathLit});
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});`;
    }
    return `
test(${nameLit}, async () => {
  const res = await fetch(base + ${pathLit}, { method: ${methodLit} });
  assert.notEqual(res.status, 404, ${failMsg});
});`;
  }).join('\n');
  return `// Example test written by the app builder. Tests run with "node --test" (node:test, not jest).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../${entry}';

const server = createApp();
let base;
before(() => new Promise(resolve => server.listen(0, '127.0.0.1', () => { base = \`http://127.0.0.1:\${server.address().port}\`; resolve(); })));
after(() => new Promise(resolve => server.close(resolve)));

test('an unknown route is 404 with a JSON error', async () => {
  const res = await fetch(\`\${base}/no-such-route\`);
  assert.equal(res.status, 404);
  assert.ok((await res.json()).error);
});
${routeTests}`;
};
const libraryTest = entry => `// Example test written by the app builder. Tests run with "node --test" (node:test, not jest).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hello } from '../${entry}';

test('hello greets by name', () => {
  assert.equal(hello('you'), 'hello you');
});
`;

// ── R8 P3: the opt-in full-stack starter (server/agent/templates/fullstack) ──────────────────────────────────────────
// A React single page served by the app (public/), node:sqlite storage, session-cookie login with scrypt-hashed
// passwords and admin/member/viewer roles, a Stripe TEST-mode webhook stub that checks the signature with a test secret,
// .github/workflows/ci.yml and a Dockerfile. Built-ins only, so its tests run under the no-network sandbox.
export const FULLSTACK_TEMPLATE_DIR = fileURLToPath(new URL('./templates/fullstack/', import.meta.url));
let fullstackCache = null;
/** The full-stack template files by relative path (read once from FULLSTACK_TEMPLATE_DIR). */
export function fullstackTemplateFiles() {
  if (fullstackCache) return { ...fullstackCache };
  const out = {};
  const walk = rel => {
    for (const entry of readdirSync(path.join(FULLSTACK_TEMPLATE_DIR, ...rel.split('/').filter(Boolean)), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) out[child] = readFileSync(path.join(FULLSTACK_TEMPLATE_DIR, ...child.split('/')), 'utf8').replace(/\r\n/g, '\n');
    }
  };
  walk('');
  fullstackCache = out;
  return { ...out };
}
function fullstackPackageJson(name) {
  return `${JSON.stringify({ name: slug(name), version: '0.1.0', private: true, type: 'module', engines: { node: '>=22.13' },
    scripts: { start: 'node src/server.js', test: 'node --test' } }, null, 2)}\n`;
}

/** Append failing domain-route probes to a fullstack starter test file (same shape as node-http probes). */
function appendFullstackRouteProbes(testSource, routes) {
  if (!routes.length) return testSource;
  const blocks = routes.map(({ method, path: routePath }) => {
    const name = `${method} ${routePath} is implemented (starter expects a non-404; edit src/app.js)`;
    const nameLit = JSON.stringify(name);
    const pathLit = JSON.stringify(routePath);
    const methodLit = JSON.stringify(method);
    const failMsg = JSON.stringify(`implement ${method} ${routePath} in createApp() (fullstack router)`);
    return `
test(${nameLit}, async () => {
  const res = await call(${methodLit}, ${pathLit});
  assert.notEqual(res.status, 404, ${failMsg});
});`;
  }).join('\n');
  return `${String(testSource).replace(/\s+$/, '')}\n${blocks}\n`;
}

/** The starter files for a build, by relative path. Pure (the full-stack template is read from disk once). */
export function starterFiles(request, { name } = {}) {
  const kind = starterKind(request), entry = appEntry(request?.spec);
  if (kind === 'fullstack') {
    const files = { 'package.json': fullstackPackageJson(name ?? request?.project), ...fullstackTemplateFiles() };
    // Domain routes only (skip auth/webhook the starter already has). Cap 8 keeps probes honest for tiny models.
    const domain = httpRoutesFromSpec(request?.spec, { max: 8, skip: FULLSTACK_STARTER_ROUTES });
    files['test/app.test.js'] = appendFullstackRouteProbes(files['test/app.test.js'], domain);
    return { kind, entry: 'src/app.js', files };
  }
  const pkg = { name: slug(name ?? request?.project), version: '0.1.0', private: true, type: 'module',
    scripts: { ...(kind === 'library' ? {} : { start: 'node src/server.js' }), test: 'node --test' },
    ...(kind === 'express' ? { dependencies: { express: '^4.21.2' } } : {}) };
  const files = { 'package.json': `${JSON.stringify(pkg, null, 2)}\n` };
  if (kind === 'library') { files[entry] = LIBRARY_APP; files['test/app.test.js'] = libraryTest(entry); }
  else {
    files[entry] = kind === 'express' ? EXPRESS_APP : NODE_HTTP_APP;
    if (entry !== 'src/server.js') files['src/server.js'] = serverScript(entry);
    files['test/app.test.js'] = httpTest(entry, httpRoutesFromSpec(request?.spec));
  }
  return { kind, entry, files };
}

/** Write the starter into cwd: only files that do not exist yet. Returns { kind, entry, written, kept }. */
export async function writeStarterProject(cwd, request, options = {}) {
  const { kind, entry, files } = starterFiles(request, options);
  const written = [], kept = [];
  for (const [rel, content] of Object.entries(files)) {
    const absolute = path.join(cwd, ...rel.split('/'));
    try { await fs.access(absolute); kept.push(rel); continue; } catch { /* missing: write it */ }
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content, { flag: 'wx' });
    written.push(rel);
  }
  return { kind, entry, written, kept };
}

/** The full-stack starter's support modules: the model adds to them at most, never removes what they export. */
export const FULLSTACK_GUARDED = ['src/http.js', 'src/auth.js', 'src/stripe.js'];
/**
 * R8 P3 bench: the model rewrote src/auth.js / src/http.js / src/stripe.js from scratch, dropping exports that src/app.js
 * and the tests import. After each attempt of a full-stack build, a guarded module that lost one of the starter's exports
 * is put back to the starter's content (regular files only; never through a link). Returns [{ file, lost }].
 */
export async function guardStarterExports(cwd, { kind } = {}) {
  if (kind !== 'fullstack') return [];
  const template = fullstackTemplateFiles(), out = [];
  for (const rel of FULLSTACK_GUARDED) {
    const absolute = path.join(cwd, ...rel.split('/'));
    let current = null;
    try { const st = await fs.lstat(absolute); if (!st.isFile()) continue; current = await fs.readFile(absolute, 'utf8'); } catch { current = null; }
    const want = exportsOf(template[rel]).names;
    const have = current === null ? new Set() : exportsOf(current).names;
    const lost = [...want].filter(n => !have.has(n));
    if (!lost.length) continue;
    try { await fs.lstat(path.dirname(absolute)).then(st => { if (!st.isDirectory()) throw new Error('not a folder'); }); }
    catch { continue; }
    await fs.writeFile(absolute, template[rel]);
    out.push({ file: rel, lost });
  }
  return out;
}

export const FULLSTACK_NOTE =`STARTER PROJECT (full-stack, written by the builder; these files EXIST, workspace.read them and EDIT them, do not recreate them):
- src/app.js: createApp({ dbPath = ':memory:', webhookSecret }) returns an http.Server (not listening). Add the spec's routes at "the spec's routes go here" with router.get/post/put/patch/delete(path, handler, { roles }); handler(req, res, { params, query, user, db }) uses readJson(req), sendJson(res, status, body) and throw new HttpError(status, message). { roles: ['admin','member'] } gives 401 without login and 403 for other roles. Stripe events: fill the onEvent(event) callback (synchronous).
- src/db.js: node:sqlite (DatabaseSync, synchronous: db.prepare(sql).run/get/all). Add the spec's CREATE TABLE IF NOT EXISTS statements to SCHEMA; transaction(db, fn) for all-or-nothing writes.
- src/auth.js: POST /api/register {username,password} (first user admin, later users member; password >= 8 chars), POST /api/login (sets the HttpOnly "sid" session cookie), POST /api/logout, GET /api/me, PUT /api/users/:username/role {role} (admin only); roles admin, member, viewer. Keep these routes.
- src/stripe.js: verifyStripeSignature / signStripePayload (TEST secret), POST /webhooks/stripe (400 on a bad signature, each event id handled once).
- src/http.js: HttpError, readJson, sendJson, requireString, requirePositiveInt, createRouter. public/index.html + public/app.js: the React page. test/app.test.js: node:test examples with a call() helper and login(); every createApp() has its own empty database.
Keep "type":"module", the createApp() export and the starter's routes.`;

/** The line every milestone prompt carries about the starter. */
export function starterNote(starter) {
  if (!starter?.written?.length && !starter?.kept?.length) return '';
  if (starter.kind === 'fullstack') return FULLSTACK_NOTE;
  const files = [...(starter.written ?? []), ...(starter.kept ?? [])];
  const what = starter.kind === 'library' ? `${starter.entry} (an example export)` : `${starter.entry} (createApp() with readJson/readBody/sendJson helpers and a 404 fallback)${files.includes('src/server.js') ? ', src/server.js (run script: npm start)' : ''}`;
  return `STARTER PROJECT: the builder already wrote package.json ("type":"module", test script "node --test"), ${what} and test/app.test.js (a node:test example). These files EXIST: workspace.read them and EDIT them (workspace.replace, or workspace.write with overwrite:true). Do not recreate them from scratch; keep "type":"module" and the createApp() export.`;
}

// ── ESM fix-up ────────────────────────────────────────────────────────────────────────────────────────

const stripComments = source => String(source).replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1');
const IDENT = /^[A-Za-z_$][\w$]*$/;
/** `a, b: c` (an object pattern or literal of plain names) → [{ key, local }], or null when it is anything else. */
function plainPairs(text) {
  const items = String(text).split(',').map(s => s.trim()).filter(Boolean);
  const out = [];
  for (const item of items) {
    const m = /^([A-Za-z_$][\w$]*)\s*(?::\s*([A-Za-z_$][\w$]*))?$/.exec(item);
    if (!m) return null;
    out.push({ key: m[1], local: m[2] ?? m[1] });
  }
  return out;
}
/** Names a module exports: { names:Set, default:boolean, star:boolean }. Pure, best effort. */
export function exportsOf(source) {
  const code = stripComments(source), names = new Set();
  let hasDefault = false, star = false;
  for (const m of code.matchAll(/^\s*export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of code.matchAll(/^\s*export\s+(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of code.matchAll(/^\s*export\s+(?:const|let|var)\s+\{([^}]*)\}/gm)) for (const part of m[1].split(',')) { const n = part.split(':').pop().split('=')[0].trim(); if (IDENT.test(n)) names.add(n); }
  for (const m of code.matchAll(/(?:^|[;\s])export\s*\{([^}]*)\}/gm)) for (const part of m[1].split(',')) {
    const bits = part.trim().split(/\s+as\s+/); const n = (bits[1] ?? bits[0]).trim();
    if (n === 'default') hasDefault = true; else if (IDENT.test(n)) names.add(n);
  }
  if (/^\s*export\s+default\b/m.test(code)) hasDefault = true;
  if (/^\s*export\s*\*\s*(?:as\s+\w+\s*)?from\b/m.test(code)) star = true;
  return { names, default: hasDefault, star };
}
/** Static relative imports of a module: [{ spec, default, named:[{ imported, local }], namespace }]. */
export function relativeImports(source) {
  const code = stripComments(source), out = [];
  for (const m of code.matchAll(/^\s*import\s+([^'";]*?)\s+from\s+(['"])(\.{1,2}\/[^'"]+)\2/gm)) {
    const clause = m[1].trim(), entry = { spec: m[3], default: null, named: [], namespace: false };
    const braces = /\{([^}]*)\}/.exec(clause);
    if (braces) for (const part of braces[1].split(',').map(s => s.trim()).filter(Boolean)) { const [imported, local] = part.split(/\s+as\s+/).map(s => s.trim()); entry.named.push({ imported, local: local ?? imported }); }
    const head = clause.replace(/\{[^}]*\}/, '').replace(/,\s*$/, '').trim();
    if (/^\*\s+as\s+/.test(head)) entry.namespace = true;
    else if (head && IDENT.test(head.replace(/,$/, ''))) entry.default = head.replace(/,$/, '');
    out.push(entry);
  }
  return out;
}
/**
 * Rewrite simple CommonJS in one ES-module file. Top-level lines only (an import must be top level); anything it does
 * not recognise is left alone, so the module-system check still reports it. `exportsOfLocal(spec)` returns the exports
 * of a relative module (or null), to choose between a default and a namespace import; `existsLocal(spec)` says whether a
 * relative path exists, to add a missing ".js". Returns { source, changes }.
 */
export function esmFixup(source, { exportsOfLocal = () => null, existsLocal = () => false } = {}) {
  let text = String(source);
  const changes = [];
  const withExt = spec => {
    if (!/^\.{1,2}\//.test(spec) || /\.[cm]?js$|\.json$/i.test(spec)) return spec;
    if (existsLocal(`${spec}.js`)) return `${spec}.js`;
    if (existsLocal(`${spec}/index.js`)) return `${spec}/index.js`;
    return spec;
  };
  // exports
  text = text.replace(/^module\.exports\s*=\s*\{([^{}]*)\}\s*;?[ \t]*$/m, (whole, body) => {
    const pairs = plainPairs(body);
    if (!pairs) return whole;
    changes.push('module.exports = { … } → export { … }');
    return `export { ${pairs.map(p => (p.key === p.local ? p.key : `${p.local} as ${p.key}`)).join(', ')} };`;
  });
  text = text.replace(/^module\.exports\s*=\s*(async\s+)?(function\b|class\b)/m, (whole, asyncWord = '', kind) => { changes.push(`module.exports = ${kind} → export default ${kind}`); return `export default ${asyncWord}${kind}`; });
  text = text.replace(/^module\.exports\s*=\s*([A-Za-z_$][\w$]*)\s*;?[ \t]*$/m, (whole, name) => { changes.push(`module.exports = ${name} → export default ${name}`); return `export default ${name};`; });
  text = text.replace(/^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*;?[ \t]*$/gm, (whole, key, local) => {
    if (['function', 'class', 'async', 'new'].includes(local)) return whole;
    changes.push(`exports.${key} = ${local} → export`);
    return key === local ? `export { ${key} };` : `export { ${local} as ${key} };`;
  });
  text = text.replace(/^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=\s*/gm, (whole, key) => { changes.push(`exports.${key} = … → export const ${key} = …`); return `export const ${key} = `; });
  // requires
  text = text.replace(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*(['"])([^'"]+)\2\s*\)\s*;?[ \t]*$/gm, (whole, name, q, spec) => {
    const target = withExt(spec), local = /^\.{1,2}\//.test(target) ? exportsOfLocal(target) : null;
    const namespace = local && !local.default;
    changes.push(`require('${spec}') → import ${namespace ? '* as ' : ''}${name}`);
    return `import ${namespace ? `* as ${name}` : name} from '${target}';`;
  });
  text = text.replace(/^(?:const|let|var)\s+\{([^{}]*)\}\s*=\s*require\(\s*(['"])([^'"]+)\2\s*\)\s*;?[ \t]*$/gm, (whole, body, q, spec) => {
    const pairs = plainPairs(body);
    if (!pairs) return whole;
    changes.push(`const { … } = require('${spec}') → import { … }`);
    return `import { ${pairs.map(p => (p.key === p.local ? p.key : `${p.key} as ${p.local}`)).join(', ')} } from '${withExt(spec)}';`;
  });
  text = text.replace(/^require\(\s*(['"])([^'"]+)\1\s*\)\s*;?[ \t]*$/gm, (whole, q, spec) => { changes.push(`require('${spec}') → import '${spec}'`); return `import '${withExt(spec)}';`; });
  text = text.replace(/^if\s*\(\s*require\.main\s*===\s*module\s*\)/m, () => { changes.push('require.main === module → import.meta check'); return "if (process.argv[1] && (await import('node:url')).pathToFileURL(process.argv[1]).href === import.meta.url)"; });
  // relative ES imports without an extension
  text = text.replace(/^(\s*(?:import|export)\s[^'";]*?\sfrom\s+)(['"])(\.{1,2}\/[^'"]+)\2/gm, (whole, head, q, spec) => {
    const target = withExt(spec);
    if (target === spec) return whole;
    changes.push(`'${spec}' → '${target}'`);
    return `${head}${q}${target}${q}`;
  });
  // __dirname / __filename in an ES module
  const code = stripComments(text).replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, '""');
  const uses = name => new RegExp(`(?<![\\w$.])${name}\\b`).test(code) && !new RegExp(`(?:const|let|var)\\s+${name}\\b`).test(code);
  const needDir = uses('__dirname'), needFile = uses('__filename') || needDir;
  if (needFile) {
    const lines = ["import { fileURLToPath as __toPath } from 'node:url';", ...(needDir ? ["import { dirname as __dirOf } from 'node:path';"] : []), 'const __filename = __toPath(import.meta.url);', ...(needDir ? ['const __dirname = __dirOf(__filename);'] : [])];
    text = `${lines.join('\n')}\n${text}`;
    changes.push(`${needDir ? '__dirname' : '__filename'} defined from import.meta.url`);
  }
  return { source: text, changes };
}

/** All .js/.mjs files of a project (not node_modules, .git), relative with "/". */
async function projectScripts(cwd) {
  const out = [];
  async function walk(dir, rel) {
    let entries; try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules' || out.length > 400) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), r);
      else if (e.isFile() && /\.m?js$/i.test(e.name)) out.push(r);
    }
  }
  await walk(cwd, '');
  return out;
}
const resolveRel = (from, spec) => path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));

/**
 * Fix up the given changed files of an ES-module project in place: exports first (so imports can see them), then
 * requires and extensions. `isEsm(file)` decides per file. Returns [{ file, changes }] for files that were rewritten.
 */
export async function fixProjectEsm(cwd, files, { isEsm = () => true } = {}) {
  const all = await projectScripts(cwd), exists = new Set(all.map(f => f.toLowerCase()));
  const read = async rel => fs.readFile(path.join(cwd, ...rel.split('/')), 'utf8');
  const targets = files.filter(f => /\.m?js$/i.test(f) && isEsm(f) && exists.has(f.toLowerCase()));
  const content = new Map();
  for (const f of all) { try { content.set(f, await read(f)); } catch { /* unreadable: skipped */ } }
  const report = [];
  // two passes: the first rewrites exports, so the second's imports see what each local module now exports
  for (let pass = 0; pass < 2; pass++) {
    for (const file of targets) {
      const before = content.get(file);
      if (before == null) continue;
      const { source, changes } = esmFixup(before, {
        existsLocal: spec => exists.has(resolveRel(file, spec).toLowerCase()),
        exportsOfLocal: spec => { const t = content.get(resolveRel(file, spec)); return t == null ? null : exportsOf(t); },
      });
      if (source !== before) {
        content.set(file, source);
        await fs.writeFile(path.join(cwd, ...file.split('/')), source);
        const entry = report.find(r => r.file === file);
        if (entry) entry.changes.push(...changes); else report.push({ file, changes });
      }
    }
  }
  return report;
}

/**
 * Imports of names a local module does not export (Node refuses to load the importing file: "does not provide an export
 * named …", gauntlet r5: 2 of 3 14b builds). Checks the given files of an ES-module project; a target that does not
 * exist, or that is in `pendingPaths` (a later milestone will write it), or that re-exports with `export *`, is skipped.
 */
export async function importProblems(cwd, files, opts = {}) {
  return (await importIssues(cwd, files, opts)).map(i => i.text);
}
/** importProblems with structure: [{ kind:'named'|'default', file, spec, target, missing:[names], text }]. */
export async function importIssues(cwd, files, { pendingPaths = [] } = {}) {
  const problems = [];
  const pending = p => pendingPaths.some(x => (x.endsWith('/') ? p.toLowerCase().startsWith(x.toLowerCase()) : p.toLowerCase() === x.toLowerCase()));
  for (const file of files.filter(f => /\.m?js$/i.test(f))) {
    let source; try { source = await fs.readFile(path.join(cwd, ...file.split('/')), 'utf8'); } catch { continue; }
    for (const imp of relativeImports(source)) {
      const target = resolveRel(file, imp.spec);
      if (pending(target)) continue;
      let targetSource; try { targetSource = await fs.readFile(path.join(cwd, ...target.split('/')), 'utf8'); } catch { continue; }
      const ex = exportsOf(targetSource);
      if (ex.star) continue;
      const missing = imp.named.map(n => n.imported).filter(n => n !== 'default' && !ex.names.has(n));
      if (missing.length) problems.push({ kind: 'named', file, spec: imp.spec, target, missing, text: `${file} imports { ${missing.join(', ')} } from '${imp.spec}', but ${target} does not export ${missing.length > 1 ? 'them' : 'it'} (it exports: ${[...ex.names].join(', ') || 'nothing named'}${ex.default ? ', default' : ''})` });
      if (imp.default && !ex.default) problems.push({ kind: 'default', file, spec: imp.spec, target, missing: [], text: `${file} imports a default export from '${imp.spec}', but ${target} has no "export default" (it exports: ${[...ex.names].join(', ') || 'nothing'}): use import { … } from '${imp.spec}'` });
    }
  }
  return problems;
}

/**
 * R10 P4: a deterministic repair for a name another module imports and its module does not export (r9 bench, url-shortener:
 * src/app.js imported readBody/readJson/sendJson from a module that did not export them; two fix rounds never repaired it
 * and the app threw on every request). For each missing name: when the target declares it at the top level without
 * exporting it, an `export { name }` line is added; otherwise an export stub that throws "not implemented: <name>" is
 * appended, so every import resolves and the failing test points at the real gap. Only ES-module targets inside the
 * project, only named imports. Returns { problems, repairs:[{ kind, file, name, importedBy, problem }] }; idempotent.
 */
export async function repairMissingExports(cwd, files) {
  const issues = (await importIssues(cwd, files)).filter(i => i.kind === 'named' && !/(?:^|\/)node_modules\//.test(i.target) && /\.m?js$/i.test(i.target));
  const repairs = [], byTarget = new Map();
  for (const issue of issues) { const list = byTarget.get(issue.target) ?? []; list.push(issue); byTarget.set(issue.target, list); }
  for (const [target, list] of byTarget) {
    const absolute = path.join(cwd, ...target.split('/'));
    let source; try { source = await fs.readFile(absolute, 'utf8'); } catch { continue; }
    const code = stripComments(source);
    if (/\bmodule\.exports\b|\bexports\.\w+\s*=/.test(code)) continue;
    const have = exportsOf(source).names, done = new Set();
    let add = '';
    for (const issue of list) for (const name of issue.missing) {
      if (done.has(name) || have.has(name) || !IDENT.test(name)) continue;
      done.add(name);
      const declared = new RegExp(`^(?:async\\s+)?(?:function\\s*\\*?\\s*|const\\s+|let\\s+|var\\s+|class\\s+)${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'm').test(code);
      if (declared) { add += `export { ${name} };\n`; repairs.push({ kind: 'exported_existing', file: target, name, importedBy: issue.file, problem: issue.text }); }
      else { add += `export function ${name}() { throw new Error('not implemented: ${name}'); }\n`; repairs.push({ kind: 'export_stub', file: target, name, importedBy: issue.file, problem: issue.text }); }
    }
    if (add) await fs.writeFile(absolute, `${source}${source.endsWith('\n') || !source ? '' : '\n'}\n// added by the app builder: another module imports these\n${add}`);
  }
  return { problems: issues.map(i => i.text), repairs };
}

/**
 * R10 P4: the first place a test run shows the app (not a test assertion) throwing: a module that cannot load (missing
 * export, missing module), a ReferenceError / TypeError / SyntaxError / RangeError, or a stub's "not implemented".
 * Returns "<error line>" plus at most three stack lines, or null. Pure.
 */
export function appThrowing(output) {
  const lines = String(output ?? '').replace(/\r\n?/g, '\n').split('\n');
  const at = lines.findIndex(l => /\b(?:SyntaxError|ReferenceError|TypeError|RangeError)\b\s*[:[]|Error \[ERR_(?:MODULE_NOT_FOUND|PACKAGE_PATH_NOT_EXPORTED|UNKNOWN_FILE_EXTENSION)\]|Cannot find module|Error: not implemented\b/.test(l) && !/AssertionError/.test(l));
  if (at < 0) return null;
  const out = [lines[at].trim().slice(0, 300)];
  for (let i = at + 1; i < lines.length && out.length < 4; i++) {
    if (/^\s*at\s/.test(lines[i])) out.push(`  ${lines[i].trim().slice(0, 200)}`);
    else if (out.length > 1 || /^\s*$/.test(lines[i])) break;
  }
  return out.join('\n');
}

// ── small contexts for retries, fix rounds and "create X" steps ───────────────────────────────────────

/** Project files named in problems or test output (relative to the project), existing ones only, in order. */
export function filesMentioned(texts, project, known) {
  const set = new Map(known.map(k => [k.toLowerCase(), k])), out = [];
  const add = rel => { const k = set.get(rel.toLowerCase()); if (k && !out.includes(k)) out.push(k); };
  for (const text of texts) {
    for (const m of String(text ?? '').replace(/\\/g, '/').matchAll(/([\w.-]+(?:\/[\w.-]+)*\.(?:m?js|json))/g)) {
      let rel = m[1];
      const at = rel.toLowerCase().lastIndexOf(`${project.toLowerCase()}/`);
      if (at >= 0) rel = rel.slice(at + project.length + 1);
      for (const k of known) if (k.toLowerCase() === rel.toLowerCase() || rel.toLowerCase().endsWith(`/${k.toLowerCase()}`)) add(k);
    }
  }
  return out;
}
const planLines = plan => plan.milestones.map(m => `${m.index + 1}. [${m.kind}] ${m.title}: ${m.paths.join(', ')}`).join('\n');
// ── r7 P1 (gauntlet r7 app, 2026-12-08): retry and fix-round prompts under a hard character cap ────────────────────
// The r7 bench ran out of context 9 times (fix-round goals of 10,500–14,900 characters on a 16k window, plus the tool
// schemas and the turn's own writes). A retry or fix round now gets ONLY: the plan item, the builder's problems, the
// first failing test (its ✖ line, the error and the top of its stack), and the file(s) it is about — whole when they
// fit, else an excerpt around the failing line. The spec comes last, clipped to whatever room is left. Never the whole
// repo, never the full test log, never the earlier conversation.

/** Default cap, in characters, of a retry / fix-round prompt (APP_BUILDER_FIX_PROMPT_CHARS overrides; see fixPromptCap). */
export const FIX_PROMPT_CHARS = 6000;
/** The most an unconfigured retry / fix-round prompt grows to on a large context window (see fixPromptCap). */
export const LARGE_WINDOW_FIX_CHARS = 14000;
/** Files up to this many lines are rewritten whole (workspace.write, or the builder's rewrite step) instead of find/replace. */
export const SMALL_FILE_LINES = 150;
const MIN_PROMPT_CHARS = 1500;
/** text clipped so the result, marker included, is at most n characters. */
export function fit(text, n) {
  const s = String(text ?? '');
  if (s.length <= n) return s;
  if (n <= 0) return '';
  const marker = `\n…[clipped, ${s.length} characters in all]`;
  return n > marker.length + 20 ? s.slice(0, n - marker.length) + marker : s.slice(0, n);
}
export const lineCount = text => (String(text ?? '').match(/\r\n|\n|\r/g)?.length ?? 0) + (String(text ?? '').length && !/[\r\n]$/.test(String(text)) ? 1 : 0);
/**
 * The first failing test of a node:test run (spec or TAP reporter): its ✖ / "not ok" line, the error under it and at
 * most three stack lines. Falls back to the first error line, then to the end of the output.
 */
export function firstFailure(output, max = 1500) {
  const text = String(output ?? '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const marker = l => /^\s*(?:✖|not ok\b)/.test(l) && !/failing tests:/.test(l);
  let start = lines.findIndex(marker);
  if (start < 0) start = lines.findIndex(l => /\b(?:SyntaxError|TypeError|ReferenceError|RangeError|AssertionError|Error)\b/.test(l));
  if (start < 0) { const t = text.trim(); return t.length > max ? `…${t.slice(-(max - 1))}` : t; }
  const indent = l => /^\s*/.exec(l)[0].length, base = indent(lines[start]);
  const out = [lines[start]];
  let stack = 0;
  for (let i = start + 1; i < lines.length && out.length < 40; i++) {
    const l = lines[i];
    if (/^\s*(?:✖|✔|﹣|not ok\b|ok \d|ℹ |# (?:tests|pass|fail|Subtest))/.test(l) && indent(l) <= base) break;
    if (/^\s*at\s/.test(l) && ++stack > 3) continue;
    out.push(l);
  }
  return fit(out.join('\n').replace(/\s+$/, ''), max);
}
/** Line numbers a problem or stack names for one file (e.g. "src/app.js:48:7", "app.js:48"). */
function linesNamed(rel, texts) {
  const base = rel.split('/').pop().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const out = [];
  for (const text of texts) for (const m of String(text ?? '').matchAll(new RegExp(`${base}:(\\d+)`, 'g'))) out.push(Number(m[1]));
  return out;
}
/** A window of the file around the first named line (or its start), at most max characters, never mid-line. */
function excerpt(content, aroundLine, max) {
  const lines = String(content).split(/\r?\n/);
  const centre = Math.max(1, Math.min(lines.length, aroundLine || 1));
  let from = centre - 1, to = centre;   // [from, to) zero-based
  let size = (lines[from] ?? '').length + 1;
  for (let grew = true; grew;) {
    grew = false;
    if (from > 0 && size + lines[from - 1].length + 1 <= max) { from--; size += lines[from].length + 1; grew = true; }
    if (to < lines.length && size + lines[to].length + 1 <= max) { size += lines[to].length + 1; to++; grew = true; }
  }
  if (size > max) return null;
  return { from: from + 1, to, total: lines.length, text: lines.slice(from, to).join('\n') };
}
/** The file blocks of a capped prompt: whole when a file fits, else an excerpt around the failing line, else a pointer. */
function cappedFileBlocks(project, files, budget, hints) {
  const blocks = new Array(files.length).fill(null);
  const pointerOf = (rel, text) => `--- ${project}/${rel} (${text.length} characters, not shown here: workspace.read it before changing it)`;
  let left = budget;
  // whole files first (in order), so a big file's excerpt cannot crowd out a small file that fits whole
  files.forEach(({ path: rel, content }, i) => {
    const whole = `--- ${project}/${rel} (current content, complete)\n${String(content ?? '')}`;
    if (whole.length + 2 <= left) { blocks[i] = whole; left -= whole.length + 2; }
  });
  const rest = files.map((f, i) => i).filter(i => blocks[i] === null);
  rest.forEach((i, k) => {
    const { path: rel, content } = files[i], text = String(content ?? '');
    const share = Math.floor(left / (rest.length - k));
    const headRoom = 160;
    const ex = share > headRoom + 300 ? excerpt(text, linesNamed(rel, hints)[0], share - headRoom) : null;
    const block = ex ? `--- ${project}/${rel}: ONLY lines ${ex.from}-${ex.to} of ${ex.total} (an excerpt, not the whole file; workspace.read it for the rest)\n${ex.text}` : pointerOf(rel, text);
    if (block.length + 2 <= left) { blocks[i] = block; left -= block.length + 2; }
  });
  return blocks.filter(Boolean).join('\n\n');
}
/**
 * The goal of a retry or fix round, at most maxChars characters (default FIX_PROMPT_CHARS): the plan item, the problems,
 * the first failing test and only the failing files; the spec last, clipped to the room left. Files under
 * SMALL_FILE_LINES lines are to be rewritten whole; a file whose workspace.replace failed (avoidReplace) must not get the
 * same find/replace again.
 */
export function retryGoal({ request, plan, milestone, problems = [], testOutput = '', files = [], moduleLine = '', notes = '', maxChars = FIX_PROMPT_CHARS, avoidReplace = [], firstProblems = [] }) {
  const p = request.project, cap = Math.max(MIN_PROMPT_CHARS, Math.floor(maxChars));
  // R10 P4: a problem the builder already found (a missing export, the app throwing) comes before everything else
  const firstText = firstProblems.length ? `\nFIX THIS FIRST (the builder already found it; nothing else can pass until it is fixed):\n${firstProblems.slice(0, 4).map(x => `- ${fit(x, 500)}`).join('\n')}\n` : '';
  const header = `You are fixing one milestone of an app in the workspace folder "${p}/". Every path you use starts with "${p}/".
${firstText}
THIS MILESTONE (${milestone.index + 1} of ${plan.milestones.length}, ${milestone.kind}): ${fit(milestone.title, 160)}
${fit(milestone.goal, 600)}
`;
  const problemText = problems.length ? `\nPREVIOUS ATTEMPT OF THIS MILESTONE FAILED THE BUILDER'S CHECK:\n${problems.slice(0, 8).map(x => `- ${fit(x, 360)}`).join('\n')}\n` : '';
  const failure = testOutput ? `\nFIRST FAILING TEST (the first failure and the top of its stack; fix its cause):\n${firstFailure(testOutput, 1400)}\n` : '';
  const small = files.filter(f => lineCount(f.content) <= SMALL_FILE_LINES).map(f => `${p}/${f.path}`);
  const noReplace = avoidReplace.map(f => `${p}/${f}`);
  const footer = `
Approved files: ${fit(milestone.paths.map(x => `${p}/${x}`).join(', '), 400)}.
How to edit: ${small.length ? `rewrite ${small.join(', ')} WHOLE with ONE workspace.write {path, content, overwrite:true} each (complete file, no placeholders). ` : ''}${noReplace.length ? `workspace.replace on ${noReplace.join(', ')} already failed: do NOT repeat it; rewrite that file whole with workspace.write. ` : ''}For a file over ${SMALL_FILE_LINES} lines use workspace.replace {path, find, replace} with find copied exactly from the file; if find is not found, rewrite the file whole instead of retrying. At most 8 tool calls per reply. Use only Node built-in modules unless packages are allowed. When done, reply with a short summary.`;
  const module = [moduleLine && fit(moduleLine, 400), notes && fit(notes, 900)].filter(Boolean).map(x => `\n${x}\n`).join('');
  const fixed = header.length + problemText.length + failure.length + module.length + footer.length + 40;
  const specMin = 300;
  const fileBudget = Math.max(0, cap - fixed - specMin);
  const fileText = files.length ? cappedFileBlocks(p, files, fileBudget, [...problems, testOutput]) : '';
  const filesPart = `\nFILES TO FIX${files.length ? ' (current content below; you do not need to read them again unless only an excerpt is shown)' : ''}:\n${fileText || '(none named: use workspace.list and workspace.read)'}\n`;
  const used = header.length + problemText.length + failure.length + module.length + filesPart.length + footer.length;
  const specRoom = Math.min(1500, cap - used - 30);
  const specPart = specRoom > 80 ? `\nSPEC (clipped):\n${fit(request.spec, specRoom - 18)}\n` : '';
  const goal = `${header}${problemText}${failure}${module}${filesPart}${specPart}${footer}`;
  return goal.length <= cap ? goal : goal.slice(0, cap);
}
/**
 * The cap for one build's retry and fix-round prompts: the configured cap (option, else APP_BUILDER_FIX_PROMPT_CHARS,
 * else FIX_PROMPT_CHARS), never more than ~40% of the model's context window (ctx tokens × ~2.5 characters), so the tool
 * schemas, the turn's own writes and the reply still fit.
 */
export function fixPromptCap({ configured = null, ctx = null, env = process.env } = {}) {
  const fromEnv = Number(env.APP_BUILDER_FIX_PROMPT_CHARS);
  let cap = Number.isFinite(Number(configured)) && Number(configured) > 0 ? Number(configured) : Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : FIX_PROMPT_CHARS;
  const window = Number(ctx), set = (Number.isFinite(Number(configured)) && Number(configured) > 0) || (Number.isFinite(fromEnv) && fromEnv > 0);
  // 2026-12-11: a known large window (>= 24k tokens) lets an unconfigured cap grow to 20% of it (at most 14,000 chars), so
  // the failing test file and the code it tests fit whole (the 6,000 cap sent excerpts; the model re-read 30 lines a call)
  if (!set && Number.isFinite(window) && window >= 24576) cap = Math.max(cap, Math.min(LARGE_WINDOW_FIX_CHARS, Math.floor(window * 2.5 * 0.2)));
  if (Number.isFinite(window) && window > 0) cap = Math.min(cap, Math.floor(window * 2.5 * 0.4));
  return Math.max(MIN_PROMPT_CHARS, Math.floor(cap));
}
export const REWRITE_SYSTEM = 'You rewrite ONE source file of a small Node.js app. Reply with ONLY the complete new content of that file inside one fenced code block (```js ... ``` or ```json ... ```). No explanation before or after. Keep everything that already works; write complete executable code with no placeholders, TODO comments, or "..." elisions. When WHY lists REQUIRED CODE, that code must appear as real statements in the file (not comments).';
/**
 * The builder's whole-file rewrite step (no tools): one model reply with the complete new file. Used when the previous
 * attempt left a file that does not parse (restored before this) or a workspace.replace on it failed, and the file is
 * small. { messages, chars } within maxChars, or null when the file is too large to send whole (the caller then uses a
 * capped tool run instead).
 */
export function rewritePrompt({ request, plan, milestone, file, content, reasons = [], testOutput = '', moduleLine = '', maxChars = FIX_PROMPT_CHARS, packagesAllowed = false }) {
  const p = request.project, cap = Math.max(MIN_PROMPT_CHARS, Math.floor(maxChars));
  const text = String(content ?? '');
  const head = `FILE TO REWRITE: ${p}/${file} (${lineCount(text)} lines; its complete current content is below).
THIS MILESTONE (${milestone.index + 1} of ${plan.milestones.length}, ${milestone.kind}): ${fit(milestone.title, 160)}
${fit(milestone.goal, 500)}
`;
  const why = reasons.length ? `\nWHY (the previous attempt failed; its change to this file was undone):\n${reasons.slice(0, 6).map(r => `- ${fit(r, 360)}`).join('\n')}\n` : '';
  const failure = testOutput ? `\nFIRST FAILING TEST:\n${firstFailure(testOutput, 1200)}\n` : '';
  const rules = `\n${moduleLine ? `${fit(moduleLine, 300)}\n` : ''}${packagesAllowed ? '' : 'Use only Node built-in modules. '}Keep the exports other files import. Reply with the whole file in one code block.\n`;
  const body = `\nCURRENT CONTENT OF ${p}/${file}:\n${text}\n`;
  const base = REWRITE_SYSTEM.length + head.length + why.length + failure.length + rules.length + body.length;
  if (base > cap) return null;
  const specRoom = Math.min(1500, cap - base - 30);
  const spec = specRoom > 80 ? `\nSPEC (clipped):\n${fit(request.spec, specRoom - 18)}\n` : '';
  const user = `${head}${why}${failure}${spec}${body}${rules}`;
  const messages = [{ role: 'system', content: REWRITE_SYSTEM }, { role: 'user', content: user }];
  return { messages, chars: REWRITE_SYSTEM.length + user.length };
}
/** The file content in a rewrite reply: the longest fenced block, else the reply itself (thinking removed). */
export function extractFileContent(reply) {
  const text = String(reply ?? '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const blocks = [...text.matchAll(/```[\w.+-]*[ \t]*\r?\n([\s\S]*?)```/g)].map(m => m[1]);
  const best = blocks.sort((a, b) => b.length - a.length)[0];
  const out = (best ?? text).replace(/^\s*\n/, '');
  return out.trim() ? `${out.replace(/\s+$/, '')}\n` : '';
}
/** The goal of the explicit "create X" step for planned files a milestone never created. */
export function createFilesGoal({ request, plan, milestone, missing, existing = [], moduleLine = '' }) {
  const p = request.project;
  return `Create ${missing.map(f => `${p}/${f}`).join(' and ')} now. ${missing.length > 1 ? 'They are' : 'It is'} in the approved plan for this milestone but ${missing.length > 1 ? 'were' : 'was'} never written.

SPEC (may be clipped):
${clip(request.spec, 2500)}

PLAN:
${planLines(plan)}

THIS MILESTONE (${milestone.index + 1} of ${plan.milestones.length}, ${milestone.kind}; create step): ${milestone.title}
${clip(milestone.goal, 1200)}

Files that exist now: ${existing.map(f => `${p}/${f}`).join(', ') || '(none)'}.
${moduleLine}
Write each missing file with workspace.write {path, content, createOnly:true}: complete, working code with no placeholders. If another file must import it, workspace.read that file and update the import with workspace.replace. When done, reply with a short summary.`;
}
