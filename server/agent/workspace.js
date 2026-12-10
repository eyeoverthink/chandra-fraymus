import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSecretPath } from '../secret-paths.js';
import { AgentError, fail, hash } from './schema.js';

const MAX_FILE_BYTES = 256 * 1024;
// A refused write carries up to this much of the file's current text (gauntlet r3: qwen3:14b guessed hashes instead of reading).
const CONFLICT_CONTENT_CHARS = 5000;
const OVERWRITE_HINT = 'The file already exists; its current content and currentHash are shown. To replace the whole file call workspace.write with overwrite:true (or expectedHash set to currentHash); to change one part call workspace.replace {path, find, replace}. Do not guess hashes.';
const writeQueues = new Map();
const writeLeases = new WeakMap();
export function textLineEndings(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  return {lf:(text.match(/\n/g) || []).length-crlf,crlf,cr:(text.match(/\r/g) || []).length-crlf};
}
// Secret files are refused by exact name or extension, never by substring (gauntlet r2 client #9, 2026-12-07: the old
// pattern refused any component starting with token/secret/credential, so tokens.js, secrets.js, token-service.ts and
// .env.example — ordinary app files — could not be written). What is refused now:
//   folders   .git .ssh .aws .azure .gnupg .kube
//   names     .env and .env.<anything> except .env.example/.sample/.template/.dist/.defaults; .envrc; .gitconfig;
//             .gitmodules; .git-credentials; .netrc/_netrc; .pgpass; .htpasswd; authorized_keys; known_hosts; id_rsa*,
//             id_dsa*, id_ecdsa*, id_ed25519*
//   data      credentials/secrets/tokens/api-keys/access-tokens/refresh-tokens with no extension or a data extension
//             (.json .yaml .yml .txt .ini .toml .cfg .conf .env .xml .properties); client_secret*.json;
//             service-account*.json
//   keys      *.pem *.key *.p12 *.pfx *.kdbx *.keystore *.jks *.ppk
// .npmrc, .yarnrc.yml and .pypirc are allowed by name but refused on read or write when they hold credentials
// (see secretContent).
const deniedDirs = new Set(['.git', '.ssh', '.aws', '.azure', '.gnupg', '.kube']);
const deniedNames = new Set(['.envrc', '.gitconfig', '.gitmodules', '.git-credentials', '.netrc', '_netrc', '.pgpass', '.htpasswd', 'authorized_keys', 'known_hosts']);
const envFile = /^\.env(?:\.(?!(?:example|sample|template|dist|defaults)$).+)?$/i;
const sshKey = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?$/i;
const secretData = /^(?:credentials?|secrets?|tokens?|api[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|auth[_-]?tokens?)(?:\.(?:json|ya?ml|txt|ini|toml|cfg|conf|env|xml|properties))?$/i;
const cloudKeyFile = /^(?:client[_-]?secrets?|service[_-]?account(?:[_-]?keys?)?)(?:[_.-].*)?\.json$/i;
const keyFile = /\.(?:pem|key|p12|pfx|kdbx|keystore|jks|ppk)$/i;
const device = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
// r3 security V2 (2026-12-07): key and secret folders, token/seed data files (nomad-bridge-token.txt, signing.seed) and
// 8.3 short names (DATA~1) are refused too. resolve() also asks the shared isSecretPath() (server/secret-paths.js, H4);
// these name rules and the data-folder guard below are the workspace's own extra layer.
const keyDirs = new Set(['keys', '.keys', 'private-keys', 'private_keys', 'privkeys', 'secret', '.secrets', 'keystore', 'keyring', '.keyring', 'identity-keys']);
const tokenData = /(?:^|[._-])(?:tokens?|secrets?|private[_-]?keys?|priv(?:ate)?key)\.(?:txt|json|ya?ml|bin|dat|key|seed|b64|hex)$/i;
const seedFile = /\.(?:seed|secret)$/i;
const shortName = /^[^.~]{1,6}~\d{1,6}(?:\.[^.]{0,3})?$/;     // Windows 8.3 alias such as DATA~1 or CHANDR~1.JS
/** True when one path component names a secret file or folder (exact name/extension rules above). */
export function secretName(part) {
  const lower = String(part).toLowerCase();
  return deniedDirs.has(lower) || deniedNames.has(lower) || keyDirs.has(lower) || envFile.test(part) || sshKey.test(part) || secretData.test(part) || cloudKeyFile.test(part) || keyFile.test(part) || tokenData.test(part) || seedFile.test(part) || shortName.test(part);
}
const foldPath = text => (process.platform === 'win32' ? text.toLowerCase() : text);
/** a is b or inside b (both real, absolute). */
function within(a, b) {
  const relative = path.relative(foldPath(b), foldPath(a));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
const OWN_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data');
let protectedRootsPromise;
/** Real paths of this checkout's data folder and the configured CHANDRA_DATA_DIR (read once). */
function protectedRoots() {
  return protectedRootsPromise ??= Promise.all([OWN_DATA_DIR, process.env.CHANDRA_DATA_DIR].filter(Boolean).map(async dir => {
    try { return foldPath(await fs.realpath(path.resolve(dir))); } catch { return foldPath(path.resolve(dir)); }
  }));
}
const credentialContent = { '.npmrc': /(?:^|[\s:])(?:_auth(?:token)?|_password)\s*=/im, '.yarnrc.yml': /npmAuth(?:Token|Ident)\s*:/i, '.yarnrc': /_auth(?:token)?\s/i, '.pypirc': /^\s*password\s*[=:]/im };
/** Package-manager config files are ordinary until they hold a token or password. */
export function secretContent(relative, text) {
  const re = credentialContent[path.posix.basename(String(relative)).toLowerCase()];
  return Boolean(re && re.test(String(text)));
}
export function allowedRelative(input, allowRoot = false) {
  if (allowRoot && (input === '.' || input === '')) return [];
  if (typeof input !== 'string' || !input || !input.isWellFormed() || input.length > 1024 || path.isAbsolute(input) || /^[a-z]:/i.test(input)) fail('path_denied', 'A workspace-relative path is required');
  // One trailing separator ("csv-import/") names the same folder; models write it often and got 'forbidden component'.
  if (/[^\\/][\\/]$/.test(input)) input = input.slice(0, -1);
  const parts = input.split(/[\\/]/);
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || secretName(part) || device.test(part)) fail('path_denied', 'Path contains a forbidden component');
  }
  return parts;
}
// ── find/replace for small models (gauntlet r3): no hash to copy, one exact unique match, and a refusal that says where
// the nearest text is. The approval preview binds the file's hash at preparation; execution re-checks it.
const collapse = text => text.replace(/\s+/g, ' ').trim();
function bigrams(text) { const s = collapse(text).toLowerCase(), out = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); out.set(g, (out.get(g) ?? 0) + 1); } return out; }
function similarity(a, b) {
  const x = bigrams(a), y = bigrams(b); let both = 0, total = 0;
  for (const [g, n] of x) { both += Math.min(n, y.get(g) ?? 0); total += n; }
  for (const n of y.values()) total += n;
  return total ? (2 * both) / total : (collapse(a) === collapse(b) ? 1 : 0);
}
const lineOf = (text, offset) => (text.slice(0, offset).match(/\r\n|\n|\r/g) || []).length + 1;
/** Lines of `text` closest to the first non-blank line of `find`, with the block of the same height starting there. */
export function nearMatches(text, find, limit = 3) {
  const lines = text.split(/\r\n|\n|\r/), findLines = find.split(/\r\n|\n|\r/), anchor = findLines.find(l => l.trim()) ?? find;
  const anchorIndex = findLines.indexOf(anchor);
  const scored = lines.map((line, i) => ({ line: i + 1, score: line.trim() ? similarity(line, anchor) : 0 })).filter(m => m.score >= 0.4).sort((a, b) => b.score - a.score).slice(0, limit);
  return scored.map(m => { const from = Math.max(0, m.line - 1 - anchorIndex); return { line: from + 1, similarity: Math.round(m.score * 100) / 100, text: lines.slice(from, from + Math.min(findLines.length, 20)).join('\n').slice(0, 1200) }; });
}
export function planReplace(file, { find, replace }) {
  if (typeof find !== 'string' || !find.length || typeof replace !== 'string') fail('invalid_arguments', 'find (non-empty) and replace are required strings');
  if (find === replace) fail('edit_no_change', 'find and replace are identical');
  let match = find, replacement = replace, start = file.text.indexOf(find);
  if (start < 0 && file.text.includes('\r\n') && !find.includes('\r\n')) {      // the model copied LF text from a CRLF file
    const crlf = find.replace(/\n/g, '\r\n'), at = file.text.indexOf(crlf);
    if (at >= 0) { match = crlf; replacement = replace.replace(/\r?\n/g, '\r\n'); start = at; }
  }
  if (start < 0) {
    const error = new AgentError('replace_not_found', `The exact find text was not found in ${file.path}`);
    const near = nearMatches(file.text, find), totalLines = file.text.split(/\r\n|\n|\r/).length;
    // gauntlet r7 P1: on a small file the model repeated the same failing find; tell it to rewrite the file instead
    error.details = { path: file.path, currentHash: file.sha256, totalLines, nearMatches: near,
      next: totalLines <= 150 ? `Do not retry this find text (find must match the file exactly, and it did not). ${file.path} is only ${totalLines} lines: rewrite it WHOLE with one workspace.write {path, content, overwrite:true} (the complete file${file.text.length <= 3000 ? ', starting from currentContent below' : ''}).` : near.length ? 'find must match the file exactly, including spaces and quotes. Copy the text from the nearest match (or workspace.read the lines) and call workspace.replace again, or rewrite the whole file with workspace.write overwrite:true.' : 'Nothing similar is in the file. workspace.read it first, or rewrite the whole file with workspace.write overwrite:true.' };
    if (file.text.length <= 3000) error.details.currentContent = file.text;
    throw error;
  }
  const lines = [];
  for (let at = start; at >= 0 && lines.length < 6; at = file.text.indexOf(match, at + 1)) lines.push(lineOf(file.text, at));
  if (lines.length > 1) { const error = new AgentError('replace_ambiguous', `find occurs ${lines.length >= 6 ? '6 or more' : lines.length} times in ${file.path} (lines ${lines.join(', ')}); it must occur exactly once`); error.details = { path: file.path, lines, next: 'Include more of the surrounding unchanged lines in find so it matches exactly one place.' }; throw error; }
  const content = file.text.slice(0, start) + replacement + file.text.slice(start + match.length);
  if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) fail('file_too_large', 'The replaced file exceeds the size limit');
  const line = lineOf(file.text, start), removed = match.split(/\r\n|\n|\r/).length, added = replacement.split(/\r\n|\n|\r/).length;
  return { content, preview: { kind: 'workspace_replace', path: file.path, summary: `Change ${file.path} at line ${line} (${removed} line${removed > 1 ? 's' : ''} → ${added} line${added > 1 ? 's' : ''})`,
    line, expectedHash: file.sha256, newHash: hash(content), find: match.slice(0, 2000), replace: replacement.slice(0, 4000), previewTruncated: match.length > 2000 || replacement.length > 4000 } };
}

export function createWorkspacePolicy(workspace) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) fail('invalid_workspace', 'Workspace must be an absolute directory');
  let rootPromise;
  const root = () => rootPromise ??= fs.realpath(workspace).then(async real => {
    if (!(await fs.stat(real)).isDirectory()) fail('invalid_workspace', 'Workspace is not a directory');
    return real;
  });
  const inside = (base, candidate) => {
    const relative = path.relative(base, candidate);
    return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
  };
  // r3 security V2: the workspace root is the repo's parent folder, so data/ (receipt signing seed, identity keys,
  // nomad-bridge-token.txt) was readable with no approval. Every resolved real path is checked against Chandra data
  // folders, after realpath (junctions, symlinks and 8.3 short names resolve to their long real path first).
  const protectedCache = new Map();
  async function protectedPath(real) {
    const roots = await protectedRoots(), base = await root(), key = foldPath(real);
    for (const candidate of roots) if (!within(base, candidate) && within(key, candidate)) return true;   // an operator who roots the workspace inside data/ chose that
    // any Chandra checkout's data/ folder (main checkout, worktrees): <dir>/data where <dir>/server/config.js exists
    const segments = key.split(/[\\/]+/);
    for (let i = 1; i < segments.length; i++) {
      if (segments[i] !== 'data') continue;
      const parent = segments.slice(0, i).join(path.sep) || path.sep, cacheKey = parent;
      if (!protectedCache.has(cacheKey)) {
        let checkout = false;
        try { await fs.access(path.join(parent.endsWith(':') ? parent + path.sep : parent, 'server', 'config.js')); checkout = true; } catch { checkout = false; }
        protectedCache.set(cacheKey, checkout);
      }
      if (protectedCache.get(cacheKey) && !within(base, `${parent}${path.sep}data`) ) return true;
    }
    return false;
  }
  async function guard(real) { if (await protectedPath(real)) fail('path_denied', 'Chandra data, key and secret folders are not readable or writable by the agent'); }
  async function resolve(input = '.', { allowMissing = false, directory = false } = {}) {
    const parts = allowedRelative(input, directory);
    const base = await root();
    let current = base;
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      let stat;
      try { stat = await fs.lstat(current); } catch (error) {
        if (error.code === 'ENOENT' && allowMissing && i === parts.length - 1) {
          const parentReal = await fs.realpath(path.dirname(current));
          if (!inside(base, parentReal)) fail('path_denied', 'Path resolves outside workspace');
          if (isSecretPath(path.join(parentReal, parts[i]))) fail('path_denied', 'Path contains a forbidden component');
          await guard(path.join(parentReal, parts[i]));
          return { path: current, relative: parts.join('/'), exists: false, parentReal };
        }
        throw error;
      }
      if (stat.isSymbolicLink()) fail('path_denied', 'Symlinks and junctions are not allowed');
      if (i < parts.length - 1 && !stat.isDirectory()) fail('path_denied', 'Path parent is not a directory');
      const real = await fs.realpath(current);
      if (!inside(base, real)) fail('path_denied', 'Path resolves outside workspace');
      if (isSecretPath(real)) fail('path_denied', 'Path contains a forbidden component');
      await guard(real);
    }
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) fail('path_denied', directory ? 'A directory is required' : 'A regular file is required');
    if (!directory && stat.nlink > 1) fail('path_denied', 'Hard-linked files are not allowed');
    return { path: current, relative: parts.join('/') || '.', exists: true, stat, parentReal: await fs.realpath(path.dirname(current)) };
  }
  async function read(input) {
    const target = await resolve(input);
    if (target.stat.size > MAX_FILE_BYTES) fail('file_too_large', `File exceeds ${MAX_FILE_BYTES} bytes`);
    const handle = await fs.open(target.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const opened = await handle.stat();
      const checked = await resolve(input);
      if (opened.dev !== checked.stat.dev || opened.ino !== checked.stat.ino || opened.size > MAX_FILE_BYTES) fail('path_changed', 'File changed while opening');
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const next = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (!next.bytesRead) break;
        bytesRead += next.bytesRead;
      }
      if (bytesRead > MAX_FILE_BYTES) fail('file_too_large', 'File grew beyond the size limit');
      const content = buffer.subarray(0, bytesRead);
      if (content.includes(0)) fail('binary_file', 'Use a modality adapter for binary files');
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content); } catch { fail('binary_file', 'File is not valid UTF-8 text'); }
      if (secretContent(target.relative, text)) fail('path_denied', 'This package-manager config holds credentials');
      return { path: target.relative, text, sha256: hash(content), bytes: bytesRead, utf8Bom:content.length>=3&&content[0]===239&&content[1]===187&&content[2]===191,lineEndings:textLineEndings(text) };
    } finally { await handle.close(); }
  }
  async function identity(input) {
    const target=await resolve(input),handle=await fs.open(target.path,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
    try {
      const opened=await handle.stat({bigint:true}),checked=await resolve(input),current=await fs.stat(checked.path,{bigint:true});
      if(opened.dev!==current.dev||opened.ino!==current.ino||opened.nlink>1n)fail('path_changed','File identity changed while opening');
      const base=await root();
      return hash('workspace-file-identity-v1\n'+(process.platform==='win32'?base.toLowerCase():base)+'\n'+opened.dev+'\n'+opened.ino);
    }finally{await handle.close();}
  }
  async function canonicalWriteKey(input,{allowMissing=false,directory=false}={}) {
    const target=await resolve(input,{allowMissing,directory}),canonical=target.exists?await fs.realpath(target.path):path.join(target.parentReal,path.basename(target.path));
    return process.platform==='win32'?canonical.toLowerCase():canonical;
  }
  function queueWrite(key) {
    const preceding=writeQueues.get(key)||Promise.resolve();let release;
    const held=new Promise(resolve=>{release=resolve;}),tail=preceding.catch(()=>{}).then(()=>held);writeQueues.set(key,tail);
    return {wait:preceding.catch(()=>{}),release:()=>{release();if(writeQueues.get(key)===tail)writeQueues.delete(key);}};
  }
  async function withWriteLocks(paths,{signal}={},callback) {
    if(!Array.isArray(paths)||!paths.length||paths.length>8||typeof callback!=='function')fail('invalid_write_lease','One to eight existing paths and an owned callback are required');
    signal?.throwIfAborted();
    const targets=[];
    for(const input of paths)targets.push({input,key:await canonicalWriteKey(input),identity:await identity(input)});
    if(new Set(targets.map(target=>target.key)).size!==targets.length||new Set(targets.map(target=>target.identity)).size!==targets.length)fail('path_alias','Write targets must refer to distinct files');
    const held=[];let lease,record;
    try {
      for(const target of [...targets].sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0)) {
        signal?.throwIfAborted();const lock=queueWrite(target.key);held.push(lock);await lock.wait;signal?.throwIfAborted();
      }
      for(const target of targets)if(await canonicalWriteKey(target.input)!==target.key||await identity(target.input)!==target.identity)fail('path_changed','A target identity changed while waiting for its cooperative write lease');
      signal?.throwIfAborted();lease=Object.freeze({});
      record={active:true,accepting:true,targets:new Map(targets.map(target=>[target.key,target.identity])),operations:new Set(),root:await root()};writeLeases.set(lease,record);
      return await callback(lease);
    }finally{
      if(record){record.accepting=false;await Promise.allSettled([...record.operations]);record.active=false;writeLeases.delete(lease);}
      for(const lock of held.reverse())lock.release();
    }
  }
  /** The file's current content and hash, attached to a refused write so a small model can retry without guessing (r3 app audit). */
  async function currentFileDetails(input, next) {
    try {
      const file = await read(input), text = file.text, truncated = text.length > CONFLICT_CONTENT_CHARS;
      const head = Math.floor(CONFLICT_CONTENT_CHARS * 0.7), tailChars = CONFLICT_CONTENT_CHARS - head;
      const currentContent = truncated ? `${text.slice(0, head)}\n…[${text.length - CONFLICT_CONTENT_CHARS} characters omitted; workspace.read with startLine/endLine shows them]…\n${text.slice(-tailChars)}` : text;
      return { path: file.path, currentHash: file.sha256, bytes: file.bytes, totalLines: text.split(/\r\n|\n|\r/).length, currentContent, contentTruncated: truncated, next };
    } catch { return null; }
  }
  async function refuse(code, message, input, next) {
    const error = new AgentError(code, message);
    const details = await currentFileDetails(input, next);
    if (details) error.details = details;
    throw error;
  }
  async function previewWrite(args) {
    if (typeof args.content!=='string'||!args.content.isWellFormed()||args.content.includes('\0')) fail('invalid_text','Workspace content must be well-formed UTF-8 text without NUL');
    const modes = [args.createOnly === true, Boolean(args.expectedHash), args.overwrite === true].filter(Boolean).length;
    if (Buffer.byteLength(args.content, 'utf8') > MAX_FILE_BYTES) fail('file_too_large', 'Write exceeds file size limit');
    if (secretContent(args.path, args.content)) fail('path_denied', 'Package-manager config with credentials cannot be written');
    const parts = allowedRelative(args.path);
    let createsDirectories = [];
    if (args.createParents === true && parts.length > 1) createsDirectories = (await previewMkdir(parts.slice(0, -1).join('/'))).creates;
    let target;
    try { target = createsDirectories.length ? { relative: parts.join('/'), exists: false } : await resolve(args.path, { allowMissing: true }); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fail('parent_missing', `Folder ${parts.slice(0, -1).join('/')} does not exist yet. Call workspace.write again with createParents:true.`);
    }
    if (modes !== 1) {
      if (target.exists) await refuse('write_precondition', 'Supply exactly one of createOnly:true, overwrite:true or expectedHash', args.path, OVERWRITE_HINT);
      fail('write_precondition', 'Supply exactly one of createOnly:true (new file), overwrite:true or expectedHash');
    }
    let previousHash = null, previousLines = null;
    if (args.createOnly && target.exists) await refuse('write_conflict', 'createOnly target already exists', args.path, OVERWRITE_HINT);
    if (args.expectedHash) {
      if (!target.exists) fail('write_conflict', 'Expected existing file is missing; create it with createOnly:true');
      const previous = await read(args.path);
      previousHash = previous.sha256; previousLines = previous.text.split(/\r\n|\n|\r/).length;
      if (previousHash !== args.expectedHash) await refuse('write_conflict', 'File hash does not match expectedHash', args.path, OVERWRITE_HINT);
    }
    const overwriting = args.overwrite === true && target.exists;
    if (overwriting) { const previous = await read(args.path); previousHash = previous.sha256; previousLines = previous.text.split(/\r\n|\n|\r/).length; }
    const bytes = Buffer.byteLength(args.content), lines = args.content.split(/\r\n|\n|\r/).length;
    // plain language first: the hashes stay for the exact check, the person reads the summary (gauntlet r2 #9: approvals showed only hashes)
    const creating = args.createOnly || (args.overwrite === true && !target.exists);
    const summary = (creating ? `Create new file ${target.relative} (${bytes} bytes, ${lines} lines)` : `${overwriting ? 'Overwrite' : 'Replace'} ${target.relative} (${previousLines} lines → ${lines} lines, ${bytes} bytes)`)
      + (createsDirectories.length ? `, first creating folder${createsDirectories.length > 1 ? 's' : ''} ${createsDirectories.join(', ')}` : '');
    return { kind: 'workspace_write', summary, path: target.relative, createOnly: args.createOnly === true, ...(args.overwrite === true ? { overwrite: true } : {}), ...(createsDirectories.length ? { createsDirectories } : {}), previousHash, newHash: hash(args.content), bytes, content: args.content.slice(0, 12000), previewTruncated: args.content.length > 12000 };
  }
  /** Which folders mkdir would create; nothing is created. Every existing component must be a real directory inside the root. */
  async function previewMkdir(input) {
    const parts = allowedRelative(input);
    if (parts.length > 24) fail('path_denied', 'Folder path is too deep');
    const base = await root(); let current = base; const creates = [];
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      let stat = null;
      if (!creates.length) { try { stat = await fs.lstat(current); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
      if (!stat) { await guard(path.join(await fs.realpath(path.dirname(current)).catch(() => path.dirname(current)), parts[i])); creates.push(parts.slice(0, i + 1).join('/')); continue; }
      if (stat.isSymbolicLink()) fail('path_denied', 'Symlinks and junctions are not allowed');
      if (!stat.isDirectory()) fail('path_denied', `${parts.slice(0, i + 1).join('/')} exists and is not a folder`);
      if (!inside(base, await fs.realpath(current))) fail('path_denied', 'Path resolves outside workspace');
      await guard(await fs.realpath(current));
    }
    const relative = parts.join('/');
    return { kind: 'workspace_mkdir', path: relative, creates, summary: creates.length ? `Create folder${creates.length > 1 ? 's' : ''} ${creates.join(', ')}` : `Folder ${relative} already exists (no change)` };
  }
  /** Create a folder and any missing parents one level at a time, re-checking every level (no symlink, real path inside root). */
  async function mkdir(input, { signal } = {}) {
    const parts = allowedRelative(input);
    if (parts.length > 24) fail('path_denied', 'Folder path is too deep');
    const base = await root(); let current = base; const created = [];
    for (let i = 0; i < parts.length; i++) {
      signal?.throwIfAborted();
      current = path.join(current, parts[i]);
      let stat = null;
      try { stat = await fs.lstat(current); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!stat) {
        if (!inside(base, await fs.realpath(path.dirname(current)))) fail('path_denied', 'Path resolves outside workspace');
        await guard(path.join(await fs.realpath(path.dirname(current)), parts[i]));
        try { await fs.mkdir(current); created.push(parts.slice(0, i + 1).join('/')); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        stat = await fs.lstat(current);
      }
      if (stat.isSymbolicLink()) fail('path_denied', 'Symlinks and junctions are not allowed');
      if (!stat.isDirectory()) fail('path_denied', `${parts.slice(0, i + 1).join('/')} exists and is not a folder`);
      if (!inside(base, await fs.realpath(current))) fail('path_denied', 'Path resolves outside workspace');
      await guard(await fs.realpath(current));
    }
    return { ok: true, receipt: { op: 'mkdir', path: parts.join('/'), created, verified: true } };
  }
  /** SHA-256 of a regular file's raw bytes (any content, up to 16 MB), checked against the resolved identity. */
  async function rawHash(input) {
    const target = await resolve(input);
    if (target.stat.size > 16 * 1024 * 1024) fail('file_too_large', 'File is too large to delete or rename by hash');
    const handle = await fs.open(target.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const opened = await handle.stat(), checked = await resolve(input);
      if (opened.dev !== checked.stat.dev || opened.ino !== checked.stat.ino) fail('path_changed', 'File changed while opening');
      const data = await handle.readFile();
      return { target: checked, sha256: hash(data), bytes: data.length };
    } finally { await handle.close(); }
  }
  async function kindOf(input) {
    const parts = allowedRelative(input), base = await root();
    let stat;
    try { stat = await fs.lstat(path.join(base, ...parts)); } catch (error) { if (error.code === 'ENOENT') fail('not_found', `${parts.join('/')} does not exist`); throw error; }
    if (stat.isSymbolicLink()) fail('path_denied', 'Symlinks and junctions are not allowed');
    if (stat.isDirectory()) return 'directory';
    if (stat.isFile()) return 'file';
    fail('path_denied', 'Only files and folders are supported');
  }
  /** A file needs the SHA-256 the model last saw; a folder must be empty. Nothing is deleted. */
  async function previewDelete(args) {
    const kind = await kindOf(args.path);
    if (kind === 'directory') {
      const target = await resolve(args.path, { directory: true });
      if ((await fs.readdir(target.path)).length) fail('directory_not_empty', 'Only empty folders can be deleted; delete the files in it first');
      return { kind: 'workspace_delete', type: 'directory', path: target.relative, summary: `Delete empty folder ${target.relative}` };
    }
    if (typeof args.expectedHash !== 'string') fail('write_precondition', 'Deleting a file requires its current SHA-256 as expectedHash');
    const file = await rawHash(args.path);
    if (file.sha256 !== args.expectedHash) fail('write_conflict', 'File hash does not match expectedHash');
    return { kind: 'workspace_delete', type: 'file', path: file.target.relative, previousHash: file.sha256, bytes: file.bytes, summary: `Delete file ${file.target.relative} (${file.bytes} bytes)` };
  }
  async function remove(args, { signal } = {}) {
    const preview = await previewDelete(args), directory = preview.type === 'directory';
    const lock = queueWrite(await canonicalWriteKey(args.path, { directory }));
    await lock.wait;
    try {
      signal?.throwIfAborted();
      const again = await previewDelete(args);
      if (again.type !== preview.type || again.previousHash !== preview.previousHash) fail('path_changed', 'Delete target changed');
      const target = await resolve(args.path, { directory });
      if (directory) await fs.rmdir(target.path); else await fs.unlink(target.path);
      let gone = false;
      try { await fs.lstat(target.path); } catch (error) { gone = error.code === 'ENOENT'; }
      if (!gone) fail('delete_unverified', 'The target still exists after deletion');
      return { ok: true, receipt: { op: 'delete', type: preview.type, path: preview.path, previousHash: preview.previousHash ?? null, verifiedAbsent: true } };
    } finally { lock.release(); }
  }
  async function previewRename(args) {
    if (args.from === args.to) fail('invalid_arguments', 'from and to are the same path');
    const kind = await kindOf(args.from), directory = kind === 'directory';
    const source = await resolve(args.from, { directory });
    let previousHash = null;
    if (!directory && args.expectedHash !== undefined) {
      previousHash = (await rawHash(args.from)).sha256;
      if (previousHash !== args.expectedHash) fail('write_conflict', 'File hash does not match expectedHash');
    }
    const toParts = allowedRelative(args.to), to = toParts.join('/');
    if (directory && (to + '/').toLowerCase().startsWith(source.relative.toLowerCase() + '/')) fail('path_denied', 'A folder cannot be moved inside itself');
    let createsDirectories = [];
    if (args.createParents === true && toParts.length > 1) createsDirectories = (await previewMkdir(toParts.slice(0, -1).join('/'))).creates;
    if (!createsDirectories.length) {
      let exists = true;
      try { await fs.lstat(path.join(await root(), ...toParts)); } catch (error) { if (error.code !== 'ENOENT') throw error; exists = false; }
      if (exists) fail('rename_conflict', `${to} already exists`);
      await resolve(args.to, { allowMissing: true });
    }
    return { kind: 'workspace_rename', type: kind, from: source.relative, to, previousHash, ...(createsDirectories.length ? { createsDirectories } : {}),
      summary: `Rename ${directory ? 'folder' : 'file'} ${source.relative} to ${to}` + (createsDirectories.length ? `, first creating ${createsDirectories.join(', ')}` : '') };
  }
  async function rename(args, { signal } = {}) {
    const preview = await previewRename(args), directory = preview.type === 'directory';
    if (preview.createsDirectories) await mkdir(allowedRelative(args.to).slice(0, -1).join('/'), { signal });
    const keys = [await canonicalWriteKey(args.from, { directory }), await canonicalWriteKey(args.to, { allowMissing: true })].sort();
    const locks = [];
    try {
      for (const key of keys) { const lock = queueWrite(key); locks.push(lock); await lock.wait; }
      signal?.throwIfAborted();
      const again = await previewRename({ ...args, createParents: false });
      if (again.type !== preview.type || again.previousHash !== preview.previousHash) fail('path_changed', 'Rename source changed');
      const source = await resolve(args.from, { directory }), target = await resolve(args.to, { allowMissing: true });
      if (target.exists) fail('rename_conflict', `${args.to} already exists`);
      await fs.rename(source.path, target.path);
      const moved = await fs.lstat(target.path);
      if (moved.isSymbolicLink() || !inside(await root(), await fs.realpath(target.path))) fail('path_changed', 'Rename destination is not a plain path inside the workspace');
      return { ok: true, receipt: { op: 'rename', type: preview.type, from: preview.from, to: preview.to, previousHash: preview.previousHash, verified: true } };
    } finally { for (const lock of locks.reverse()) lock.release(); }
  }
  async function write(args, {signal,beforeDispatch,lease} = {}) {
    if(lease!==undefined){
      const record=lease&&typeof lease==='object'?writeLeases.get(lease):null;
      if(!record?.active||!record.accepting)fail('invalid_write_lease','An original active write lease is required');
      const operation=(async()=>{
        signal?.throwIfAborted();const key=await canonicalWriteKey(args.path);
        if(record.root!==await root()||record.targets.get(key)!==await identity(args.path))fail('invalid_write_lease','Write target is not covered by this lease');
        if(!record.active)fail('invalid_write_lease','The write lease expired before dispatch');
        return writeOwned(args,{signal,beforeDispatch:()=>{if(!record.active)fail('invalid_write_lease','The write lease expired before dispatch');beforeDispatch?.();}});
      })();
      record.operations.add(operation);operation.then(()=>record.operations.delete(operation),()=>record.operations.delete(operation));
      return operation;
    }
    signal?.throwIfAborted();
    if(args.createParents===true){const parts=allowedRelative(args.path);if(parts.length>1)await mkdir(parts.slice(0,-1).join('/'),{signal});}
    const key=await canonicalWriteKey(args.path,{allowMissing:true}),lock=queueWrite(key);await lock.wait;
    try { signal?.throwIfAborted();return await writeOwned(args,{signal,beforeDispatch}); }
    finally {lock.release();}
  }
  async function writeOwned(args,{signal,beforeDispatch}) {
    const preview = await previewWrite(args);
    const target = await resolve(args.path, { allowMissing: true });
    const flags = constants.O_WRONLY | (constants.O_NOFOLLOW || 0) | (args.createOnly ? constants.O_CREAT | constants.O_EXCL : args.overwrite === true ? constants.O_CREAT : 0);
    const handle = await fs.open(target.path, flags, 0o600);
    try {
      const opened = await handle.stat();
      const checked = await resolve(args.path);
      if (opened.dev !== checked.stat.dev || opened.ino !== checked.stat.ino || !inside(await root(), await fs.realpath(target.path))) fail('path_changed', 'Write target changed');
      if (args.expectedHash && (await read(args.path)).sha256 !== args.expectedHash) fail('write_conflict', 'File changed since approval');
      signal?.throwIfAborted();
      beforeDispatch?.();
      await handle.writeFile(args.content, 'utf8');
      await handle.truncate(Buffer.byteLength(args.content));
      await handle.sync();
      return { path: preview.path, sha256: preview.newHash, bytes: preview.bytes };
    } finally { await handle.close(); }
  }
  async function list(input = '.', maxEntries = 100) {
    const target = await resolve(input, { directory: true });
    const entries = await fs.readdir(target.path, { withFileTypes: true });
    const results = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = target.relative === '.' ? entry.name : `${target.relative}/${entry.name}`;
      try { allowedRelative(relative); } catch { continue; }
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) continue;
      results.push({ path: relative, type: entry.isDirectory() ? 'directory' : 'file' });
      if (results.length >= maxEntries) break;
    }
    return { entries: results, truncated: entries.length > results.length };
  }
  async function search({ query, path: input = '.', maxResults = 30 }, signal) {
    const queue = [input]; const matches = []; let filesScanned = 0, entriesScanned = 0, bytesScanned = 0;
    while (queue.length && filesScanned < 100 && entriesScanned < 2000 && bytesScanned < 2 * 1024 * 1024 && matches.length < maxResults) {
      signal?.throwIfAborted();
      const dir = queue.shift();
      const listing = await list(dir, 200);
      for (const entry of listing.entries) {
        signal?.throwIfAborted();
        entriesScanned++;
        if (entry.type === 'directory') { if (queue.length < 100 && !/(?:^|\/)(?:node_modules|dist|build|\.venv)$/.test(entry.path)) queue.push(entry.path); continue; }
        if (filesScanned >= 100 || entriesScanned >= 2000 || bytesScanned >= 2 * 1024 * 1024) break;
        let file;
        try { file = await read(entry.path); } catch { continue; }
        filesScanned++; bytesScanned += file.bytes;
        for (const [index, line] of file.text.split(/\r\n|\n|\r/).entries()) {
          if (line.toLowerCase().includes(query.toLowerCase())) matches.push({ path: entry.path, line: index + 1, text: line.slice(0, 500) });
          if (matches.length >= maxResults) break;
        }
        if (matches.length >= maxResults) break;
      }
    }
    return { matches, filesScanned, bytesScanned, bounded: true };
  }
  return { root, resolve, identity,withWriteLocks,read,write,previewWrite,previewMkdir,mkdir,previewDelete,remove,previewRename,rename,list,search };
}
