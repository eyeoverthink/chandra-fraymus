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
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeConfig, knownKeys, redact, scanSecretsInText, snippetAround, LOCAL_HOST, PHI_WORDS } from './analyze.js';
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
const WORLD = /"(?:0\.0\.0\.0\/0|::\/0)"/;
const tfDir = (rel) => (String(rel || '').includes('/') ? String(rel).slice(0, String(rel).lastIndexOf('/')) : '');
const tfStrip = (line) => line.replace(/(^|\s)(?:#|\/\/).*$/, '$1');
/**
 * Review r19 / round 20 (r20-sec finding 4): Terraform variables and locals whose value is the whole internet, so
 * `cidr_blocks = [var.admin_cidr]` or `source_ranges = local.anywhere` is judged with the value it resolves to.
 * Resolved within the module (the folder): entries are "<dir>|var.<name>" and "<dir>|local.<name>"; a .tfvars value
 * applies to every module ("*|var.<name>"). Block or one-line `variable "x" { default = ... }`, string or list
 * defaults (a list may span lines), and `locals { ... }` blocks. texts: [[rel, text]].
 */
export function terraformOpenVars(texts) {
  const open = new Set();
  for (const [rel, text] of texts) {
    const dir = tfDir(rel);
    if (/\.tfvars$/i.test(rel)) { for (const m of text.matchAll(/^\s*([A-Za-z_][\w-]*)\s*=\s*(.+)$/gm)) if (WORLD.test(m[2])) open.add(`*|var.${m[1]}`); continue; }
    if (!/\.(?:tf|hcl)$/i.test(rel)) continue;
    let cur = null, kind = null, depth = 0, listOf = null;
    for (const raw of text.split('\n')) {
      const line = tfStrip(raw);
      if (cur === null) {
        const v = line.match(/^\s*variable\s+"([^"]+)"\s*\{/);
        const l = !v && /^\s*locals\s*\{/.test(line);
        if (v || l) { cur = v ? v[1] : ''; kind = v ? 'var' : 'local'; depth = 0; listOf = null; }
      }
      if (cur !== null) {
        if (listOf) { if (WORLD.test(line)) open.add(listOf); if (/\]/.test(line)) listOf = null; }
        if (kind === 'var') {
          const d = line.search(/\bdefault\s*=/);
          if (d >= 0) { const rest = line.slice(d); if (WORLD.test(rest)) open.add(`${dir}|var.${cur}`); else if (/=\s*\[[^\]]*$/.test(rest)) listOf = `${dir}|var.${cur}`; }
        } else {
          for (const m of line.matchAll(/(?:^|[{\s,])([A-Za-z_][\w-]*)\s*=\s*(\[[^\]]*\]?|"[^"]*")/g)) {
            if (WORLD.test(m[2])) open.add(`${dir}|local.${m[1]}`);
            else if (m[2].startsWith('[') && !m[2].endsWith(']')) listOf = `${dir}|local.${m[1]}`;
          }
        }
        depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
        if (depth <= 0) cur = null;
      }
    }
  }
  return open;
}
/**
 * Round 21 (ruling 5): literal values of Terraform variables (defaults, every .tfvars value) and locals, so an exposure
 * field written as `publicly_accessible = var.db_public` is judged with what it resolves to. Keys: "<dir>|var.x",
 * "<dir>|local.x", and "*|var.x" (a list: one entry per .tfvars file that sets it). Values: { value, source }.
 */
const TF_LIT = String.raw`"[^"]*"|true|false|-?\d+(?:\.\d+)?`;
export function terraformVarValues(texts) {
  const vals = new Map();
  const put = (k, v) => { if (k.startsWith('*|')) { if (!vals.has(k)) vals.set(k, []); vals.get(k).push(v); } else vals.set(k, v); };
  const unq = (v) => v.replace(/^"|"$/g, '');
  for (const [rel, text] of texts) {
    const dir = tfDir(rel);
    if (/\.tfvars$/i.test(rel)) { for (const m of text.matchAll(new RegExp(`^\\s*([A-Za-z_][\\w-]*)\\s*=\\s*(${TF_LIT})\\s*(?:#.*)?\\r?$`, 'gm'))) put(`*|var.${m[1]}`, { value: unq(m[2]), source: rel }); continue; }
    if (!/\.(?:tf|hcl)$/i.test(rel)) continue;
    let cur = null, kind = null, depth = 0;
    for (const raw of text.split('\n')) {
      const line = tfStrip(raw);
      if (cur === null) {
        const v = line.match(/^\s*variable\s+"([^"]+)"\s*\{/);
        const l = !v && /^\s*locals\s*\{/.test(line);
        if (v || l) { cur = v ? v[1] : ''; kind = v ? 'var' : 'local'; depth = 0; }
      }
      if (cur !== null) {
        if (kind === 'var') { const d = line.match(new RegExp(`\\bdefault\\s*=\\s*(${TF_LIT})\\s*(?:$|[}#,])`)); if (d) put(`${dir}|var.${cur}`, { value: unq(d[1]), source: `${rel} (default)` }); }
        else for (const m of line.matchAll(new RegExp(`(?:^|[{\\s,])([A-Za-z_][\\w-]*)\\s*=\\s*(${TF_LIT})(?=\\s*(?:$|[,}#]))`, 'g'))) put(`${dir}|local.${m[1]}`, { value: unq(m[2]), source: `${rel} (locals)` });
        depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
        if (depth <= 0) cur = null;
      }
    }
  }
  return vals;
}
/** Candidate values of var.x / local.x seen from `dir`: .tfvars values win over the default; [] when unresolved. */
function tfCandidates(ref, vals, dir) {
  const [kind, name] = ref.split('.');
  if (kind === 'var') { const tv = vals.get(`*|var.${name}`); if (tv && tv.length) return tv; const d = vals.get(`${dir}|var.${name}`); return d ? [d] : []; }
  const l = vals.get(`${dir}|local.${name}`); return l ? [l] : [];
}
// exposure fields and the value that exposes: true for "public" switches, false for "encrypted / https only" switches
const TF_EXPOSE = { publicly_accessible: 'true', allow_nested_items_to_be_public: 'true', allow_blob_public_access: 'true', public_network_access_enabled: 'true',
  storage_encrypted: 'false', encrypted: 'false', encryption_enabled: 'false', kms_encrypted: 'false', block_public_acls: 'false', block_public_policy: 'false', ignore_public_acls: 'false', restrict_public_buckets: 'false',
  enable_https_traffic_only: 'false', https_traffic_only_enabled: 'false', ssl_enforcement_enabled: 'false', require_ssl: 'false', acl: /^(?:public-read|public-read-write|authenticated-read)$/, container_access_type: /^(?:blob|container)$/ };
/** var.x / local.x references in `t` whose value is the whole internet (in this module, or any .tfvars). */
function openRef(t, openVars, dir) {
  for (const m of t.matchAll(/\b(var|local)\.([A-Za-z_][\w-]*)/g)) {
    const k = `${m[1]}.${m[2]}`;
    if (openVars.has(`${dir}|${k}`) || (m[1] === 'var' && openVars.has(`*|${k}`)) || (m[1] === 'var' && openVars.has(m[2]))) return k;
  }
  return null;
}
/** Every block of a Terraform file: { name, labels, start, end, parent }. Strings (and their ${} braces) are skipped. */
function tfBlocks(lines) {
  const blocks = []; const stack = [];
  lines.forEach((raw, i) => {
    const t = tfStrip(raw); let from = 0;
    for (let k = 0; k < t.length; k++) {
      const ch = t[k];
      if (ch === '"') { k++; while (k < t.length && t[k] !== '"') { if (t[k] === '\\') k++; k++; } continue; }
      if (ch === '{') {
        const head = t.slice(from, k).replace(/=\s*$/, '').trim();
        const hm = head.match(/([A-Za-z_][\w-]*)((?:\s+"[^"]*")*)\s*$/);
        const b = { name: hm ? hm[1] : '', labels: hm ? [...hm[2].matchAll(/"([^"]*)"/g)].map(x => x[1]) : [], start: i, end: lines.length - 1, parent: stack[stack.length - 1] || null };
        blocks.push(b); stack.push(b); from = k + 1;
      } else if (ch === '}') { const b = stack.pop(); if (b) b.end = i; from = k + 1; }
    }
  });
  return blocks;
}
/** Attributes written directly in block b (not in its child blocks): name -> { value, line }. */
function tfAttrs(lines, blocks, b) {
  const out = {};
  const kids = blocks.filter(c => c.parent === b);
  for (let i = b.start; i <= b.end; i++) {
    const inKid = kids.some(c => i > c.start && i < c.end) || kids.some(c => c.start === i && c.end === i && i !== b.start);
    if (inKid) continue;
    let t = tfStrip(lines[i]);
    if (i === b.start) t = t.slice(t.indexOf('{') + 1);
    for (const k of kids) if (k.start === i && k.end > i) t = t.slice(0, t.indexOf('{', t.indexOf(k.name)));
    for (const m of t.matchAll(/([A-Za-z_][\w-]*)\s*=\s*("[^"]*"|\[[^\]]*\]?|[^\s}]+)/g)) if (!(m[1] in out)) out[m[1]] = { value: m[2], line: i };
  }
  return out;
}
const WEB_PORTS = new Set([80, 443]);
const unq = (v) => String(v || '').replace(/^"|"$/g, '');
/** True when every port named (numbers, "a-b" ranges) is a public web port; '*', 'all', -1 or nothing named is false. */
function onlyWebPorts(list) {
  if (!list.length) return false;
  for (const p0 of list) {
    const p = unq(p0).trim();
    const r = p.match(/^(\d+)\s*-\s*(\d+)$/);
    if (r) { const a = +r[1], b = +r[2]; for (let x = a; x <= b; x++) if (!WEB_PORTS.has(x)) return false; continue; }
    if (!/^\d+$/.test(p) || !WEB_PORTS.has(+p)) return false;
  }
  return true;
}
const listItems = (v) => [...String(v || '').matchAll(/"([^"]*)"|(-?\d+)/g)].map(m => m[1] ?? m[2]);

function terraform(lines, out, openVars = new Set(), rel = 'main.tf', varValues = null) {
  const dir = tfDir(rel);
  // round 21 (ruling 5): an exposure field set from a variable or local is judged with its resolved value, and the
  // finding says what it resolved to; one that cannot be resolved is listed as unresolved, never silently passed
  const subst = new Map(); const unresolved = [];
  lines.forEach((line, i) => {
    const m = tfStrip(line).match(/^(\s*)([A-Za-z_][\w-]*)(\s*=\s*)((?:var|local)\.[A-Za-z_][\w-]*)\s*$/);
    if (!m || !(m[2] in TF_EXPOSE)) return;
    const want = TF_EXPOSE[m[2]]; const exposes = (v) => (want instanceof RegExp ? want.test(v) : v === want);
    const cands = varValues ? tfCandidates(m[4], varValues, dir) : [];
    if (!cands.length) { unresolved.push({ line: i + 1, why: `${m[2]} = ${m[4]}: unresolved (no default, .tfvars or locals value the scanner can read), so this exposure setting was not assessed` }); return; }
    const pick = cands.find(c => exposes(c.value)) || cands[0];
    const lit = /^(?:true|false|-?\d+(?:\.\d+)?)$/.test(pick.value) ? pick.value : `"${pick.value}"`;
    subst.set(i, { text: `${m[1]}${m[2]}${m[3]}${lit}`, note: ` (${m[4]} resolves to ${pick.value}, from ${pick.source})` });
  });
  out.tfUnresolved = unresolved;
  const blocks = tfBlocks(lines);
  const innermost = new Array(lines.length).fill(null);
  for (const b of blocks) for (let i = b.start; i <= b.end; i++) if (!innermost[i] || innermost[i].start <= b.start) innermost[i] = b;
  const chainAt = (i) => { const c = []; for (let b = innermost[i]; b; b = b.parent) c.push(b); return c; };
  const resourceOf = (b) => { while (b && b.parent) b = b.parent; return b && b.name === 'resource' ? b : null; };
  const flagged = new Set();
  const flag = (ruleId, line, message, extra = {}) => { const k = `${ruleId}:${line}`; if (flagged.has(k)) return; flagged.add(k); out.push(at(ruleId, line + 1, subst.has(line) ? `${message}${subst.get(line).note}` : message, extra)); };
  // ports an ingress line opens: from_port/to_port of its block or resource; null when not written
  const awsPorts = (b) => { for (let x = b; x; x = x.parent) { const a = tfAttrs(lines, blocks, x); if (a.from_port || a.to_port) { const f = unq(a.from_port?.value), t = unq(a.to_port?.value ?? a.from_port?.value); return /^\d+$/.test(f) && /^\d+$/.test(t) ? [`${f}-${t}`] : ['*']; } } return null; };
  lines.forEach((line, i) => {
    const t = subst.has(i) ? subst.get(i).text : tfStrip(line);
    const chain = chainAt(i); const names = chain.map(b => b.name); const res = resourceOf(innermost[i]); const rtype = res?.labels[0] || '';
    if (/\bacl\s*=\s*"(?:public-read|public-read-write|authenticated-read)"/.test(t)) flag('iac/public-storage', i, 'A storage bucket is given a public ACL: anyone on the internet can list or read what it holds (164.312(a)(1)).');
    if (/\b(?:block_public_acls|block_public_policy|ignore_public_acls|restrict_public_buckets)\s*=\s*false\b/.test(t)) flag('iac/public-storage', i, 'A public-access block on a bucket is turned off.', { severity: 'medium' });
    if (/\bpublicly_accessible\s*=\s*true\b/.test(t)) flag('iac/public-database', i, 'A database instance is publicly accessible from the internet (164.312(a)(1)).');
    if (/\b(?:storage_encrypted|encrypted|encryption_enabled|kms_encrypted)\s*=\s*false\b/.test(t)) flag('iac/unencrypted-storage', i, 'Storage is created without encryption at rest (164.312(a)(2)(iv) encryption and decryption).');
    // Azure storage: anonymous blob access
    if (/\b(?:allow_nested_items_to_be_public|allow_blob_public_access)\s*=\s*true\b/.test(t)) flag('iac/public-storage', i, 'An Azure storage account allows anonymous public access to its blobs: anyone with the URL can read what it holds (164.312(a)(1)).');
    if (/\bcontainer_access_type\s*=\s*"(?:blob|container)"/.test(t)) flag('iac/public-storage', i, 'An Azure storage container is public (container_access_type blob/container): its files can be read without credentials (164.312(a)(1)).');
    // GCP storage: allUsers / allAuthenticatedUsers (any Google account) on a bucket or object
    if (/^google_storage_/.test(rtype) && /"(?:[A-Z]+:)?(?:allUsers|allAuthenticatedUsers)"/.test(t)) flag('iac/public-storage', i, 'A Cloud Storage bucket or object is granted to allUsers / allAuthenticatedUsers: anyone (or any Google account) can read it (164.312(a)(1)).');
    // TLS: old minimum versions and plain-text allowed
    if (/\b(?:min_tls_version|minimum_tls_version|ssl_minimal_tls_version_enforced|tls_min_version|min_tls|minimal_tls_version)\s*=\s*"?(?:TLS1_[01]|TLS_?1_?[01]|TLSv1(?:\.[01]|_[01])?|1\.[01]|tls1\.?[01])(?=["\s]|$)/i.test(t)) flag('tls/weak-protocol', i, 'The minimum TLS version is 1.0 or 1.1, which have known weaknesses and are retired: require TLS 1.2 or later (164.312(e)(1)).');
    if (/\b(?:enable_https_traffic_only|https_traffic_only_enabled|ssl_enforcement_enabled|require_ssl)\s*=\s*false\b|\bssl_mode\s*=\s*"ALLOW_UNENCRYPTED_AND_ENCRYPTED"/.test(t)) flag('tls/disabled', i, 'The service accepts unencrypted connections (HTTPS-only / SSL enforcement turned off): records can cross the network in plain text (164.312(e)(1)).', { severity: 'medium' });
    // Cloud SQL authorized network open to the world
    if (names.includes('authorized_networks') && /\bvalue\s*=/.test(t) && (WORLD.test(t) || openRef(t, openVars, dir))) flag('iac/public-database', i, 'A Cloud SQL instance authorizes 0.0.0.0/0: the database accepts connections from the whole internet (164.312(a)(1), (e)(1)).');
    // AWS-style ingress (security group ingress blocks, ingress rule resources)
    const ingressCtx = names.includes('ingress') || /ingress/i.test(rtype) || (res && /^aws_security_group_rule$/.test(rtype) && /"ingress"/.test(tfAttrs(lines, blocks, res).type?.value || ''))
      || (!res && /ingress/.test(lines.slice(Math.max(0, i - 8), i + 1).join('\n')) && !/egress/.test(lines.slice(Math.max(0, i - 3), i + 1).join('\n')));
    if (ingressCtx && (WORLD.test(t) || /[\w-]*(?:cidr|source_ranges|ip_range|prefix|source)[\w-]*\s*=/i.test(t))) {
      const viaVar = !WORLD.test(t) ? openRef(t, openVars, dir) : null;
      if (WORLD.test(t) || viaVar) {
        const ports = awsPorts(innermost[i]);
        if (!(ports && onlyWebPorts(ports))) flag('iac/open-ingress', i, viaVar ? `An ingress rule admits the whole internet through ${viaVar}, whose value is 0.0.0.0/0: restrict it to known addresses (164.312(a)(1), (e)(1)).` : 'An ingress rule admits the whole internet (0.0.0.0/0): restrict it to known addresses (164.312(a)(1), (e)(1)).');
      }
    }
  });
  // block-level rules
  for (const b of blocks) {
    const rtype = b.name === 'resource' ? b.labels[0] || '' : '';
    // GCP firewall: source_ranges 0.0.0.0/0 with any allowed port beyond the public web ports
    if (rtype === 'google_compute_firewall') {
      const a = tfAttrs(lines, blocks, b);
      const src = a.source_ranges;
      if (!src || /"EGRESS"/.test(a.direction?.value || '') || /^true$/.test(unq(a.disabled?.value))) continue;
      const viaVar = !WORLD.test(src.value) ? openRef(src.value, openVars, dir) : null;
      if (!WORLD.test(src.value) && !viaVar) continue;
      const allows = blocks.filter(c => c.parent === b && c.name === 'allow');
      if (!allows.length) continue;                                  // deny rules only
      const ports = [];
      let all = false;
      for (const al of allows) { const aa = tfAttrs(lines, blocks, al); if (!aa.ports || /"all"/.test(aa.protocol?.value || '')) all = true; else ports.push(...listItems(aa.ports.value)); }
      if (!all && onlyWebPorts(ports)) continue;
      flag('iac/open-ingress', src.line, `A GCP firewall rule admits the whole internet${viaVar ? ` (through ${viaVar})` : ' (0.0.0.0/0)'} on ${all ? 'every port' : `port(s) ${ports.join(', ')}`}: restrict source_ranges to known addresses (164.312(a)(1), (e)(1)).`);
    }
    // Azure NSG rule (inline security_rule or a rule resource): inbound allow from anywhere on a non-web port
    if (b.name === 'security_rule' || rtype === 'azurerm_network_security_rule') {
      const a = tfAttrs(lines, blocks, b);
      if (!/inbound/i.test(a.direction?.value || '') || !/allow/i.test(a.access?.value || '')) continue;
      const srcA = a.source_address_prefix || a.source_address_prefixes;
      if (!srcA) continue;
      const anyWhere = /"(?:\*|0\.0\.0\.0\/0|::\/0|Internet|Any)"/i.test(srcA.value) || openRef(srcA.value, openVars, dir);
      if (!anyWhere) continue;
      const ports = [...listItems(a.destination_port_range?.value), ...listItems(a.destination_port_ranges?.value)];
      if (onlyWebPorts(ports)) continue;
      flag('iac/open-ingress', srcA.line, `An Azure network security rule allows inbound traffic from anywhere on ${ports.length ? `port(s) ${ports.join(', ')}` : 'every port'}: restrict the source to known addresses (164.312(a)(1), (e)(1)).`);
    }
    // Azure firewall rule spanning the whole IPv4 space (SQL, PostgreSQL, MySQL, Redis ...)
    if (/^azurerm_\w*firewall_rule$/.test(rtype)) {
      const a = tfAttrs(lines, blocks, b);
      if (unq(a.start_ip_address?.value) === '0.0.0.0' && unq(a.end_ip_address?.value) === '255.255.255.255') flag('iac/public-database', a.end_ip_address.line, 'An Azure database firewall rule allows 0.0.0.0 to 255.255.255.255: the database accepts connections from the whole internet (164.312(a)(1)).');
    }
  }
  // round 20 (fourth pass, REVIEW3 ruling 3): public network access on an Azure database server or storage account is a
  // finding on its own (the firewall rule that may also be open is judged separately)
  for (const b of blocks) {
    const rt = b.name === 'resource' ? b.labels[0] || '' : '';
    const db = /^azurerm_(?:postgresql|mysql|mariadb|mssql|sql)_(?:flexible_)?server$|^azurerm_cosmosdb_account$|^azurerm_redis_cache$/.test(rt);
    const st = rt === 'azurerm_storage_account';
    if (!db && !st) continue;
    const a = tfAttrs(lines, blocks, b);
    if (/^true$/.test(unq(a.public_network_access_enabled?.value))) flag(db ? 'iac/public-database' : 'iac/public-network-access', a.public_network_access_enabled.line, `${db ? 'The database server' : 'The storage account'} ${b.labels[1]} has public network access enabled: it accepts connections from the internet (restricted only by its firewall rules); turn it off and use a private endpoint (164.312(a)(1), (e)(1)).`);
  }
}
// ---------- Azure templates: Bicep and ARM JSON (round 20, second pass, ruling 2) ----------
// The Azure rules written for Terraform, applied to `.bicep` files and ARM templates (a .json whose $schema is a
// deploymentTemplate, or azuredeploy*.json). Objects are found by braces (strings in ' or " and // comments skipped);
// a rule that needs several properties (an NSG rule, a firewall range) reads the properties written directly in one
// object, arrays included.
export function isArmTemplate(rel, text) {
  const base = String(rel).split('/').pop();
  if (!/\.json$/i.test(base) || /\.parameters\.json$/i.test(base)) return false;
  return /"\$schema"\s*:\s*"[^"]*deploymentTemplate\.json/i.test(text.slice(0, 4000)) || /^azuredeploy[\w.-]*\.json$/i.test(base);
}
function azureObjects(text) {
  const objs = []; const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"') { const q = ch; i++; while (i < text.length && text[i] !== q && text[i] !== '\n') { if (text[i] === '\\') i++; i++; } continue; }
    if (ch === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (ch === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); i = e < 0 ? text.length : e + 1; continue; }
    if (ch === '{') { const o = { start: i, end: text.length, parent: stack[stack.length - 1] || null }; objs.push(o); stack.push(o); }
    else if (ch === '}') { const o = stack.pop(); if (o) o.end = i; }
  }
  return objs;
}
function azureTemplate(text, out) {
  const lines = text.split('\n');
  const starts = [0]; for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const lineAt = (off) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= off) lo = mid; else hi = mid - 1; } return lo + 1; };
  const KV = /['"]?([A-Za-z_$][\w$]*)['"]?\s*:\s*('[^'\n]*'|"[^"\n]*"|\[[^\]]*\]|[^\s,}\]]+)/g;
  // round 20 (third pass): an open firewall rule in this template makes `publicNetworkAccess: 'Enabled'` on a
  // database server a finding (one without the other admits no one from the internet)
  const wideRuleUnused = /['"]?startIpAddress['"]?\s*:\s*['"]0\.0\.0\.0['"][\s\S]{0,200}?['"]?endIpAddress['"]?\s*:\s*['"]255\.255\.255\.255['"]/.test(text);
  const dbServer = /(?:DBforPostgreSQL|DBforMySQL|DBforMariaDB|Microsoft\.Sql)\//i.test(text);
  lines.forEach((raw, i) => {
    // a decorator (`@description('... allowBlobPublicAccess: true ...')`) is documentation, never configuration
    if (/^\s*@\w+\s*\(/.test(raw)) return;
    const t = raw.replace(/(^|\s)\/\/.*$/, '$1');
    if (/['"]?publicNetworkAccess['"]?\s*:\s*['"]Enabled['"]/.test(t)) {
      // the resource the line belongs to: the last `resource x 'Type@...'` (Bicep) or `"type": "..."` (ARM) above it
      const above = lines.slice(0, i + 1).join('\n');
      const types = [...above.matchAll(/\bresource\s+\w+\s+'([^'@]+)@|"type"\s*:\s*"([^"]+)"/g)];
      const rtype = types.length ? (types[types.length - 1][1] || types[types.length - 1][2]) : '';
      const db = /^Microsoft\.(?:DBforPostgreSQL|DBforMySQL|DBforMariaDB)\/(?:flexibleServers|servers)$|^Microsoft\.Sql\/servers$|^Microsoft\.DocumentDB\/databaseAccounts$|^Microsoft\.Cache\/redis$/i.test(rtype);
      const st = /^Microsoft\.Storage\/storageAccounts$/i.test(rtype);
      if (db || st) out.push(at(db ? 'iac/public-database' : 'iac/public-network-access', i + 1, `${rtype} has public network access enabled: it accepts connections from the internet (restricted only by its firewall rules); disable it and use a private endpoint (164.312(a)(1), (e)(1)).`));
    }
    if (/['"]?(?:allowBlobPublicAccess|allowNestedItemsToBePublic)['"]?\s*:\s*true\b/.test(t)) out.push(at('iac/public-storage', i + 1, 'An Azure storage account allows anonymous public access to its blobs: anyone with the URL can read what it holds (164.312(a)(1)).'));
    if (/['"]?publicAccess['"]?\s*:\s*['"](?:Blob|Container)['"]/.test(t)) out.push(at('iac/public-storage', i + 1, 'An Azure blob container is public (publicAccess Blob/Container): its files can be read without credentials (164.312(a)(1)).'));
    if (/['"]?(?:minimumTlsVersion|minimalTlsVersion|minTlsVersion)['"]?\s*:\s*['"](?:TLS1_[01]|1\.[01]|TLSv1(?:\.[01]|_[01])?)['"]/i.test(t)) out.push(at('tls/weak-protocol', i + 1, 'The minimum TLS version is 1.0 or 1.1, which are retired: require TLS 1.2 or later (164.312(e)(1)).'));
    if (/['"]?(?:supportsHttpsTrafficOnly|httpsOnly)['"]?\s*:\s*false\b|['"]?sslEnforcement['"]?\s*:\s*['"]Disabled['"]/.test(t)) out.push(at('tls/disabled', i + 1, 'The service accepts unencrypted connections (HTTPS-only / SSL enforcement turned off): records can cross the network in plain text (164.312(e)(1)).', { severity: 'medium' }));
  });
  const objs = azureObjects(text);
  for (const o of objs) {
    // the properties written directly in this object (child objects blanked)
    let own = text.slice(o.start + 1, o.end);
    for (const c of objs) if (c.parent === o) own = own.slice(0, c.start - o.start - 1) + ' '.repeat(c.end - c.start + 1) + own.slice(c.end - o.start);
    const a = {};
    for (const m of own.matchAll(KV)) if (!(m[1] in a)) a[m[1]] = { value: m[2], line: lineAt(o.start + 1 + m.index) };
    const v = (k) => String(a[k]?.value || '').replace(/^['"]|['"]$/g, '');
    if (a.direction && a.access && /^inbound$/i.test(v('direction')) && /^allow$/i.test(v('access'))) {
      const src = a.sourceAddressPrefix || a.sourceAddressPrefixes;
      if (src && /['"](?:\*|0\.0\.0\.0\/0|::\/0|Internet|Any)['"]/i.test(src.value)) {
        const ports = [...listItems(a.destinationPortRange?.value), ...listItems(a.destinationPortRanges?.value)];
        if (!onlyWebPorts(ports)) out.push(at('iac/open-ingress', src.line, `An Azure network security rule allows inbound traffic from anywhere on ${ports.length ? `port(s) ${ports.join(', ')}` : 'every port'}: restrict the source to known addresses (164.312(a)(1), (e)(1)).`));
      }
    }
    if (v('startIpAddress') === '0.0.0.0' && v('endIpAddress') === '255.255.255.255') out.push(at('iac/public-database', a.endIpAddress.line, 'An Azure database firewall rule allows 0.0.0.0 to 255.255.255.255: the database accepts connections from the whole internet (164.312(a)(1)).'));
  }
}
const ROOT_USER = /^(?:root|0)(?::(?:root|0))?$/i;
function dockerfile(lines, out) {
  const stages = new Map();                    // alias -> user at the end of that stage
  let user = null, userLine = -1, fromLine = -1, fromImg = '', alias = null;
  const endStage = () => { if (alias) stages.set(alias, { user, userLine }); };
  // logical instructions: a trailing backslash continues the instruction on the next line
  let instr = null;
  const flush = () => {
    if (!instr) return;
    const { text, starts } = instr; instr = null;
    const lineOf = (idx) => { let k = 0; while (k + 1 < starts.length && starts[k + 1].at <= idx) k++; return starts[k].line; };
    if (/^\s*RUN\b/i.test(text)) {
      const pipe = /\b(?:curl|wget)\b[^|;&\n]*?\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:env\s+\S+\s+)*(?:ba|z|da|k|a)?sh\b|\b(?:curl|wget)\b[^|;&\n]*?\|\s*(?:sudo\s+)?(?:python\d?|perl|node|ruby)\b|\b(?:ba|z|da)?sh\s+(?:-\w+\s+)*["']?\$\(\s*(?:curl|wget)\b|\b(?:ba|z)?sh\s+<\(\s*(?:curl|wget)\b/i.exec(text);
      if (pipe) out.push(at('iac/remote-script', lineOf(pipe.index + pipe[0].search(/\||\$\(|<\(/)) + 1, 'The image build pipes a script downloaded from the internet straight into a shell: whoever controls that URL (or the network path) runs code in the image. Download it, check its checksum or signature, then run it.'));
    }
    const add = text.match(/^\s*ADD\s+((?:--\S+\s+)*)["[]?\s*"?((?:https?|ftp):\/\/\S+|git@\S+)/i);
    if (add && !/--checksum=/.test(add[1])) out.push(at('iac/remote-add', starts[0].line + 1, `ADD fetches ${add[2].replace(/["\],]+$/, '').slice(0, 80)} at build time with no checksum: a changed or tampered download goes into the image unnoticed. Use ADD --checksum=sha256:... or RUN curl with a checksum check.`, { severity: 'medium' }));
  };
  lines.forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    if (instr) { instr.starts.push({ at: instr.text.length + 1, line: i }); instr.text += '\n' + line; }
    else if (!/^\s*#/.test(line) && line.trim()) instr = { text: line, starts: [{ at: 0, line: i }] };
    if (instr && !/\\\s*$/.test(line)) flush();
    const f = line.match(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i);
    if (f) {
      endStage();
      const img = f[1];
      const from = stages.get(img.toLowerCase());
      user = from ? from.user : null; userLine = from ? from.userLine : -1; fromLine = i; fromImg = img; alias = f[2] ? f[2].toLowerCase() : null;
      if (f[2]) stages.set(f[2].toLowerCase(), { user, userLine });
      if (!/^scratch$/i.test(img) && !stages.has(img.toLowerCase()) && !img.includes('@sha256:') && !img.includes('$') && (/:latest$/i.test(img) || !/:[^/]+$/.test(img))) out.push(at('iac/unpinned-image', i + 1, `The base image ${img} is not pinned to a version (or is :latest): builds can silently pick up a different, possibly compromised image.`));
    }
    const u = line.match(/^\s*USER\s+([^\s#]+)/i);
    if (u) { user = u[1]; userLine = i; }
    // ENV A=1 B=2 / ENV KEY value: secret names with literal values (analyzeConfig handles one pair per line)
    const env = line.match(/^\s*(?:ENV|ARG)\s+(.+)$/i);
    if (env && /=/.test(env[1])) for (const pair of env[1].matchAll(/([A-Za-z_][\w]*)=("[^"]*"|'[^']*'|\S+)/g)) {
      const v = pair[2].replace(/^["']|["']$/g, '');
      if (/(?:secret|passw|token|api[_-]?key|private[_-]?key|credential)/i.test(pair[1]) && v.length >= 6 && !/^\$/.test(v) && !knownKeys(v).length) out.push(at('config/hardcoded-credential', i + 1, `The image bakes in a literal value for "${pair[1]}": everyone who can pull the image can read it.`, { snippet: `${pair[1]}=${v.slice(0, 2)}***` }));
    }
  });
  flush();
  // the final stage's user is who the container runs as
  if (fromLine < 0) return;
  if (user && ROOT_USER.test(user)) out.push(at('iac/root-container', userLine + 1, `The image's final user is ${user}: the container runs as root, so a compromise of the app is root inside the container (and closer to the host). Add a non-root USER.`, { severity: 'medium' }));
  else if (!user && !/^scratch$/i.test(fromImg) && !/(?:^|[/:@-])nonroot\b|distroless\/[^:]*:(?:[\w.-]*-)?nonroot/i.test(fromImg)) out.push(at('iac/root-container', fromLine + 1, `The final stage (${fromImg}) never sets USER, so the container runs as the image default, usually root. Add a non-root USER.`, { severity: 'low' }));
}
const WORKLOAD_KINDS = /^(?:Pod|Deployment|StatefulSet|DaemonSet|ReplicaSet|ReplicationController|Job|CronJob)$/;
const DATA_PORTS = new Set([22, 23, 1433, 1521, 2375, 2376, 3306, 3389, 5432, 5984, 6379, 7000, 7001, 8086, 9042, 9200, 9300, 11211, 15672, 27017, 27018, 28015, 50000]);
const DATA_NAME = /(?:postgres|pgsql|mysql|maria|mongo|redis|elastic|opensearch|cassandra|mssql|sqlserver|oracle|couch|memcache|rabbit|kafka|zookeeper|etcd|(?:^|[-_])db(?:$|[-_])|database)/i;
function containerYaml(lines, out, rel) {
  // round 20: multi-document files are judged one document at a time (a Service and a Deployment in one file)
  const docs = []; let s = 0;
  lines.forEach((l, i) => { if (/^---\s*$/.test(l)) { docs.push([s, i]); s = i + 1; } });
  docs.push([s, lines.length]);
  for (const [a, b] of docs) {
    const doc = lines.slice(a, b);
    const kind = (doc.map(l => l.match(/^kind\s*:\s*['"]?(\w+)/)).find(Boolean) || [])[1] || '';
    const name = (() => { const fm = doc.join('\n').match(/^metadata\s*:\s*\{[^}]*\bname\s*:\s*['"]?([\w.-]+)/m); if (fm) return fm[1]; const mi = doc.findIndex(l => /^metadata\s*:/.test(l)); if (mi < 0) return ''; for (let k = mi + 1; k < doc.length && /^\s/.test(doc[k]); k++) { const n = doc[k].match(/^\s{1,4}name\s*:\s*['"]?([^\s'"#]+)/); if (n) return n[1]; } return ''; })();
    if (kind === 'Service') {
      const ti = doc.findIndex(l => /(?:^\s*|[{,]\s*)type\s*:\s*['"]?(?:LoadBalancer|NodePort)\b/.test(l));
      if (ti >= 0 && !doc.some(l => /^\s*loadBalancerSourceRanges\s*:/.test(l))) {
        const ports = doc.flatMap(l => [...l.matchAll(/(?:^\s*-?\s*|[{,]\s*)(?:port|targetPort|containerPort)\s*:\s*(\d+)/g)].map(m => +m[1]));
        const labels = doc.filter(l => /^\s+(?:app|name|component|app\.kubernetes\.io\/\w+)\s*:/.test(l)).join(' ');
        const dataPort = ports.find(p => DATA_PORTS.has(p));
        const why = dataPort ? `a database or admin port (${dataPort})` : DATA_NAME.test(name) || DATA_NAME.test(labels) ? `a data store (${name})` : PHI_WORDS.test(name) || PHI_WORDS.test(labels) ? `what looks like a patient-data service (${name})` : null;
        if (why) out.push(at('iac/exposed-service', a + ti + 1, `A Kubernetes Service of type ${doc[ti].match(/LoadBalancer|NodePort/)[0]} exposes ${why} outside the cluster with no loadBalancerSourceRanges: anyone who can reach the node or load balancer can connect (164.312(a)(1), (e)(1)).`));
      }
    }
    if (WORKLOAD_KINDS.test(kind)) {
      const ci = doc.findIndex(l => /^\s*(?:containers|initContainers)\s*:/.test(l));
      const rootUser = doc.findIndex(l => /(?:^\s*|[{,]\s*)runAsUser\s*:\s*['"]?0['"]?\s*(?:[,}#].*)?$/.test(l));
      // REVIEW3 precision: runAsNonRoot: true (pod or container level, block or flow style) means the kubelet refuses root
      const nonRoot = doc.some(l => /\brunAsNonRoot\s*:\s*true\b/.test(l));
      if (nonRoot) { /* no root finding */ }
      else if (rootUser >= 0) out.push(at('iac/root-container', a + rootUser + 1, 'A container is set to run as user 0 (root): a compromise of the app is root in the container and a short step from the node.', { severity: 'medium' }));
      else if (ci >= 0 && !doc.some(l => /\brunAsUser\s*:\s*['"]?[1-9]\d*/.test(l))) out.push(at('iac/root-container', a + ci + 1, `The ${kind} sets neither runAsNonRoot: true nor a non-zero runAsUser: its containers run as the image default, usually root.`, { severity: 'low' }));
    }
  }
  lines.forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    if (/^\s*privileged\s*:\s*true\b/.test(line)) out.push(at('iac/privileged-container', i + 1, 'A container runs privileged: it has full access to the host, so a compromise of the app is a compromise of the machine.'));
    if (/^\s*allowPrivilegeEscalation\s*:\s*true\b/.test(line)) out.push(at('iac/privileged-container', i + 1, 'A container allows privilege escalation.', { severity: 'medium' }));
    if (/^\s*(?:hostNetwork|hostPID|hostIPC)\s*:\s*true\b/.test(line)) out.push(at('iac/privileged-container', i + 1, 'A pod shares the host network or process namespace.', { severity: 'medium' }));
    const im = line.match(/^\s*(?:-\s*)?image\s*:\s*['"]?([^\s'"#]+)/);
    // review r19 (2): a digest (`@sha256:…`, or a Helm `@{{ .Values.digest }}`) pins the image; a template we cannot resolve is not judged
    if (im && !/[@$]|\{\{/.test(line) && (/:latest$/i.test(im[1]) || !/:[^/]+$/.test(im[1]))) out.push(at('iac/unpinned-image', i + 1, `The image ${im[1]} is not pinned to a version (or is :latest).`));
    // review r19: a hostPath volume mounts the node's own files; "/" or the container runtime socket is the whole node
    const fhp = line.match(/\bhostPath\s*:\s*\{[^}]*\bpath\s*:\s*['"]?([^\s,'"}#]+)/);
    if (fhp) { const crit = /^\/$|docker\.sock|containerd\.sock|crio\.sock|^\/(?:etc|proc|sys|root|boot|var\/run|run|var\/lib\/kubelet|home)\b/.test(fhp[1]); out.push(at('iac/host-path-mount', i + 1, `A pod mounts the node's ${fhp[1] === '/' ? 'whole file system ("/")' : `path ${fhp[1]}`} through hostPath: a compromise of the container reaches the node.`, crit ? {} : { severity: 'medium' })); }
    if (/^\s*hostPath\s*:\s*$/.test(line)) for (let k = i + 1; k <= Math.min(lines.length - 1, i + 3); k++) {
      const hp = lines[k].match(/^\s*path\s*:\s*['"]?([^\s'"#]+)/);
      if (hp) { const crit = /^\/$|docker\.sock|containerd\.sock|crio\.sock|^\/(?:etc|proc|sys|root|boot|var\/run|run|var\/lib\/kubelet|home)\b/.test(hp[1]); out.push(at('iac/host-path-mount', k + 1, `A pod mounts the node's ${hp[1] === '/' ? 'whole file system ("/")' : `path ${hp[1]}`} through hostPath: a compromise of the container reaches the node.`, crit ? {} : { severity: 'medium' })); break; }
    }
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
    // run: (a shell) and script: (actions/github-script, JavaScript) both turn expanded event text into code
    const run = line.match(/^(\s*)(?:-\s*)?(?:run|script)\s*:\s*(.*)$/);
    if (run) { inRun = i; runIndent = ind; if (ACTIONS_TAINT.test(run[2])) out.push(at('iac/actions-expression-injection', i + 1, 'A workflow step puts attacker-controlled event text (a PR title, an issue body, a branch name) straight into a shell command: anyone who opens a PR can run commands with the workflow\'s secrets. Pass it through an env variable instead.')); return; }
    if (inRun >= 0 && line.trim() && ind > runIndent) { if (ACTIONS_TAINT.test(line)) out.push(at('iac/actions-expression-injection', i + 1, 'Attacker-controlled event text inside a multi-line run: script (shell injection with the workflow\'s secrets).')); return; }
    if (line.trim() && ind <= runIndent) inRun = -1;
    if (prt && /\bref\s*:\s*\$\{\{\s*github\.event\.pull_request\.head\.(?:sha|ref)\s*\}\}/.test(line)) out.push(at('iac/actions-untrusted-checkout', i + 1, 'A pull_request_target workflow checks out the pull request\'s own code: it then runs untrusted code with write permissions and secrets.', { severity: 'medium' }));
  });
}

// ---------- Helm (round 20, fifth pass, REVIEW4 ruling 5) ----------
/** A small YAML reader for values.yaml: nested maps of scalars by indentation (lists and anchors are ignored). */
export function parseSimpleYaml(text) {
  const root = {}; const stack = [{ indent: -1, obj: root }];
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim() || /^\s*#/.test(line) || /^\s*-\s/.test(line) || /^---/.test(line)) continue;
    const m = line.match(/^(\s*)([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:\s*(.*?)\s*(?:\s#.*)?$/);
    if (!m) continue;
    const indent = m[1].length; const key = m[2].replace(/^["']|["']$/g, ''); const val = m[3];
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1].obj;
    if (val === '' || val === '|' || val === '>') { parent[key] = {}; stack.push({ indent, obj: parent[key] }); }
    else parent[key] = val.replace(/^["']|["']$/g, '');
  }
  return root;
}
const EXPOSURE_KEY = /^\s*-?\s*(type|hostNetwork|hostPID|hostIPC|privileged|allowPrivilegeEscalation|runAsUser|runAsNonRoot|loadBalancerSourceRanges)\s*:/;
/** Render `{{ .Values.x }}`, `{{ .Values.x | default y }}` and `{{ default y .Values.x }}` in a chart template line by line. */
function renderHelm(lines, values) {
  const lookup = (path) => { let v = values; for (const p of path.split('.')) { if (v == null || typeof v !== 'object' || !(p in v)) return undefined; v = v[p]; } return typeof v === 'object' ? undefined : v; };
  const unq = (x) => (x == null ? x : String(x).replace(/^["']|["']$/g, ''));
  const unresolved = [];
  const out = lines.map((line, i) => {
    let bad = false;
    const r = line.replace(/\{\{-?\s*(?:default\s+("[^"]*"|'[^']*'|[\w.-]+)\s+\.Values\.([\w.]+)|\.Values\.([\w.]+)(?:\s*\|\s*default\s+("[^"]*"|'[^']*'|[\w.-]+))?(?:\s*\|\s*quote)?)\s*-?\}\}/g, (all, d1, p1, p2, d2) => {
      const v = lookup(p1 || p2); const d = unq(d1 ?? d2);
      if (v !== undefined) return v; if (d !== undefined) return d;
      bad = true; return all;
    });
    if ((bad || /\{\{[^}]*\.Values\./.test(r)) && EXPOSURE_KEY.test(r)) unresolved.push({ line: i + 1, why: `${r.trim().slice(0, 80)}: the Helm value could not be resolved from values.yaml` });
    return r;
  });
  return { lines: out, unresolved };
}
/** Config / IaC file: secrets (analyzeConfig) + the IaC rules for its type + TLS facts. */
export function analyzeConfigFile(rel, text, { tfOpenVars = new Set(), helmValues = null, tfVarValues = null } = {}) {
  let lines = text.split('\n').map(l => l.replace(/\r$/, ''));  // round 20: CRLF files read like LF ones
  // round 20 (fifth pass): a chart template is rendered with its values.yaml before the Kubernetes rules read it
  let iacUnresolved = [];
  if (helmValues && /\.ya?ml$/i.test(rel)) for (const [dir, values] of helmValues) if (rel.startsWith(dir ? `${dir}/templates/` : 'templates/')) { const r = renderHelm(lines, values); lines = r.lines; iacUnresolved = r.unresolved; break; }
  const base = rel.split('/').pop();
  const out = [];
  if (/\.(?:tf|tfvars|hcl)$/i.test(base)) { terraform(lines, out, tfOpenVars, rel, tfVarValues); iacUnresolved = [...iacUnresolved, ...(out.tfUnresolved || [])]; }
  if (/^(?:Dockerfile|Containerfile)(?:\..+)?$|\.dockerfile$/i.test(base)) dockerfile(lines, out);
  if (/\.ya?ml$/i.test(base)) containerYaml(lines, out, rel);
  if (/\.bicep$/i.test(base) || isArmTemplate(rel, text)) azureTemplate(text.replace(/\r\n/g, '\n'), out);
  tlsConfig(lines, out);
  const cfg = analyzeConfig(rel, text);
  const res = withSnippets(lines, [...cfg, ...out]);
  Object.defineProperty(res, "skips", { value: cfg.skips || [], enumerable: false });
  Object.defineProperty(res, 'iacUnresolved', { value: iacUnresolved, enumerable: false });
  return res;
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
/** Split on top-level commas (not inside brackets or strings). */
function splitTop(s) {
  const out = []; let d = 0, q = null, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '\\') { i++; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if ('([{'.includes(c)) d++; else if (')]}'.includes(c)) d--; else if (c === ',' && d === 0) { out.push(s.slice(start, i)); start = i + 1; }
  }
  out.push(s.slice(start));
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
  // review r19 (2): parameters of a FastAPI / Flask route function are request input (path, query and body values),
  // except the request object itself and values injected by Depends()/Security()
  const routes = [];
  if (lang === 'python') for (let k = 0; k < sts.length; k++) {
    const dm = sts[k].text.match(/^\s*@\s*(\w+)\.(get|post|put|patch|delete|route|api_route|websocket)\s*\(([\s\S]*)\)\s*$/);
    if (!dm) continue;
    let j = k + 1; while (j < sts.length && /^\s*@/.test(sts[j].text)) j++;
    const def = sts[j]?.text.match(/^\s*(?:async\s+)?def\s+(\w+)\s*\(([\s\S]*)\)\s*(?:->[^:]+)?:/); if (!def) continue;
    const decos = sts.slice(k, j).map(s => s.text).join('\n');
    const params = splitTop(def[2]).map(x => x.trim()).filter(Boolean);
    const injected = params.filter(x => /=\s*(?:Depends|Security)\s*\(/.test(x));
    for (const prm of params) { const nm = prm.replace(/^\*+/, '').split(/[:=]/)[0].trim(); if (/^[A-Za-z_]\w*$/.test(nm) && !/^(?:self|cls|request|req|response|background_tasks|db|session)$/.test(nm) && !/=\s*(?:Depends|Security)\s*\(/.test(prm)) tainted.add(nm); }
    routes.push({ line: sts[k].line, method: dm[2], args: dm[3], decos, injected, name: def[1] });
  }
  const assignRe = lang === 'python' ? /^\s*([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?::[^=]+)?=(?!=)\s*([\s\S]+)$/ : lang === 'go' ? /^\s*(?:var\s+)?([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?:[\w.*[\]]+\s*)?:?=(?!=)\s*([\s\S]+)$/ : /^\s*(?:final\s+)?(?:[\w<>[\],.? ]+?\s+)?([A-Za-z_]\w*)\s*=(?!=)\s*([\s\S]+)$/;
  const names = (s) => [...tainted].some(n => new RegExp(`(?<![\\w.])${n}(?![\\w])`).test(s));
  const isT = (s) => src.test(s) || names(s);
  // review r19 (2b): names assigned from a base-name call (filepath.Base, getFileName, FilenameUtils.getName, basename)
  const baseNamed = new Set();
  for (const st of sts) { const m = st.text.match(assignRe); if (m && /\b(?:filepath\.Base|path\.Base|FilenameUtils\.getName|os\.path\.basename|secure_filename)\s*\(|\.getFileName\s*\(\s*\)/.test(m[2])) for (const n of m[1].split(',')) baseNamed.add(n.trim()); }
  const stripNames = (s, set) => [...set].reduce((acc, n) => acc.replace(new RegExp(`(?<![\\w.])${n}(?![\\w])`, 'g'), '""'), s);
  const rank = (why) => ({ tier: 'likely-safe', likelySafeBecause: why, originalSeverity: 'high', severity: 'low' });
  const built = new Map(); // variable -> statement text, for SQL built in a variable and executed later

  const constIds = new Set([...text.matchAll(/^([A-Za-z_]\w*)\s*=\s*(['"])[^'"\n{}]*\2\s*$/gm)].map(m => m[1]));
  for (let r = 0; r < 3; r++) for (const st of sts) { const m = st.text.match(assignRe); if (m && isT(m[2])) for (const n of m[1].split(',')) tainted.add(n.trim()); }
  for (const st of sts) { const m = st.text.match(assignRe); if (m && SQL_KW.test(m[2]) && stringBuilt(m[2], lang)) for (const n of m[1].split(',')) built.set(n.trim(), m[2]); }
  // review r19 (2): FastAPI writes with no dependency that rejects the caller. A Depends(fn) whose body (in this file)
  // never raises is a fake gate; an app/router-wide `dependencies=[...]` or Security()/OAuth2 scheme is trusted.
  if (lang === 'python') {
    const fastapi = /\bfrom\s+fastapi\b|\bimport\s+fastapi\b/.test(text);
    const globalDeps = /\b(?:FastAPI|APIRouter)\s*\([^)]*\bdependencies\s*=/.test(text);
    const bodyOf = (fn) => { const m = text.match(new RegExp(`^([ \\t]*)(?:async\\s+)?def\\s+${fn}\\s*\\([\\s\\S]*?\\)\\s*(?:->[^:]+)?:\\s*\\n((?:\\1[ \\t]+.*\\n?|\\s*\\n)*)`, 'm')); return m ? m[2] : null; };
    if (fastapi && !globalDeps) for (const r of routes) {
      if (!/^(?:post|put|patch|delete)$/.test(r.method) || /\bdependencies\s*=/.test(r.args)) continue;
      let gate = null, fake = null;
      for (const inj of r.injected) {
        const fn = (inj.match(/(?:Depends|Security)\s*\(\s*([A-Za-z_][\w.]*)/) || [])[1];
        if (!fn || /Security\s*\(/.test(inj)) { gate = inj; break; }
        const body = fn.includes('.') ? null : bodyOf(fn);
        if (body === null || /\braise\b|HTTPException|\bjwt\.decode\b|\bverify\w*\s*\(|\bauthenticate\w*\s*\(|\bDepends\s*\(\s*oauth2|abort\s*\(/.test(body)) { gate = inj; break; }
        fake = fn;
      }
      if (gate) continue;
      out.push(at(`${p}/missing-auth`, r.line, fake ? `${r.method.toUpperCase()} route ${r.name}() writes data and its only dependency, ${fake}(), never rejects a caller (it raises nothing): any caller is let in.` : `${r.method.toUpperCase()} route ${r.name}() writes data and no authentication dependency is in its signature or on the app/router.`));
    }
  }
  const pyClients = lang === 'python' ? new Set([...text.matchAll(/(?:\bas\s+|(\b[A-Za-z_]\w*)\s*=\s*)?(?:httpx\.(?:Async)?Client|requests\.Session|aiohttp\.ClientSession|urllib3\.PoolManager)\s*\([^)]*\)(?:\s+as\s+([A-Za-z_]\w*))?/g)].map(m => m[1] || m[2]).filter(Boolean)) : new Set();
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
      // review r19: an f-string that only interpolates module constants (`TABLE = 'patients'`) builds a fixed text
      if (lang === 'python' && F_STR.test(expr)) {
        const holes = [...expr.matchAll(/\{([^{}]+)\}/g)].map(h => h[1].replace(/[!:].*$/, '').trim());
        if (holes.length && holes.every(h => constIds.has(h) && !tainted.has(h)) && !stringBuilt(expr.replace(F_STR, '""'), lang)) continue;
      }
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
      // review r19 (2): server-side requests to a URL the request chose (requests / httpx / urllib / a client object)
      const rq = t.match(new RegExp(`(?<![\\w.])(?:(requests|httpx|urllib3)\\.(?:get|post|put|patch|delete|head|options|request|stream)|urllib\\.request\\.urlopen|urlopen|(${[...pyClients].join('|') || '__none__'})\\.(?:get|post|put|patch|delete|head|request|stream|urlopen))\\s*\\(`));
      if (rq) { const args = allArgs(t, rq.index + rq[0].length - 1); const target = /\.request\s*\($/.test(rq[0]) ? args[1] : args[0]; if (target && !isLiteral(target) && isT(target)) out.push(at(`${p}/ssrf`, st.line, 'Request input chooses the URL of a server-side HTTP request (internal services and cloud metadata become reachable).')); }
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
      // review r19 (2): request input chooses a file (gin c.Param / c.Query, net/http FormValue ...) without filepath.Base
      const gp = t.match(/\b(?:os\.(?:Open|OpenFile|ReadFile|Create|Remove|RemoveAll|WriteFile)|ioutil\.(?:ReadFile|WriteFile)|http\.ServeFile|c\.(?:File|FileAttachment|SaveUploadedFile))\s*\(/);
      if (gp) {
        const args = allArgs(t, gp.index + gp[0].length - 1).join(',');
        if (isT(args)) {
          // review r19 (2b): filepath.Base (in the call, or on the value earlier) or a HasPrefix check ranks it, never hides it
          const why = /filepath\.Base\s*\(/.test(args) || (baseNamed.size && !isT(stripNames(args, baseNamed))) ? 'the name goes through filepath.Base first (only the last path element is kept)'
            : /strings\.HasPrefix\s*\(/.test(text) ? 'a strings.HasPrefix check of a path appears in this file (confirm it guards this path)' : null;
          out.push(at(`${p}/path-traversal`, st.line, 'Request input builds a file path (filepath.Join does not stop "../"): files outside the folder can be read or written.', why ? rank(why) : {}));
        }
      }
    } else {
      const ex = t.match(/\bRuntime\.getRuntime\(\)\.exec\s*\(|\bnew\s+ProcessBuilder\s*\(/);
      if (ex) { const a0 = firstArg(t, ex.index + ex[0].length - 1); if (!isLiteral(a0)) out.push(at(`${p}/command-injection`, st.line, isT(a0) ? 'Request input reaches Runtime.exec / ProcessBuilder.' : 'Runtime.exec / ProcessBuilder runs a command built from non-constant parts.', isT(a0) ? {} : { severity: 'medium' })); }
      if (/\bnew\s+(?:ObjectInputStream|XMLDecoder)\s*\(/.test(t)) out.push(at(`${p}/unsafe-deserialization`, st.line, 'Java deserialization (ObjectInputStream / XMLDecoder) turns bytes into live objects: data from outside can run code.', isT(t) ? {} : { severity: 'medium' }));
      if (/\bMessageDigest\.getInstance\s*\(\s*"(?:MD5|SHA-?1)"/i.test(t)) out.push(weakHash(p, st.line, t));
      // review r19 (2): JAX-RS / Spring / servlet input chooses a file
      const jp = t.match(/\bnew\s+(?:File|FileInputStream|FileOutputStream|FileReader|FileWriter|RandomAccessFile)\s*\(|\b(?:Paths\.get|Path\.of)\s*\(|\bFiles\.(?:readAllBytes|readString|readAllLines|newInputStream|newOutputStream|newBufferedReader|lines|write|writeString|delete|deleteIfExists|copy|move)\s*\(/);
      if (jp) {
        const args = allArgs(t, jp.index + jp[0].length - 1).join(',');
        if (isT(args)) {
          // review r19 (2b): normalize() then a rejecting startsWith (same or separate lines), or a file-name-only call, ranks it
          const why = /\.normalize\s*\(\s*\)/.test(text) && /if\s*\(\s*!\s*[\w.]+\.startsWith\s*\([^;{]*\)\s*\)\s*\{?\s*(?:throw|return)\b/.test(text) ? 'the path is normalized and checked with startsWith against the base folder, rejecting others'
            : /getFileName\s*\(\s*\)|FilenameUtils\.getName/.test(args) || (baseNamed.size && !isT(stripNames(args, baseNamed))) ? 'only the file name is kept (getFileName / FilenameUtils.getName)' : null;
          out.push(at(`${p}/path-traversal`, st.line, 'Request input builds a file path: "../" reaches files outside the intended folder.', why ? rank(why) : {}));
        }
      }
      if (/\bNoopHostnameVerifier\b|\bALLOW_ALL_HOSTNAME_VERIFIER\b|setHostnameVerifier\s*\(\s*\(\s*\w*\s*,\s*\w*\s*\)\s*->\s*true/.test(t)) out.push(at('tls/verification-disabled', st.line, 'TLS host name verification is turned off (164.312(e)(1)).'));
    }
  }
  if (lang === 'python') out.push(...pythonExtraRules(text, isT));
  // secrets: known formats and NAME = 'literal' (Python constants, Go/Java string fields)
  const li = lineIndex(text); const sec = [];
  const skips = [];
  scanSecretsInText(rel, text, li, sec, [], skips);
  const lines = text.split('\n');
  if (lang === 'python') sec.push(...pythonSecretKeys(lines, new Set(sec.map(f => f.line))));
  const res = withSnippets(lines, [...out, ...sec]);
  Object.defineProperty(res, 'skips', { value: skips, enumerable: false });
  return res;
}
/**
 * Round 30 (ruling 3): three Python rules Semgrep-style scanners carry and this one lacked.
 *  - py/weak-random: a reset, verification, invite or session token (or code, OTP, nonce, salt) made with the `random`
 *    module (a Mersenne Twister: its output can be predicted), not `secrets` / random.SystemRandom;
 *  - py/mass-assignment: a loop that copies every request field onto an object with setattr (role, owner_id included),
 *    with no allow-list test of the field name;
 *  - py/csrf: a Django view marked @csrf_exempt that changes data for a caller recognised by the session cookie
 *    (login_required, LoginRequiredMixin, request.user or request.session), so another site can make a signed-in
 *    user's browser send it.
 * `isT(expr)`: does the expression carry request input (analyzePoly's taint).
 */
const PY_TOKENISH = /(?:^|_)(?:token|reset|otp|code|nonce|secret|passw(?:or)?d|pwd|verif\w*|invite|session|salt|pin|api_?key|key|magic|confirm\w*|activation)(?:$|_|s$)/i;
function pythonExtraRules(text, isT) {
  const out = [];
  const lines = text.split('\n');
  const ind = (l) => l.match(/^[ \t]*/)[0].length;
  const bodyOf = (i) => { const base = ind(lines[i]); let j = i + 1; while (j < lines.length && (lines[j].trim() === '' || ind(lines[j]) > base)) j++; return { from: i + 1, to: j }; };
  const defAbove = (i) => { for (let k = i; k >= 0; k--) { const m = lines[k].match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/); if (m && (k === i || ind(lines[k]) < ind(lines[i]))) return m[2]; } return ''; };
  // weak random tokens
  const randomMod = /^\s*import\s+random\b/m.test(text);
  const fromRandom = new Set((text.match(/^\s*from\s+random\s+import\s+([^\n#]+)/m)?.[1] || '').split(',').map(s => s.trim().split(/\s+as\s+/).pop()).filter(n => /^(?:randint|randrange|random|choice|choices|sample|getrandbits|uniform)$/.test(n)));
  if (randomMod || fromRandom.size) {
    const call = new RegExp(`(?<![\\w.])(?:${randomMod ? 'random\\.(?:randint|randrange|random|choice|choices|sample|getrandbits|uniform)' : '__none__'}${fromRandom.size ? `|${[...fromRandom].join('|')}` : ''})\\s*\\(`);
    lines.forEach((l, i) => {
      if (/^\s*#/.test(l) || !call.test(l) || /SystemRandom/.test(l)) return;
      const assigned = (l.match(/^\s*([A-Za-z_][\w.]*)\s*(?::[^=]+)?=(?!=)/) || [])[1] || '';
      const fn = defAbove(i);
      const what = [lastWord(assigned), fn].find(x => x && PY_TOKENISH.test(x)) || (/\b(?:token|otp|reset|nonce)\b/i.test(l) ? 'token' : null);
      if (!what) return;
      out.push(at('py/weak-random', i + 1, `${what} is made with the random module${fn ? ` (in ${fn}())` : ''}: it is a Mersenne Twister, not a cryptographic generator, so the value can be predicted or brute-forced (a 6-digit code has a million values). Use secrets.token_urlsafe(32) / secrets.randbelow and expire it.`));
    });
  }
  // setattr loops over request fields
  lines.forEach((l, i) => {
    const m = l.match(/^\s*for\s+([A-Za-z_]\w*)\s*(?:,\s*([A-Za-z_]\w*))?\s+in\s+(.+?)\s*:\s*$/);
    if (!m) return;
    const src = m[3].replace(/\.(?:items|keys)\s*\(\s*\)$/, '');
    if (!isT(src) && !/\brequest\.(?:json|form|POST|data|get_json|values|args)\b/.test(src)) return;
    const { from, to } = bodyOf(i);
    const body = lines.slice(from, to).join('\n');
    const k = m[1];
    if (!new RegExp(`\\bsetattr\\s*\\(\\s*[^,]+,\\s*${k}\\s*,`).test(body)) return;
    if (new RegExp(`\\bif\\s+(?:not\\s+)?${k}\\s+(?:not\\s+)?in\\b|\\bif\\s+${k}\\s*(?:==|!=)|\\b${k}\\s+(?:not\\s+)?in\\s+[A-Z_]{3,}|continue\\b`).test(body)) return;
    out.push(at('py/mass-assignment', i + 1, `Every field of ${src.trim().slice(0, 40)} (request input) is copied onto the object with setattr: the caller can set any attribute, a role, owner_id or is_admin included (mass assignment). Copy an explicit allow-list of fields, or validate with a schema that lists them.`));
  });
  // Django @csrf_exempt state-changing views on cookie sessions
  if (/\bcsrf_exempt\b/.test(text) && /\bdjango\b/.test(text)) {
    lines.forEach((l, i) => {
      if (!/^\s*@\s*(?:[\w.]*\.)?csrf_exempt\b/.test(l)) return;
      let j = i + 1; const decos = [l];
      while (j < lines.length && /^\s*@/.test(lines[j])) decos.push(lines[j++]);
      const dm = (lines[j] || '').match(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
      if (!dm) return;
      const { from, to } = bodyOf(j);
      const body = lines.slice(from, to).join('\n');
      const writes = /\.(?:delete|save|create|update|bulk_create|bulk_update|get_or_create|update_or_create|set_password)\s*\(/.test(body);
      const session = decos.some(d => /login_required|permission_required|user_passes_test|staff_member_required/.test(d)) || /\brequest\.(?:user|session)\b/.test(body);
      const tokenAuth = /TokenAuthentication|JWTAuthentication|authentication_classes|HTTP_AUTHORIZATION|request\.headers\s*\[\s*['"]Authorization/.test(body + decos.join('\n'));
      if (!writes || !session || tokenAuth) return;
      out.push(at('py/csrf', i + 1, `${dm[1]}() is marked @csrf_exempt, changes data and recognises its caller by the session cookie: another site can make a signed-in user's browser send this request. Remove @csrf_exempt (send the CSRF token from the page), or authenticate this endpoint with a bearer token instead of the cookie.`));
    });
  }
  return out;
}
const lastWord = (n) => String(n || '').split('.').pop();

/**
 * Round 28 (ruling 2): a Flask / Django signing key written into the code: app.config['SECRET_KEY'] = '...',
 * app.secret_key = '...', SECRET_KEY = '...' (module or config class), config.update(SECRET_KEY='...') and an
 * environment lookup with a literal fallback. Anyone with the code can forge session cookies with it.
 */
const PY_LIT = /^[rRuUbB]{0,2}(['"])((?:\\.|(?!\1).)+)\1/;
const PY_FALLBACK = /^os\.(?:environ\.get|getenv)\s*\(\s*['"][^'"]+['"]\s*,\s*([rRuUbB]{0,2}(['"])(?:\\.|(?!\2).)+\2)\s*\)/;
function pythonSecretKeys(lines, have) {
  const out = [];
  lines.forEach((line, i) => {
    if (have.has(i + 1) || /^\s*#/.test(line)) return;
    const m = line.match(/(?:\[\s*['"]SECRET_KEY['"]\s*\]|\.secret_key|\bSECRET_KEY)\s*(?::\s*str\s*)?=(?!=)\s*/);
    if (!m) return;
    const rest = line.slice(m.index + m[0].length);
    const lit = PY_LIT.exec(rest) || (() => { const f = PY_FALLBACK.exec(rest); return f ? PY_LIT.exec(f[1]) : null; })();
    if (!lit || !lit[2]) return;
    out.push({ ruleId: 'js/hardcoded-secret', line: i + 1, col: m.index + 1, message: 'The Flask / Django SECRET_KEY (the session signing key) is a string literal in the code: anyone with the code can forge session cookies and sign-ins. Read it from the environment with no literal fallback, and rotate it.', snippet: redact(snippetAround(line, m.index)) });
  });
  return out;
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
  const sec = []; const skips = []; scanSecretsInText(rel, text, li, sec, [], skips);
  const res = [...out, ...sec];
  Object.defineProperty(res, 'skips', { value: skips, enumerable: false });
  return res;

}

/** Any other text file: known-format secrets only (the file is still listed as not analysed for code issues). */
export function analyzeSecretsOnly(rel, text) {
  const out = [];
  // review r19 (2): every line, however long (known-format patterns are linear)
  text.split('\n').forEach((line, i) => { for (const k of knownKeys(line)) out.push({ ruleId: 'js/hardcoded-secret', line: i + 1, col: k.index + 1, message: `Looks like a ${k.label}.`, snippet: redact(snippetAround(line, k.index)) }); });
  return out;
}

// ---------- git history ----------
// Review r19 (CRITICAL): the scanned repository's own git config must never run. A repo can set diff textconv / diff
// command / diff.external, core.fsmonitor, filter drivers, gpg.program with log.showSignature, a pager, hooks. So:
//  - only plumbing that never formats a patch: rev-list, log --raw (blob ids, no diff text), cat-file --batch (raw
//    object bytes, no filters, no textconv); added lines are computed here by comparing the old and new blob;
//  - --no-textconv --no-ext-diff on every log, and -c overrides for every command that can name a program;
//  - system and global config are replaced by an empty file the scanner ships; GIT_* variables from the caller are dropped.
const GIT_SAFE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'git-safe');
const EMPTY_CFG = join(GIT_SAFE_DIR, 'empty.gitconfig');
const EMPTY_HOOKS = join(GIT_SAFE_DIR, 'hooks');
const SAFE_C = ['core.fsmonitor=false', `core.hooksPath=${EMPTY_HOOKS}`, 'diff.external=', 'core.pager=cat', 'pager.log=false', 'pager.show=false', 'core.sshCommand=',
  'protocol.allow=never', 'credential.helper=', `core.attributesFile=${EMPTY_CFG}`, 'log.showSignature=false', 'gpg.program=false', 'gpg.ssh.program=false', 'gpg.x509.program=false',
  'core.askPass=', 'core.alternateRefsCommand=', 'core.untrackedCache=false', 'core.quotepath=off', 'color.ui=never', 'log.decorate=false', 'diff.noprefix=false', 'core.splitIndex=false'];
export function safeGit(root, args, { input, timeout = 10_000, maxBuffer = 8 * 1024 * 1024, encoding = 'utf8' } = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(?:GIT_|SSH_ASKPASS$|GCM_)/i.test(k)) env[k] = v;
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: EMPTY_CFG, GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', PAGER: 'cat', GIT_ASKPASS: '', LC_ALL: 'C' });
  const c = SAFE_C.flatMap(x => ['-c', x]);
  return spawnSync('git', ['--no-pager', ...c, ...args], { cwd: root, input: input == null ? undefined : Buffer.from(input), encoding, timeout, maxBuffer, windowsHide: true, env });
}
/**
 * Round 21b (ruling 1): which of `rels` (paths relative to `root`, with forward slashes) git ignores, through the
 * repository's .gitignore files and .git/info/exclude (the repository's own core.excludesFile is replaced by an empty
 * file, and nothing runs: check-ignore reads patterns only). A tracked file is never "ignored". When root is not in a
 * git work tree, or root itself is ignored by its parent repository (a scratch copy under an ignored data folder), no
 * rule applies and the set is empty: every file then counts.
 */
export function gitIgnoredPaths(root, rels) {
  const out = new Set();
  if (!rels.length) return out;
  const ex = ['-c', `core.excludesFile=${EMPTY_CFG}`];
  try {
    const top = safeGit(root, ['rev-parse', '--is-inside-work-tree']);
    if (top.error || top.status !== 0 || top.stdout.trim() !== 'true') return out;
    const self = safeGit(root, [...ex, 'check-ignore', '-q', '--', '.']);
    if (!self.error && self.status === 0) return out;
    const r = safeGit(root, [...ex, 'check-ignore', '--stdin', '-z'], { input: rels.join('\u0000') + '\u0000', timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
    if (r.error || (r.status !== 0 && r.status !== 1)) return out;
    for (const p of String(r.stdout || '').split('\u0000')) if (p) out.add(p.replace(/\\/g, '/'));
  } catch { /* no git: every file counts */ }
  return out;
}

/**
 * Known-format secrets in lines ADDED in the history of the repository that holds `root` (paths under root only).
 * Bounded by `maxCommits` (the most recent, all branches) and `maxBytes` of blob text; every bound that cuts
 * something off is returned in `skipped` with exact counts. Offline: only the local object store is read.
 * A key still present in the working tree is left to the working-tree finding. Returns { findings, ran, note, files, skipped }.
 */
const HISTORY_PICKAXE = 'AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_|glpat-|xox[baprs]-|hooks\\.slack\\.com/services|[sr]k_live_|sk-ant-|sk-[A-Za-z0-9]{32}|AIza[0-9A-Za-z_-]{35}|SG\\.[A-Za-z0-9_-]{16}|npm_[A-Za-z0-9]{30}|pypi-AgE|PRIVATE KEY|eyJ[A-Za-z0-9_-]{10,}\\.eyJ';
const HIST_BLOB_MAX = 1_500_000;
export function scanGitHistory(root, { maxCommits = 1000, timeoutMs = 20_000, currentText = () => null, maxBytes = 64 * 1024 * 1024 } = {}) {
  const none = (note = null) => ({ findings: [], ran: false, note, files: [], skipped: [] });
  const t0 = Date.now(); const left = () => Math.max(1000, timeoutMs - (Date.now() - t0));
  const fail = (what, r) => none(`git history: not read (${what}: ${r.error ? (r.error.code || r.error.message) : `git exit ${r.status}`})`);
  let top;
  try { const r = safeGit(root, ['rev-parse', '--show-prefix']); if (r.error || r.status !== 0) return none(); top = r.stdout.trim(); } catch { return none(); }
  const prefix = top.replace(/\\/g, '/');
  const skipped = [];
  // 1. the commits to search: the most recent maxCommits on all branches; the rest is named, with counts
  const all = safeGit(root, ['rev-list', '--all', '--count'], { timeout: left() });
  const total = Number(String(all.stdout || '').trim()) || 0;
  if (!total) return { findings: [], ran: true, note: 'git history: no commits', files: [], skipped };
  const list = safeGit(root, ['rev-list', '--all', `--max-count=${maxCommits}`], { timeout: left(), maxBuffer: 64 * 1024 * 1024 });
  if (list.error || list.status !== 0) return fail('rev-list', list);
  const revs = list.stdout.split('\n').map(s => s.trim()).filter(s => /^[0-9a-f]{40,64}$/.test(s));
  if (total > revs.length) skipped.push({ file: '.git (history)', reason: `git history: only the ${revs.length} most recent of ${total} commits were searched for secrets; ${total - revs.length} older commits were not read (raise historyMaxCommits to read them)`, kind: 'history', key: 'history truncated' });
  // 2. the ones whose changes touch a key shape (pickaxe without textconv: blob bytes only)
  const cand = safeGit(root, ['log', '--stdin', '--no-walk=unsorted', '--text', '--no-textconv', '--no-ext-diff', '--no-color', '--no-renames', '--format=%H',
 `-G${HISTORY_PICKAXE}`, '--', '.'], { input: revs.join('\n') + '\n', timeout: left(), maxBuffer: 64 * 1024 * 1024 });
  if (cand.error || cand.status !== 0) return fail('log -G', cand);
  const shas = [...new Set(cand.stdout.split('\n').map(s => s.trim()).filter(s => /^[0-9a-f]{40,64}$/.test(s)))];
  if (!shas.length) return { findings: [], ran: true, note: `git history: ${revs.length} of ${total} commits searched; no known-format secret in their changes`, files: [], skipped };
  // 3. which blobs changed (raw: object ids only, no diff text)
  const raw = safeGit(root, ['log', '--stdin', '--no-walk=unsorted', '--no-textconv', '--no-ext-diff', '--no-color', '--no-renames', '--raw', '--no-abbrev', '--format=commit %H %cs', '--', '.'], { input: shas.join('\n') + '\n', timeout: left(), maxBuffer: 64 * 1024 * 1024 });
  if (raw.error || raw.status !== 0) return fail('log --raw', raw);
  const changes = []; let commit = null, date = null;
  for (const line of raw.stdout.split('\n')) {
    if (line.startsWith('commit ')) { const p = line.split(' '); commit = p[1]; date = p[2]; continue; }
    const m = line.match(/^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) ([AMT])\d*\t(.+)$/); if (!m || !commit) continue;
    const path = m[4]; if (prefix && !path.startsWith(prefix)) continue;
    changes.push({ commit, date, old: /^0+$/.test(m[1]) ? null : m[1], neu: m[2], file: prefix ? path.slice(prefix.length) : path });
  }
  // 4. blob sizes, then the bytes (cat-file: no filters, no textconv); size and byte bounds are named
  const ids = [...new Set(changes.flatMap(c => [c.neu, c.old]).filter(Boolean))];
  const chk = safeGit(root, ['cat-file', '--batch-check'], { input: ids.join('\n') + '\n', timeout: left(), maxBuffer: 64 * 1024 * 1024 });
  if (chk.error || chk.status !== 0) return fail('cat-file --batch-check', chk);
  const size = new Map(); for (const l of chk.stdout.split('\n')) { const m = l.match(/^([0-9a-f]+) blob (\d+)$/); if (m) size.set(m[1], Number(m[2])); }
  let budget = maxBytes; const want = []; let tooBig = 0, overBudget = 0;
  for (const id of ids) { const n = size.get(id); if (n === undefined) continue; if (n > HIST_BLOB_MAX) { tooBig++; continue; } if (n > budget) { overBudget++; continue; } budget -= n; want.push(id); }
  if (tooBig) skipped.push({ file: '.git (history)', reason: `git history: ${tooBig} changed file version(s) larger than 1.5 MB were not read`, kind: 'history', key: 'history truncated' });
  if (overBudget) skipped.push({ file: '.git (history)', reason: `git history: ${overBudget} changed file version(s) were not read because the ${Math.round(maxBytes / 1048576)} MB history read limit was reached`, kind: 'history', key: 'history truncated' });
  const blobs = new Map(); const binaryBlobs = new Set();
  if (want.length) {
    const cat = safeGit(root, ['cat-file', '--batch'], { input: want.join('\n') + '\n', timeout: left(), maxBuffer: maxBytes + want.length * 128 + 1024, encoding: 'buffer' });
    if (cat.error || cat.status !== 0) return fail('cat-file --batch', cat);
    const buf = cat.stdout; let i = 0;
    while (i < buf.length) {
      const nl = buf.indexOf(10, i); if (nl < 0) break;
      const head = buf.subarray(i, nl).toString('latin1').match(/^([0-9a-f]+) (\w+) (\d+)$/); if (!head) break;
      const n = Number(head[3]); const body = buf.subarray(nl + 1, nl + 1 + n); i = nl + 1 + n + 1;
      // review r19 (2): a text blob with a stray NUL byte is still text; only a mostly-binary blob is set aside (and named)
      if (head[2] !== 'blob') continue;
      const ctl = body.reduce((n, b) => n + (b < 9 || (b > 13 && b < 32) ? 1 : 0), 0);
      if (ctl <= Math.max(8, body.length * 0.05)) blobs.set(head[1], body.toString('utf8'));
      else binaryBlobs.add(head[1]);
    }
  }
  // binary file versions whose diff touched a key shape: named one by one (path, commit), never dropped silently
  for (const c of changes) if (binaryBlobs.has(c.neu)) skipped.push({ file: `${c.file} (history ${c.commit.slice(0, 7)})`, reason: `git history: this version of ${c.file} in commit ${c.commit.slice(0, 7)} is binary (mostly control bytes); it was not searched for keys`, kind: 'history', key: 'history truncated' });
  // 5. added lines (in the new version, not in the old one) through the known-format key patterns
  const findings = []; const seen = new Set(); const files = new Set();
  for (const c of changes) {
    const now = blobs.get(c.neu); if (now === undefined) continue;
    const before = c.old ? new Set((blobs.get(c.old) ?? '').split('\n')) : new Set();
    now.split('\n').forEach((line, idx) => {
      if (before.has(line)) return;
      for (const k of knownKeys(line)) {
        const key = `${c.file}\u0000${k.value}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const cur = currentText(c.file);
        if (cur && cur.includes(k.value)) continue;               // still in the working tree: that finding covers it
        files.add(c.file);
        findings.push({ ruleId: 'git/secret-in-history', line: idx + 1, col: k.index + 1, severity: 'high', file: c.file,
          message: `In history: a ${k.label} was committed in ${c.commit.slice(0, 7)} (${c.date}) and is still in the git history, though it is no longer in the working tree. Rotate it: removing it from the code does not revoke it, and every clone holds it.`,
          snippet: `${c.commit.slice(0, 7)} ${redact(snippetAround(line, k.index))}` });
      }
    });
  }
  return { findings, ran: true, note: `git history: ${revs.length} of ${total} commits on all branches searched for known-format secrets${findings.length ? `; ${findings.length} secret(s) found only in history` : ''}`, files: [...files], skipped };
}
