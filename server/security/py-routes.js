// Python web routes in the entry-point inventory (round 27, ruling 2: nothing invisible).
//
// The r27 audit put a Flask sidecar that exports SSNs next to a clean Express app: 0 entries, 0 findings, and the
// inventory could still be confirmed. Now every route a Python web framework registers in a scanned file is an entry:
//  - Flask: @app.route / @bp.route / @x.get|post|put|patch|delete (Blueprints included) and app.add_url_rule(path,
//    view_func=fn). A route with no gate decorator, in a file with no before_request hook, whose view reads or changes
//    a data store is a gap (py/missing-auth, high). A gate decorator (login_required, jwt_required, ...) or a hook is
//    not modelled: the entry is "unmodelled", never "gated". A route that touches no data store is "unmodelled" too.
//  - FastAPI: @app.get / @router.post ... are entries; a write analyzePoly already flagged (py/missing-auth) is a gap,
//    the rest are "unmodelled" (FastAPI dependencies are judged for writes only, in analyze-more.js).
//  - Django: path() / re_path() / url() in a file that imports django.urls are "unmodelled" entries.
// Pure text analysis: no target code runs.
import { createHash } from 'node:crypto';

const FLASK = /^\s*(?:from\s+flask\b|import\s+flask\b)/m;
const FASTAPI = /^\s*(?:from\s+fastapi\b|import\s+fastapi\b)/m;
const DJANGO = /^\s*(?:from\s+django\.(?:urls|conf\.urls)\b|import\s+django\.urls\b)/m;
const DECOR = /^([ \t]*)@([A-Za-z_][\w.]*)\s*\.\s*(route|get|post|put|patch|delete|head|options|api_route)\s*\(\s*(?:(?:rule|path)\s*=\s*)?[rbuRBU]*(['"])(.*?)\4([^\n]*)$/;
const GATE_DECOR = /^\s*@[\w.]*(?:login_required|jwt_required|auth_required|requires?_auth\w*|token_required|permission_required|roles?_required|roles?_accepted|admin_required|fresh_jwt_required|verify_jwt\w*|auth\.login_required|http_auth\w*|protected)\b/i;
const HOOK = /^\s*@[\w.]+\.(?:before_request|before_app_request)\b|\.before_request\s*\(|\bdependencies\s*=\s*\[/m;
const DATA = /\.(?:execute|executemany|executescript|fetchall|fetchone|query|filter_by|filter|get_or_404|first_or_404|find|find_one|insert_one|update_one|delete_one|add|commit|delete|save)\s*\(|\.objects\.|\bcursor\s*\(|\bsession\s*\.\s*(?:query|execute|get|add|delete|scalars?)\b|\b(?:SELECT|INSERT|UPDATE|DELETE)\b\s/;

const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;
/** The body of `def name(...)` (its indented lines), or null. */
function defAt(lines, i) {
  const m = /^([ \t]*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(lines[i] || '');
  if (!m) return null;
  const ind = m[1].length;
  let j = i + 1;
  while (j < lines.length && (lines[j].trim() === '' || lines[j].match(/^[ \t]*/)[0].length > ind || /^[ \t]*[)\]]/.test(lines[j]))) j++;
  return { name: m[2], sig: lines[i], body: lines.slice(i + 1, j).join('\n') };
}
const bindOf = (...parts) => createHash('sha256').update(['chandra-py-route-bind/1', ...parts].join('\u0000')).digest('hex').slice(0, 24);

/**
 * Entries (pushed into `authEntries` / `authUnmodelled`) and findings for the Python web routes of one file.
 * `existing` holds the findings analyzePoly already made for this file.
 */
export function pythonRoutes(rel, text, { authEntries = null, authUnmodelled = null, existing = [] } = {}) {
  const t = String(text || '');
  const flask = FLASK.test(t), fastapi = FASTAPI.test(t), django = DJANGO.test(t);
  const out = [];
  if (!flask && !fastapi && !django) return out;
  const lines = t.split('\n');
  const hook = HOOK.test(t);
  const flagged = new Set(existing.filter(f => /\/missing-auth$/.test(f.ruleId)).map(f => f.line));
  const push = (e) => {
    if (authEntries) authEntries.push({ file: rel, kind: 'route', ...e });
    if (e.state === 'unmodelled' && authUnmodelled) authUnmodelled.push({ file: rel, line: e.line, why: e.why });
  };
  const fw = flask ? 'Flask' : 'FastAPI';
  const judge = (line, method, path, def, decorators, how) => {
    const where = `${method} ${path} (${how})`;
    const gateDec = decorators.find(d => GATE_DECOR.test(d));
    const touches = def ? DATA.test(def.body) : false;
    const bind = bindOf(method, path, decorators.join('\n'), def ? def.sig + '\n' + def.body : '');
    if (fastapi && !flask) {
      if (flagged.has(line)) return push({ line, method, path, state: 'gap', why: `${where}: a FastAPI write with no dependency that rejects the caller (see its py/missing-auth finding)`, bind });
      return push({ line, method, path, state: 'unmodelled', why: `${where}: a FastAPI route; its dependencies are not modelled for reads, so access control was not assessed`, bind });
    }
    if (gateDec) return push({ line, method, path, state: 'unmodelled', why: `${where}: ${gateDec.trim()} names a gate, but Python gate decorators are not modelled, so it is not counted as gated`, bind });
    if (hook) return push({ line, method, path, state: 'unmodelled', why: `${where}: the file registers a request hook (before_request or app-wide dependencies) the scanner does not model, so access control was not assessed`, bind });
    if (!def) return push({ line, method, path, state: 'unmodelled', why: `${where}: its view function could not be found in this file, so access control was not assessed`, bind });
    if (!touches) return push({ line, method, path, state: 'unmodelled', why: `${where}: no gate decorator; its view reads no data store the scanner recognises, but Python routes are not fully modelled`, bind });
    push({ line, method, path, state: 'gap', why: `${where}: no login decorator and no before_request hook, and its view ${def.name}() reads or changes a data store`, bind });
    out.push({ ruleId: 'py/missing-auth', severity: 'high', line, col: 1, snippet: (lines[line - 1] || '').trim().slice(0, 200),
      message: `${fw} route ${method} ${path} (${def.name}()) reads or changes data and has no login decorator or before_request hook: any caller reaches it.` });
  };
  if (flask || fastapi) {
    for (let i = 0; i < lines.length; i++) {
      const m = DECOR.exec(lines[i]);
      if (!m) continue;
      const verb = m[3], path = m[5], rest = m[6] || '';
      // the decorator stack below (and above) this one, then the def
      const decorators = [];
      let k = i; while (k > 0 && /^\s*@/.test(lines[k - 1])) { k--; decorators.push(lines[k]); }
      let j = i + 1; while (j < lines.length && (/^\s*@/.test(lines[j]) || lines[j].trim() === '')) { if (/^\s*@/.test(lines[j])) decorators.push(lines[j]); j++; }
      const def = defAt(lines, j);
      let methods = [verb.toUpperCase()];
      if (verb === 'route' || verb === 'api_route') {
        const ms = rest.match(/methods\s*=\s*[[(]([^\])]*)[\])]/);
        methods = ms ? [...ms[1].matchAll(/['"](\w+)['"]/g)].map(x => x[1].toUpperCase()) : ['GET'];
        if (!methods.length) methods = ['GET'];
      }
      for (const method of methods) judge(i + 1, method, path, def, decorators, `${m[2]}.${verb} in ${rel}`);
    }
    // app.add_url_rule('/path', view_func=fn, methods=[...])
    for (const m of t.matchAll(/\b([A-Za-z_][\w.]*)\s*\.\s*add_url_rule\s*\(\s*[rbu]*(['"])(.*?)\2([^)]*)\)/g)) {
      const line = lineOf(t, m.index);
      const fn = (m[4].match(/view_func\s*=\s*([A-Za-z_][\w.]*)/) || m[4].match(/,\s*[^,=]*,\s*([A-Za-z_][\w]*)/) || [])[1];
      const di = fn ? lines.findIndex(l => new RegExp(`^\\s*(?:async\\s+)?def\\s+${fn.split('.').pop()}\\s*\\(`).test(l)) : -1;
      const def = di >= 0 ? defAt(lines, di) : null;
      const decorators = []; if (di > 0) for (let k = di - 1; k >= 0 && /^\s*@/.test(lines[k]); k--) decorators.push(lines[k]);
      const ms = m[4].match(/methods\s*=\s*[[(]([^\])]*)[\])]/);
      const methods = ms ? [...ms[1].matchAll(/['"](\w+)['"]/g)].map(x => x[1].toUpperCase()) : ['GET'];
      for (const method of methods.length ? methods : ['GET']) judge(line, method, m[3], def, decorators, `${m[1]}.add_url_rule in ${rel}`);
    }
  }
  if (django) {
    for (const m of t.matchAll(/(?<![\w.])(path|re_path|url)\s*\(\s*[rbu]*(['"])(.*?)\2\s*,\s*([^,)\n]+)/g)) {
      const line = lineOf(t, m.index);
      const view = m[4].trim();
      if (/^include\s*\(/.test(view)) continue;   // the included urls.py lists its own routes
      push({ line, method: 'ALL', path: m[3], state: 'unmodelled', why: `Django ${m[1]}('${m[3]}', ${view.slice(0, 60)}) in ${rel}: Django views, decorators and middleware are not modelled, so access control was not assessed`, bind: bindOf('ALL', m[3], view) });
    }
  }
  return out;
}
