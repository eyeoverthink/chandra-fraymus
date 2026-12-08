// App-builder helpers for small models (gauntlet r5 app bench, 2026-12-07: qwen3:14b passed 0 of 3 hidden acceptance tests).
// The failures were mechanical, not about the spec: require() in a "type":"module" project, a planned file never created,
// an import of a name the other file never exported, and a retry that ran out of context. This module holds the parts
// the builder does itself instead of asking the model:
//   - starterProject: a builder-written project (package.json with "type":"module", the app module, a run script, a
//     node:test example) written BEFORE the first milestone, so the model edits working files instead of creating them;
//   - esmFixup / fixProjectEsm: rewrite simple CommonJS (const x = require('y'), module.exports = ..., exports.x = ...)
//     to import/export in an ES-module project, and add a missing .js to relative imports; every rewrite is reported;
//   - importProblems: `import { a } from './x.js'` where x.js does not export a (Node fails the whole file at load);
//   - retryGoal / createFilesGoal: the small, fresh context a retry, a fix round or a "create X" step gets.
import path from 'node:path';
import * as fs from 'node:fs/promises';

const clip = (text, n) => { const s = String(text ?? ''); return s.length > n ? `${s.slice(0, n)}\n…[${s.length - n} more characters]` : s; };
const tailClip = (text, n) => { const s = String(text ?? ''); return s.length > n ? `…${s.slice(-n)}` : s; };

// ── starter project ───────────────────────────────────────────────────────────────────────────────────

/** 'express' (packages allowed and the spec names Express), 'node-http' (an HTTP API) or 'library' (no server). */
export function starterKind(request) {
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

/** Send a JSON reply with a status code. */
export function sendJson(res, status, body) {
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
const httpTest = entry => `// Example test written by the app builder. Tests run with "node --test" (node:test, not jest).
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
`;
const libraryTest = entry => `// Example test written by the app builder. Tests run with "node --test" (node:test, not jest).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hello } from '../${entry}';

test('hello greets by name', () => {
  assert.equal(hello('you'), 'hello you');
});
`;

/** The starter files for a build, by relative path. Pure. */
export function starterFiles(request, { name } = {}) {
  const kind = starterKind(request), entry = appEntry(request?.spec);
  const pkg = { name: slug(name ?? request?.project), version: '0.1.0', private: true, type: 'module',
    scripts: { ...(kind === 'library' ? {} : { start: 'node src/server.js' }), test: 'node --test' },
    ...(kind === 'express' ? { dependencies: { express: '^4.21.2' } } : {}) };
  const files = { 'package.json': `${JSON.stringify(pkg, null, 2)}\n` };
  if (kind === 'library') { files[entry] = LIBRARY_APP; files['test/app.test.js'] = libraryTest(entry); }
  else {
    files[entry] = kind === 'express' ? EXPRESS_APP : NODE_HTTP_APP;
    if (entry !== 'src/server.js') files['src/server.js'] = serverScript(entry);
    files['test/app.test.js'] = httpTest(entry);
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

/** The line every milestone prompt carries about the starter. */
export function starterNote(starter) {
  if (!starter?.written?.length && !starter?.kept?.length) return '';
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
export async function importProblems(cwd, files, { pendingPaths = [] } = {}) {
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
      if (missing.length) problems.push(`${file} imports { ${missing.join(', ')} } from '${imp.spec}', but ${target} does not export ${missing.length > 1 ? 'them' : 'it'} (it exports: ${[...ex.names].join(', ') || 'nothing named'}${ex.default ? ', default' : ''})`);
      if (imp.default && !ex.default) problems.push(`${file} imports a default export from '${imp.spec}', but ${target} has no "export default" (it exports: ${[...ex.names].join(', ') || 'nothing'}): use import { … } from '${imp.spec}'`);
    }
  }
  return problems;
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
function fileBlocks(project, files, budget) {
  const blocks = [];
  let left = budget;
  // a file is shown whole or not at all: a clipped file was copied back with its "…" marker by qwen3:14b (r6 bench)
  for (const { path: rel, content } of files) {
    const text = String(content ?? '');
    if (text.length > Math.min(left, 7000)) { blocks.push(`--- ${project}/${rel} (${text.length} characters, not shown here: workspace.read it before changing it)`); continue; }
    blocks.push(`--- ${project}/${rel} (current content, complete)\n${text}`);
    left -= text.length;
  }
  return blocks.join('\n\n');
}
/**
 * The goal of a retry or fix round: the spec (clipped), the plan, this milestone, the problems or the failing test output,
 * and ONLY the failing files' current content. No earlier conversation (the run gets a fresh conversation), which is what
 * overflowed the context on retries (gauntlet r5: budget_context on 2 of 3 builds).
 */
export function retryGoal({ request, plan, milestone, problems = [], testOutput = '', files = [], moduleLine = '', starterLine = '', maxFileChars = 9000 }) {
  const p = request.project;
  return `You are fixing one milestone of an app in the workspace folder "${p}/". Every path you use starts with "${p}/".

SPEC (the user's request, may be clipped):
${clip(request.spec, 2500)}

PLAN:
${planLines(plan)}

THIS MILESTONE (${milestone.index + 1} of ${plan.milestones.length}, ${milestone.kind}): ${milestone.title}
${clip(milestone.goal, 1200)}
${problems.length ? `\nPREVIOUS ATTEMPT OF THIS MILESTONE FAILED THE BUILDER'S CHECK:\n${problems.map(x => `- ${x}`).join('\n')}\n` : ''}${testOutput ? `\nFAILING TEST OUTPUT (last part):\n${tailClip(testOutput, 3000)}\n` : ''}
${moduleLine}
${starterLine}
FILES TO FIX (their current content is below; you do not need to read them again):
${files.length ? fileBlocks(p, files, maxFileChars) : '(none named: use workspace.list and workspace.read)'}

Approved files: ${milestone.paths.map(x => `${p}/${x}`).join(', ')}.
Fix exactly these problems. Replace a whole file with workspace.write {path, content, overwrite:true}; prefer that for any file with more than one change. Use workspace.replace {path, find, replace} only for one small change: find is a few exact lines from the content above and replace must differ from find. At most 8 tool calls per reply. Use only Node built-in modules unless packages are allowed. When done, reply with a short summary.`;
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
