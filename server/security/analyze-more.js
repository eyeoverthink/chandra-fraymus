// Round 19 (gauntlet r19-sec): what the JavaScript engine in analyze.js does not read.
//  - IaC and config: Terraform, Dockerfile, compose / Kubernetes YAML, GitHub Actions, JSON, .npmrc, .env-like files:
//    secrets (analyzeConfig), public storage and databases, open ingress, unencrypted storage, privileged containers,
//    unpinned images, Actions expression injection, and TLS facts (verification off, TLS disabled, http:// endpoints).
//  - A first, modest rule set for Python, Go and Java: SQL built by formatting or concatenation, shells with input,
//    eval / pickle / yaml.load, weak hashes, TLS verification off, and hard-coded secrets. Line-level taint: a value is
//    request input when its expression names a request source or a variable assigned from one earlier in the file.
//  - Server-side templates (.ejs, .hbs): unescaped output.
//  - Known-format secrets in any other text file, and in git history (bounded `git log -p`, offline).
// Read-only, no network. Findings are leads, not proof.
import { spawnSync } from 'node:child_process';
import { analyzeConfig, knownKeys, redact, scanSecretsInText, LOCAL_HOST, PHI_WORDS } from './analyze.js';
import { lineIndex } from './lexer.js';

const at = (ruleId, line, message, extra = {}) => ({ ruleId, line, col: 1, message, snippet: '', ...extra });
const withSnippets = (lines, list) => list.map(f => (f.snippet ? f : { ...f, snippet: String(lines[f.line - 1] || '').trim().slice(0, 200) }));

// ---------- TLS facts in config ----------
function tlsConfig(lines, out) {
  lines.forEach((line, i) => {
    if (/^\s*(?:#|\/\/)/.test(line)) return;
    if (/\bNODE_TLS_REJECT_UNAUTHORIZED\s*[:=]\s*['"]?0\b/.test(line)) out.push(at('tls/verification-disabled', i + 1, 'NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks for every TLS connection the process makes: data in transit can be read or changed by anyone in the network path (164.312(e)(1)).'));
    else if (/\b(?:rejectUnauthorized|strict-ssl|strictSSL|ssl[_-]?verify|verify[_-]?ssl|tls[_-]?verify|insecure[_-]?skip[_-]?verify|InsecureSkipVerify|tls[_-]?skip[_-]?verify|sslVerify)['"]?\s*[:=]\s*['"]?(?:false|0|no)\b/i.test(line) && !/skip/i.test(line.match(/[\w-]+(?=['"]?\s*[:=])/)?.[0] || '')) out.push(at('tls/verification-disabled', i + 1, 'TLS certificate verification is turned off in this setting: anyone in the network path can read or change the data (164.312(e)(1)).'));
    else if (/\b(?:insecure[_-]?skip[_-]?verify|InsecureSkipVerify|tls[_-]?skip[_-]?verify|skip[_-]?tls[_-]?verify)['"]?\s*[:=]\s*['"]?(?:true|1|yes)\b/i.test(line)) out.push(at('tls/verification-disabled', i + 1, 'TLS certificate verification is skipped in this setting (164.312(e)(1)).'));
    if (/\bsslmode\s*=\s*disable\b|\bssl\s*=\s*false\b(?=[^\n]*(?:postgres|mysql|jdbc|mongodb))|\buseSSL=false\b|\bencrypt=false\b/i.test(line)) out.push(at('tls/disabled', i + 1, 'A database connection has TLS turned off (sslmode=disable / useSSL=false / encrypt=false): records cross the network in plain text (164.312(e)(1)).'));
    const h = line.match(/(?:url|uri|endpoint|host|base|api|server|webhook|callback|gateway|href)[\w-]*['"]?\s*[:=]\s*['"]?http:\/\/([^\s'"/:?#]+)([^\s'"]*)/i);
    if (h && !LOCAL_HOST.test(h[1])) { const phi = PHI_WORDS.test(line); out.push(at('tls/plaintext-http', i + 1, `An endpoint is configured as http://${h[1]} without TLS${phi ? ', on what looks like a patient-data service' : ''}: anyone in the network path can read or change the traffic (164.312(e)(1)).`, phi ? { severity: 'high' } : {})); }
  });
}

// ---------- IaC ----------
function terraform(lines, out) {
  let block = []; // stack of block names
  lines.forEach((line, i) => {
    const t = line.replace(/#.*$/, '').replace(/\/\/.*$/, '');
    const open = t.match(/^\s*([A-Za-z_][\w-]*)(?:\s+"[^"]*")*\s*(?:=\s*)?\{\s*$/); if (open) block.push(open[1]);
    if (/\bacl\s*=\s*"(?:public-read|public-read-write|authenticated-read)"/.test(t)) out.push(at('iac/public-storage', i + 1, 'A storage bucket is given a public ACL: anyone on the internet can list or read what it holds (164.312(a)(1)).'));
    if (/\b(?:block_public_acls|block_public_policy|ignore_public_acls|restrict_public_buckets)\s*=\s*false\b/.test(t)) out.push(at('iac/public-storage', i + 1, 'A public-access block on a bucket is turned off.', { severity: 'medium' }));
    if (/\bpublicly_accessible\s*=\s*true\b/.test(t)) out.push(at('iac/public-database', i + 1, 'A database instance is publicly accessible from the internet (164.312(a)(1)).'));
    if (/\b(?:storage_encrypted|encrypted|encryption_enabled|kms_encrypted)\s*=\s*false\b/.test(t)) out.push(at('iac/unencrypted-storage', i + 1, 'Storage is created without encryption at rest (164.312(a)(2)(iv) encryption and decryption).'));
    if (/(?:"0\.0\.0\.0\/0"|"::\/0")/.test(t) && (block.includes('ingress') || /ingress/.test(lines.slice(Math.max(0, i - 8), i + 1).join('\n')) && !/egress/.test(lines.slice(Math.max(0, i - 3), i + 1).join('\n')))) out.push(at('iac/open-ingress', i + 1, 'An ingress rule admits the whole internet (0.0.0.0/0): restrict it to known addresses (164.312(a)(1), (e)(1)).'));
    const closes = (t.match(/\}/g) || []).length - (t.match(/\{/g) || []).length + (open ? 1 : 0);
    for (let k = 0; k < closes; k++) block.pop();
  });
}
function dockerfile(lines, out) {
  const stages = new Set();
  lines.forEach((line, i) => {
    const f = line.match(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i);
    if (f) {
      const img = f[1];
      if (f[2]) stages.add(f[2].toLowerCase());
      if (!/^scratch$/i.test(img) && !stages.has(img.toLowerCase()) && !img.includes('@sha256:') && !img.includes('$') && (/:latest$/i.test(img) || !/:[^/]+$/.test(img))) out.push(at('iac/unpinned-image', i + 1, `The base image ${img} is not pinned to a version (or is :latest): builds can silently pick up a different, possibly compromised image.`));
    }
    // ENV A=1 B=2 / ENV KEY value: secret names with literal values (analyzeConfig handles one pair per line)
    const env = line.match(/^\s*(?:ENV|ARG)\s+(.+)$/i);
    if (env && /=/.test(env[1])) for (const pair of env[1].matchAll(/([A-Za-z_][\w]*)=("[^"]*"|'[^']*'|\S+)/g)) {
      const v = pair[2].replace(/^["']|["']$/g, '');
      if (/(?:secret|passw|token|api[_-]?key|private[_-]?key|credential)/i.test(pair[1]) && v.length >= 6 && !/^\$/.test(v) && !knownKeys(v).length) out.push(at('config/hardcoded-credential', i + 1, `The image bakes in a literal value for "${pair[1]}": everyone who can pull the image can read it.`, { snippet: `${pair[1]}=${v.slice(0, 2)}***` }));
    }
  });
}
function containerYaml(lines, out, rel) {
  lines.forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    if (/^\s*privileged\s*:\s*true\b/.test(line)) out.push(at('iac/privileged-container', i + 1, 'A container runs privileged: it has full access to the host, so a compromise of the app is a compromise of the machine.'));
    if (/^\s*allowPrivilegeEscalation\s*:\s*true\b/.test(line)) out.push(at('iac/privileged-container', i + 1, 'A container allows privilege escalation.', { severity: 'medium' }));
    if (/^\s*(?:hostNetwork|hostPID|hostIPC)\s*:\s*true\b/.test(line)) out.push(at('iac/privileged-container', i + 1, 'A pod shares the host network or process namespace.', { severity: 'medium' }));
    const im = line.match(/^\s*(?:-\s*)?image\s*:\s*['"]?([^\s'"#]+)/);
    if (im && !im[1].includes('$') && !im[1].includes('@sha256:') && (/:latest$/i.test(im[1]) || !/:[^/]+$/.test(im[1]))) out.push(at('iac/unpinned-image', i + 1, `The image ${im[1]} is not pinned to a version (or is :latest).`));
    // Kubernetes env shape: - name: DB_PASSWORD  /  value: "literal"
    const nm = line.match(/^\s*-\s*name\s*:\s*['"]?([A-Za-z_][\w.-]*)['"]?\s*$/);
    if (nm && /(?:secret|passw|token|api[_-]?key|private[_-]?key|credential)/i.test(nm[1])) {
      for (let k = i + 1; k <= Math.min(lines.length - 1, i + 3); k++) {
        const v = lines[k].match(/^\s*value\s*:\s*(?:'([^']*)'|"([^"]*)"|([^\s#]+))/);
        if (v) { const val = v[1] ?? v[2] ?? v[3] ?? ''; if (val.length >= 4 && !/^\$|^\{\{/.test(val) && !knownKeys(val).length) out.push(at('config/hardcoded-credential', k + 1, `Literal value for the secret-named variable "${nm[1]}" in a manifest: use a Secret reference (valueFrom.secretKeyRef).`, { snippet: `${nm[1]}: ${val.slice(0, 2)}***` })); break; }
        if (/^\s*valueFrom\s*:/.test(lines[k]) || /^\s*-\s*name\s*:/.test(lines[k])) break;
      }
    }
  });
  if (/(?:^|\/)\.github\/workflows\//.test(rel)) actions(lines, out);
}
// GitHub Actions: attacker-controlled event text inside a shell step is script injection (GHSL "pwn request" class)
const ACTIONS_TAINT = /\$\{\{\s*(?:github\.event\.(?:issue|pull_request|comment|review|review_comment|discussion|head_commit|commits|pages|workflow_run)\b[\w.[\]*]*\.(?:title|body|head_ref|ref|label|message|name|email|default_branch|page_name)|github\.head_ref)\s*\}\}/;
function actions(lines, out) {
  let inRun = -1, runIndent = 0;
  const prt = lines.some(l => /\bpull_request_target\b/.test(l));
  lines.forEach((line, i) => {
    const ind = line.match(/^\s*/)[0].length;
    const run = line.match(/^(\s*)(?:-\s*)?run\s*:\s*(.*)$/);
    if (run) { inRun = i; runIndent = ind; if (ACTIONS_TAINT.test(run[2])) out.push(at('iac/actions-expression-injection', i + 1, 'A workflow step puts attacker-controlled event text (a PR title, an issue body, a branch name) straight into a shell command: anyone who opens a PR can run commands with the workflow\'s secrets. Pass it through an env variable instead.')); return; }
    if (inRun >= 0 && line.trim() && ind > runIndent) { if (ACTIONS_TAINT.test(line)) out.push(at('iac/actions-expression-injection', i + 1, 'Attacker-controlled event text inside a multi-line run: script (shell injection with the workflow\'s secrets).')); return; }
    if (line.trim() && ind <= runIndent) inRun = -1;
    if (prt && /\bref\s*:\s*\$\{\{\s*github\.event\.pull_request\.head\.(?:sha|ref)\s*\}\}/.test(line)) out.push(at('iac/actions-untrusted-checkout', i + 1, 'A pull_request_target workflow checks out the pull request\'s own code: it then runs untrusted code with write permissions and secrets.', { severity: 'medium' }));
  });
}

/** Config / IaC file: secrets (analyzeConfig) + the IaC rules for its type + TLS facts. */
export function analyzeConfigFile(rel, text) {
  const lines = text.split('\n');
  const base = rel.split('/').pop();
  const out = [];
  if (/\.(?:tf|tfvars|hcl)$/i.test(base)) terraform(lines, out);
  if (/^(?:Dockerfile|Containerfile)(?:\..+)?$|\.dockerfile$/i.test(base)) dockerfile(lines, out);
  if (/\.ya?ml$/i.test(base)) containerYaml(lines, out, rel);
  tlsConfig(lines, out);
  return withSnippets(lines, [...analyzeConfig(rel, text), ...out]);
}

// ---------- Python / Go / Java ----------
export const POLY_LANG = { '.py': 'python', '.go': 'go', '.java': 'java' };
const PFX = { python: 'py', go: 'go', java: 'java' };
const SOURCES = {
  python: /\brequest\.(?:args|form|values|json|data|files|cookies|headers|get_json|GET|POST|body|query_params|path_params|match_info|META|query)\b|\binput\s*\(|\bsys\.argv\b|\bself\.request\.(?:GET|POST|body|arguments)\b|\bself\.get_argument\s*\(|\bevent\s*\[\s*['"](?:body|queryStringParameters|pathParameters|headers)['"]\s*\]/,
  go: /\br\.(?:URL\.Query\(\)|FormValue|PostFormValue|Form\b|PostForm\b|Header\.Get|URL\.Path|URL\.RawQuery|Body\b|Cookie\s*\()|\bmux\.Vars\s*\(|\bc\.(?:Query|Param|PostForm|GetHeader|DefaultQuery|FormValue|QueryParam|Bind\w*)\s*\(|\bctx\.(?:Query|Param|FormValue|Params)\s*\(|\bos\.Args\b/,
  java: /\b(?:req|request|httpRequest|servletRequest)\.get(?:Parameter|ParameterValues|ParameterMap|Header|Headers|QueryString|InputStream|Reader|PathInfo|RequestURI|Cookies)\s*\(/,
};
const SQL_KW = /\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|DROP\s+TABLE|WHERE|UNION)\b/i;

/** Logical statements with their first line: brackets and strings are followed across lines. */
function statements(text, lang) {
  const out = []; let cur = '', start = 1, line = 1, depth = 0, q = null, triple = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (!cur.trim()) start = line;
    if (q) {
      cur += c;
      if (c === '\\') { cur += text[i + 1] || ''; i++; continue; }
      if (triple ? text.startsWith(q.repeat(3), i) : c === q) { if (triple) { cur += q + q; i += 2; } q = null; triple = false; }
      if (c === '\n') line++;
      continue;
    }
    if (lang === 'python' && c === '#') { while (i < text.length && text[i] !== '\n') i++; i--; continue; }
    if (lang !== 'python' && c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; i--; continue; }
    if (lang !== 'python' && c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); const chunk = text.slice(i, e < 0 ? text.length : e + 2); line += (chunk.match(/\n/g) || []).length; i = e < 0 ? text.length : e + 1; continue; }
    if (c === '"' || c === "'" || (c === '`' && lang === 'go')) { q = c; triple = lang === 'python' && text.startsWith(c.repeat(3), i); cur += triple ? c.repeat(3) : c; if (triple) i += 2; continue; }
    // Go/Java blocks are not one statement: only ( and [ join lines there; Python dict literals { } do join
    const opens = lang === 'python' ? '([{' : '([', closes = lang === 'python' ? ')]}' : ')]';
    if (opens.includes(c)) depth++; else if (closes.includes(c)) depth = Math.max(0, depth - 1);
    if (lang !== 'python' && (c === '{' || c === '}') && depth === 0) { cur += c; if (cur.trim()) out.push({ text: cur, line: start }); cur = ''; continue; }
    if (c === '\n') {
      line++;
      if (depth === 0 && !/\\\s*$/.test(cur)) { if (cur.trim()) out.push({ text: cur, line: start }); cur = ''; continue; }
      cur += ' '; continue;
    }
    if (c === ';' && depth === 0 && lang !== 'python') { if (cur.trim()) out.push({ text: cur, line: start }); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push({ text: cur, line: start });
  return out;
}
// a string literal of any quote kind (inner quotes of the other kind allowed)
const STR = '(?:"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`[^`]*`)';
const F_STR = /\b[fF][rR]?(?:"(?:\\.|[^"\\\n])*\{[^}]+\}(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*\{[^}]+\}(?:\\.|[^'\\\n])*')/;
const PCT_FMT = /(?:"[^"\n]*%[sdrf][^"\n]*"|'[^'\n]*%[sdrf][^'\n]*')\s*%\s*[\w([]/;
const DOT_FMT = new RegExp(`${STR}\\s*\\.\\s*format\\s*\\(`);
const SPRINTF = /\b(?:fmt\.Sprintf|String\.format|MessageFormat\.format)\s*\(\s*(?:"[^"\n]*(?:%[sdvq]|\{\d*\})|`[^`]*(?:%[sdvq]))/;
const CONCAT = new RegExp(`${STR}\\s*\\+\\s*[A-Za-z_(]|[\\w)\\]]\\s*\\+\\s*${STR}`);
/** Does the expression build a string from non-constant parts (f-string, %, .format, +, Sprintf, String.format)? */
function stringBuilt(expr, lang) {
  if (lang === 'python' && (F_STR.test(expr) || PCT_FMT.test(expr))) return true;
  return DOT_FMT.test(expr) || SPRINTF.test(expr) || CONCAT.test(expr);
}
function firstArg(text, open) {
  let d = 0, q = null;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '\\') { i++; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if ('([{'.includes(c)) d++; else if (')]}'.includes(c)) { if (d === 0) return text.slice(open + 1, i); d--; } else if (c === ',' && d === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}
function allArgs(text, open) {
  let d = 0, q = null, s = open + 1; const out = [];
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '\\') { i++; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if ('([{'.includes(c)) d++; else if (')]}'.includes(c)) { if (d === 0) { out.push(text.slice(s, i)); return out; } d--; } else if (c === ',' && d === 0) { out.push(text.slice(s, i)); s = i + 1; }
  }
  return out;
}
const isLiteral = (a) => /^\s*(?:[rbuf]?(['"])(?:\\.|(?!\1).)*\1|`[^`]*`|\d+|None|nil|null|true|false|True|False)\s*$/.test(a) && !/^\s*f['"][^'"]*\{/.test(a);

export function analyzePoly(rel, text, lang) {
  const out = [];
  const p = PFX[lang];
  const src = SOURCES[lang];
  const sts = statements(text, lang);
  // tainted names: assigned from a request source (or from another tainted name); Java/Spring annotated parameters
  const tainted = new Set();
  if (lang === 'java') for (const m of text.matchAll(/@(?:RequestParam|PathVariable|RequestBody|RequestHeader|CookieValue|QueryParam|PathParam|FormParam)\b(?:\([^)]*\))?\s+(?:final\s+)?[\w<>[\],.? ]+?\s+([A-Za-z_]\w*)\s*[,)]/g)) tainted.add(m[1]);
  if (lang === 'python') for (const m of text.matchAll(/def\s+\w+\s*\(([^)]*)\)/g)) for (const a of m[1].split(',')) { const n = a.trim().split(/[:=]/)[0].trim(); if (/^(?:request|req)$/.test(n)) { /* the request object itself */ } }
  const assignRe = lang === 'python' ? /^\s*([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?::[^=]+)?=(?!=)\s*([\s\S]+)$/ : lang === 'go' ? /^\s*(?:var\s+)?([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?:[\w.*[\]]+\s*)?:?=(?!=)\s*([\s\S]+)$/ : /^\s*(?:final\s+)?(?:[\w<>[\],.? ]+?\s+)?([A-Za-z_]\w*)\s*=(?!=)\s*([\s\S]+)$/;
  const names = (s) => [...tainted].some(n => new RegExp(`(?<![\\w.])${n}(?![\\w])`).test(s));
  const isT = (s) => src.test(s) || names(s);
  const built = new Map(); // variable -> statement text, for SQL built in a variable and executed later
  for (let r = 0; r < 3; r++) for (const st of sts) { const m = st.text.match(assignRe); if (m && isT(m[2])) for (const n of m[1].split(',')) tainted.add(n.trim()); }
  for (const st of sts) { const m = st.text.match(assignRe); if (m && SQL_KW.test(m[2]) && stringBuilt(m[2], lang)) for (const n of m[1].split(',')) built.set(n.trim(), m[2]); }
  const sqlCall = lang === 'python' ? /\.(?:execute|executemany|executescript|raw|extra|read_sql|read_sql_query)\s*\(|\b(?:text|read_sql)\s*\(/g
    : lang === 'go' ? /\.(?:Query|QueryRow|Exec|QueryContext|QueryRowContext|ExecContext|Raw|Prepare|PrepareContext|Select|Get)\s*\(/g
      : /\.(?:executeQuery|executeUpdate|executeLargeUpdate|execute|addBatch|prepareStatement|prepareCall|createQuery|createNativeQuery|createSQLQuery|queryForList|queryForObject|queryForMap|query|update|batchUpdate)\s*\(/g;
  for (const st of sts) {
    const t = st.text;
    // SQL
    sqlCall.lastIndex = 0; let m;
    while ((m = sqlCall.exec(t))) {
      const args = allArgs(t, m.index + m[0].length - 1);
      const a0 = (lang === 'go' && /Context$/.test(m[0].replace(/\s*\($/, '')) ? args[1] : args[0]) || '';
      const viaVar = /^\s*[A-Za-z_]\w*\s*$/.test(a0) ? built.get(a0.trim()) : null;
      const expr = viaVar ?? a0;
      if (!(stringBuilt(expr, lang) && SQL_KW.test(expr))) continue;
      const hot = isT(expr);
      out.push(at(`${p}/sql-injection`, st.line, hot ? 'Request input reaches a SQL string built by formatting or concatenation.' : 'A SQL string is built by formatting or concatenation; confirm every part is constant, or use bound parameters.', hot ? {} : { severity: 'medium' }));
      break;
    }
    // shells and processes
    if (lang === 'python') {
      const sp = t.match(/\bsubprocess\.(?:run|call|check_output|check_call|Popen|getoutput|getstatusoutput)\s*\(/);
      if (sp) {
        const a0 = firstArg(t, sp.index + sp[0].length - 1);
        const shell = /shell\s*=\s*True/.test(t) || /getoutput|getstatusoutput/.test(sp[0]);
        if (shell && !isLiteral(a0)) out.push(at(`${p}/command-injection`, st.line, isT(a0) ? 'Request input reaches a shell command (shell=True).' : 'A shell command (shell=True) is built from non-constant parts; confirm every part is constant or allow-listed.', isT(a0) ? {} : { severity: 'medium' }));
      }
      const os = t.match(/\b(?:os\.(?:system|popen|popen2|popen3)|commands\.getoutput)\s*\(/);
      if (os) { const a0 = firstArg(t, os.index + os[0].length - 1); if (!isLiteral(a0)) out.push(at(`${p}/command-injection`, st.line, isT(a0) ? 'Request input reaches os.system / os.popen (a shell).' : 'os.system / os.popen runs a shell command built from non-constant parts.', isT(a0) ? {} : { severity: 'medium' })); }
      const ev = t.match(/(?<![\w.])(?:eval|exec)\s*\(/);
      if (ev) { const a0 = firstArg(t, ev.index + ev[0].length - 1); if (!isLiteral(a0)) out.push(at(isT(a0) ? `${p}/code-injection` : `${p}/unsafe-eval`, st.line, isT(a0) ? 'Request input is evaluated as Python code.' : 'eval/exec with a non-constant argument.')); }
      const de = t.match(/\b(?:c?[Pp]ickle\.loads?|marshal\.loads?|shelve\.open|jsonpickle\.decode|dill\.loads?|yaml\.unsafe_load|yaml\.load(?![^)]*Loader\s*=\s*(?:yaml\.)?C?(?:Safe|Base)Loader))\s*\(/);
      if (de) { const a0 = firstArg(t, de.index + de[0].length - 1); out.push(at(`${p}/unsafe-deserialization`, st.line, `${de[0].replace(/\s*\($/, '')} turns bytes into live Python objects: data from outside can run code.`, isT(a0) ? {} : { severity: 'medium' })); }
      const wh = t.match(/\bhashlib\.(?:md5|sha1)\s*\(|\bhashlib\.new\s*\(\s*['"](?:md5|sha1)['"]/i);
      if (wh) out.push(weakHash(p, st.line, t));
      if (/\bverify\s*=\s*False\b|\bssl\._create_unverified_context\b|\bCERT_NONE\b|\bcheck_hostname\s*=\s*False\b/.test(t)) out.push(at('tls/verification-disabled', st.line, 'TLS certificate verification is turned off (verify=False / CERT_NONE): anyone in the network path can read or change the data (164.312(e)(1)).'));
    } else if (lang === 'go') {
      const ec = t.match(/\bexec\.Command(?:Context)?\s*\(/);
      if (ec) {
        const args = allArgs(t, ec.index + ec[0].length - 1).slice(/Context/.test(ec[0]) ? 1 : 0);
        const shell = args[0] && /^\s*"(?:sh|bash|zsh|cmd(?:\.exe)?|powershell(?:\.exe)?|\/bin\/(?:ba)?sh)"\s*$/.test(args[0]) && args[1] && /^\s*"(?:-c|\/c|-Command)"\s*$/.test(args[1]);
        const rest = shell ? args.slice(2) : args.slice(0, 1);
        const hot = rest.some(isT);
        if (rest.some(a => !isLiteral(a)) && (shell || hot)) out.push(at(`${p}/command-injection`, st.line, hot ? `Request input reaches ${shell ? 'a shell (sh -c)' : 'the program name of exec.Command'}.` : 'exec.Command runs a shell (sh -c) with a non-constant command.', hot ? {} : { severity: 'medium' }));
      }
      if (/\b(?:md5|sha1)\.(?:New|Sum)\s*\(/.test(t)) out.push(weakHash(p, st.line, t));
      if (/\bInsecureSkipVerify\s*:\s*true\b/.test(t)) out.push(at('tls/verification-disabled', st.line, 'InsecureSkipVerify: true turns off TLS certificate checks (164.312(e)(1)).'));
    } else {
      const ex = t.match(/\bRuntime\.getRuntime\(\)\.exec\s*\(|\bnew\s+ProcessBuilder\s*\(/);
      if (ex) { const a0 = firstArg(t, ex.index + ex[0].length - 1); if (!isLiteral(a0)) out.push(at(`${p}/command-injection`, st.line, isT(a0) ? 'Request input reaches Runtime.exec / ProcessBuilder.' : 'Runtime.exec / ProcessBuilder runs a command built from non-constant parts.', isT(a0) ? {} : { severity: 'medium' })); }
      if (/\bnew\s+(?:ObjectInputStream|XMLDecoder)\s*\(/.test(t)) out.push(at(`${p}/unsafe-deserialization`, st.line, 'Java deserialization (ObjectInputStream / XMLDecoder) turns bytes into live objects: data from outside can run code.', isT(t) ? {} : { severity: 'medium' }));
      if (/\bMessageDigest\.getInstance\s*\(\s*"(?:MD5|SHA-?1)"/i.test(t)) out.push(weakHash(p, st.line, t));
      if (/\bNoopHostnameVerifier\b|\bALLOW_ALL_HOSTNAME_VERIFIER\b|setHostnameVerifier\s*\(\s*\(\s*\w*\s*,\s*\w*\s*\)\s*->\s*true/.test(t)) out.push(at('tls/verification-disabled', st.line, 'TLS host name verification is turned off (164.312(e)(1)).'));
    }
  }
  // secrets: known formats and NAME = 'literal' (Python constants, Go/Java string fields)
  const li = lineIndex(text); const sec = [];
  scanSecretsInText(rel, text, li, sec, []);
  const lines = text.split('\n');
  return withSnippets(lines, [...out, ...sec]);
}
function weakHash(p, line, t) {
  const secret = /\b(?:pin|passw\w*|pwd|password|secret|token|otp|ssn|mrn|dob|patient|credential|card|cvv)\b/i.test(t.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' '));
  return at(`${p}/weak-hash`, line, secret ? 'MD5/SHA-1 hashes a secret, credential or patient value here; it is fast to brute-force.' : 'MD5/SHA-1 is a weak hash.', secret ? { severity: 'medium' } : {});
}

// ---------- server-side templates ----------
export function analyzeTemplate(rel, text) {
  const out = [];
  const li = lineIndex(text);
  const USER = /\b(?:req|request|query|params|body|input|search|q|user(?:Input|name)?|comment|message|name|title|text|html|content|note)\b/i;
  const pats = /\.ejs$/i.test(rel) ? [/<%-\s*([\s\S]*?)\s*-?%>/g] : [/\{\{\{\s*([^}]*?)\s*\}\}\}/g, /\{\{&\s*([^}]*?)\s*\}\}/g];
  for (const re of pats) for (const m of text.matchAll(re)) {
    const expr = m[1];
    if (/^(?:include|partial|>|block|yield|body\b)/.test(expr) || /^(['"`])[^'"`]*\1$/.test(expr)) continue;
    const hot = USER.test(expr);
    out.push({ ruleId: 'template/unescaped-output', line: li.lineOf(m.index), col: li.colOf(m.index), message: `The template prints ${expr.slice(0, 60)} without HTML escaping${hot ? ' and it looks like visitor input' : ''}: markup in it runs in the reader's browser. Use the escaping tag (<%= %> / {{ }}).`, snippet: text.slice(li.starts[li.lineOf(m.index) - 1], li.starts[li.lineOf(m.index)] ?? text.length).trim().slice(0, 200), ...(hot ? {} : { severity: 'medium' }) });
  }
  const sec = []; scanSecretsInText(rel, text, li, sec, []);
  return [...out, ...sec];
}

/** Any other text file: known-format secrets only (the file is still listed as not analysed for code issues). */
export function analyzeSecretsOnly(rel, text) {
  const out = [];
  text.split('\n').forEach((line, i) => { if (line.length > 4000) return; for (const k of knownKeys(line)) out.push({ ruleId: 'js/hardcoded-secret', line: i + 1, col: k.index + 1, message: `Looks like a ${k.label}.`, snippet: redact(line.trim()) }); });
  return out;
}

// ---------- git history ----------
/**
 * Known-format secrets in lines ADDED anywhere in the history of the repository that holds `root` (only paths under
 * root). Bounded: at most `maxCommits` commits, a time limit and an output cap; offline (`git log` reads the local
 * object store). A key still present in the working tree is left to the working-tree finding. Returns
 * { findings, ran, note, files }.
 */
const HISTORY_PICKAXE = 'AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_|glpat-|xox[baprs]-|hooks\\.slack\\.com/services|[sr]k_live_|sk-ant-|sk-[A-Za-z0-9]{32}|AIza[0-9A-Za-z_-]{35}|SG\\.[A-Za-z0-9_-]{16}|npm_[A-Za-z0-9]{30}|pypi-AgE|PRIVATE KEY|eyJ[A-Za-z0-9_-]{10,}\\.eyJ';
export function scanGitHistory(root, { maxCommits = 1000, timeoutMs = 20_000, currentText = () => null, maxBytes = 64 * 1024 * 1024 } = {}) {
  const git = (args, opts = {}) => spawnSync('git', ['-c', 'core.quotepath=off', '-c', 'color.ui=never', ...args], { cwd: root, encoding: 'utf8', timeout: opts.timeout ?? 10_000, maxBuffer: opts.maxBuffer ?? 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', LC_ALL: 'C' } });
  let top;
  try { const r = git(['rev-parse', '--show-prefix']); if (r.status !== 0) return { findings: [], ran: false, note: null, files: [] }; top = r.stdout.trim(); } catch { return { findings: [], ran: false, note: null, files: [] }; }
  const prefix = top.replace(/\\/g, '/');
  // two steps, so a big repository stays fast: git's pickaxe (-G, POSIX extended regex) finds the commits whose diffs
  // touch a known key shape, then only those commits are shown with their added lines
  const t0 = Date.now();
  const cand = git(['log', '--all', '--no-color', `--max-count=${maxCommits}`, '--format=%H', `-G${HISTORY_PICKAXE}`, '--', '.'], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  if (cand.error || cand.status !== 0) return { findings: [], ran: false, note: `git history: not read (${cand.error ? (cand.error.code || cand.error.message) : `git exit ${cand.status}`}${cand.error?.code === 'ETIMEDOUT' ? `, over ${timeoutMs} ms` : ''})`, files: [] };
  const shas = cand.stdout.split('\n').map(s => s.trim()).filter(s => /^[0-9a-f]{40}$/.test(s)).slice(0, 100);
  if (!shas.length) return { findings: [], ran: true, note: `git history: the ${maxCommits} most recent commits on all branches hold no known-format secret`, files: [] };
  const r = git(['show', '--no-color', '--no-ext-diff', '--no-renames', '--unified=0', '--format=commit %H %cs', ...shas, '--', '.'], { timeout: Math.max(1000, timeoutMs - (Date.now() - t0)), maxBuffer: maxBytes });
  if (r.error || r.status !== 0) return { findings: [], ran: false, note: `git history: not read (${r.error ? (r.error.code || r.error.message) : `git exit ${r.status}`})`, files: [] };
  const findings = []; const seen = new Set(); const files = new Set();
  let commit = null, date = null, file = null, newLine = 0;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('commit ')) { const p = line.split(' '); commit = p[1]; date = p[2]; continue; }
    if (line.startsWith('+++ ')) { const f = line.slice(4).replace(/^b\//, ''); file = f === '/dev/null' ? null : (prefix && f.startsWith(prefix) ? f.slice(prefix.length) : f); continue; }
    if (line.startsWith('@@')) { const h = line.match(/\+(\d+)/); newLine = h ? Number(h[1]) : 0; continue; }
    if (!file || !line.startsWith('+') || line.startsWith('+++')) { continue; }
    const added = line.slice(1);
    if (added.length <= 4000) for (const k of knownKeys(added)) {
      const key = `${file}\u0000${k.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const now = currentText(file);
      if (now && now.includes(k.value)) continue;                 // still in the working tree: that finding covers it
      files.add(file);
      findings.push({ ruleId: 'git/secret-in-history', line: newLine, col: k.index + 1, severity: 'high', file,
        message: `In history: a ${k.label} was committed in ${commit.slice(0, 7)} (${date}) and is still in the git history, though it is no longer in the working tree. Rotate it: removing it from the code does not revoke it, and every clone holds it.`,
        snippet: `${commit.slice(0, 7)} ${redact(added.trim())}` });
    }
    newLine++;
  }
  return { findings, ran: true, note: `git history: ${maxCommits} most recent commits on all branches read for known-format secrets${findings.length ? `; ${findings.length} secret(s) found only in history` : ''}`, files: [...files] };
}
