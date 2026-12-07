import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fail, hash } from './schema.js';

const MAX_FILE_BYTES = 256 * 1024;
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
/** True when one path component names a secret file or folder (exact name/extension rules above). */
export function secretName(part) {
  const lower = String(part).toLowerCase();
  return deniedDirs.has(lower) || deniedNames.has(lower) || envFile.test(part) || sshKey.test(part) || secretData.test(part) || cloudKeyFile.test(part) || keyFile.test(part);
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
  const parts = input.split(/[\\/]/);
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || secretName(part) || device.test(part)) fail('path_denied', 'Path contains a forbidden component');
  }
  return parts;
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
          return { path: current, relative: parts.join('/'), exists: false, parentReal };
        }
        throw error;
      }
      if (stat.isSymbolicLink()) fail('path_denied', 'Symlinks and junctions are not allowed');
      if (i < parts.length - 1 && !stat.isDirectory()) fail('path_denied', 'Path parent is not a directory');
      const real = await fs.realpath(current);
      if (!inside(base, real)) fail('path_denied', 'Path resolves outside workspace');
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
  async function previewWrite(args) {
    if (typeof args.content!=='string'||!args.content.isWellFormed()||args.content.includes('\0')) fail('invalid_text','Workspace content must be well-formed UTF-8 text without NUL');
    if ((args.createOnly === true) === Boolean(args.expectedHash)) fail('write_precondition', 'Supply exactly one of createOnly:true or expectedHash');
    if (Buffer.byteLength(args.content, 'utf8') > MAX_FILE_BYTES) fail('file_too_large', 'Write exceeds file size limit');
    if (secretContent(args.path, args.content)) fail('path_denied', 'Package-manager config with credentials cannot be written');
    const parts = allowedRelative(args.path);
    let createsDirectories = [];
    if (args.createParents === true && parts.length > 1) createsDirectories = (await previewMkdir(parts.slice(0, -1).join('/'))).creates;
    const target = createsDirectories.length ? { relative: parts.join('/'), exists: false } : await resolve(args.path, { allowMissing: true });
    let previousHash = null, previousLines = null;
    if (args.createOnly && target.exists) fail('write_conflict', 'createOnly target already exists');
    if (args.expectedHash) {
      if (!target.exists) fail('write_conflict', 'Expected existing file is missing');
      const previous = await read(args.path);
      previousHash = previous.sha256; previousLines = previous.text.split(/\r\n|\n|\r/).length;
      if (previousHash !== args.expectedHash) fail('write_conflict', 'File hash does not match expectedHash');
    }
    const bytes = Buffer.byteLength(args.content), lines = args.content.split(/\r\n|\n|\r/).length;
    // plain language first: the hashes stay for the exact check, the person reads the summary (gauntlet r2 #9: approvals showed only hashes)
    const summary = (args.createOnly ? `Create new file ${target.relative} (${bytes} bytes, ${lines} lines)` : `Replace ${target.relative} (${previousLines} lines → ${lines} lines, ${bytes} bytes)`)
      + (createsDirectories.length ? `, first creating folder${createsDirectories.length > 1 ? 's' : ''} ${createsDirectories.join(', ')}` : '');
    return { kind: 'workspace_write', summary, path: target.relative, createOnly: args.createOnly === true, ...(createsDirectories.length ? { createsDirectories } : {}), previousHash, newHash: hash(args.content), bytes, content: args.content.slice(0, 12000), previewTruncated: args.content.length > 12000 };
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
      if (!stat) { creates.push(parts.slice(0, i + 1).join('/')); continue; }
      if (stat.isSymbolicLink()) fail('path_denied', 'Symlinks and junctions are not allowed');
      if (!stat.isDirectory()) fail('path_denied', `${parts.slice(0, i + 1).join('/')} exists and is not a folder`);
      if (!inside(base, await fs.realpath(current))) fail('path_denied', 'Path resolves outside workspace');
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
        try { await fs.mkdir(current); created.push(parts.slice(0, i + 1).join('/')); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        stat = await fs.lstat(current);
      }
      if (stat.isSymbolicLink()) fail('path_denied', 'Symlinks and junctions are not allowed');
      if (!stat.isDirectory()) fail('path_denied', `${parts.slice(0, i + 1).join('/')} exists and is not a folder`);
      if (!inside(base, await fs.realpath(current))) fail('path_denied', 'Path resolves outside workspace');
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
    const flags = constants.O_WRONLY | (constants.O_NOFOLLOW || 0) | (args.createOnly ? constants.O_CREAT | constants.O_EXCL : 0);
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
