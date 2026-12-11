// Rule catalogue for `security.scan`. Each rule has a stable id, a severity (critical|high|medium|low), a CWE and help
// text. SARIF levels follow from severity: critical/high -> error, medium -> warning, low -> note.

export const SEVERITY_SCORE = { critical: 9.5, high: 8.0, medium: 5.5, low: 3.0 };
export const SEVERITY_LEVEL = { critical: 'error', high: 'error', medium: 'warning', low: 'note' };
export const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low'];

const R = (id, severity, cwe, name, short, help, tags = []) => ({ id, severity, cwe, name, short, help, tags: ['security', cwe, ...tags] });

export const RULES = [
  R('js/sql-injection', 'high', 'CWE-89', 'SqlInjection', 'SQL built from request input by string interpolation or concatenation.',
    'Pass values as bound parameters (`?` or `$1`) and never splice request data into the query text.', ['injection']),
  R('js/nosql-injection', 'high', 'CWE-943', 'NoSqlInjection', 'Request input reaches a NoSQL query ($where string or a raw filter object).',
    'Never build a $where string from input; cast values to the expected primitive type and use fixed field filters.', ['injection']),
  R('js/command-injection', 'critical', 'CWE-78', 'CommandInjection', 'Request input or an interpolated string reaches child_process exec/spawn with a shell.',
    'Use execFile/spawn with an argument array and shell:false; validate values against an allow-list.', ['injection']),
  R('js/path-traversal', 'high', 'CWE-22', 'PathTraversal', 'Request input is used to build a file path or archive entry target.',
    'Resolve against a fixed base directory, reject paths that leave it, and use path.basename for single file names.', ['filesystem']),
  R('js/ssrf', 'high', 'CWE-918', 'ServerSideRequestForgery', 'Request input chooses the URL of a server-side HTTP request.',
    'Allow-list hosts, resolve and block private ranges, and refuse redirects to unlisted hosts.', ['network']),
  R('js/code-injection', 'critical', 'CWE-94', 'CodeInjection', 'Request input reaches eval, new Function or a vm evaluation.',
    'Do not evaluate input. Parse it as data (JSON) or map it onto a fixed set of operations.', ['injection']),
  R('js/unsafe-eval', 'medium', 'CWE-95', 'UnsafeEval', 'eval or new Function with a non-constant argument.',
    'Replace dynamic evaluation with a parser or a lookup table; eval blocks CSP and widens any later injection.', ['injection']),
  R('js/reflected-xss', 'high', 'CWE-79', 'ReflectedXss', 'Request input is written into an HTTP response body without encoding.',
    'Encode for the output context, send JSON with the right Content-Type, or use a templating engine that escapes by default.', ['xss']),
  R('js/dom-xss', 'medium', 'CWE-79', 'DomXss', 'innerHTML, document.write or a trust-bypass call receives a non-constant value.',
    'Use textContent or a sanitiser such as DOMPurify; avoid bypassSecurityTrust* on data that did not come from your own constants.', ['xss']),
  R('js/open-redirect', 'medium', 'CWE-601', 'OpenRedirect', 'Request input chooses a redirect target.',
    'Redirect only to relative paths or to an exact allow-list of absolute URLs (compare the parsed origin, not a substring).', ['redirect']),
  R('js/xxe', 'high', 'CWE-611', 'XmlExternalEntity', 'Request data is parsed as XML (check that external entities are off).',
    'Disable DTD and external entity loading in the parser and prefer JSON where you can.', ['xml']),
  R('js/hardcoded-secret', 'high', 'CWE-798', 'HardcodedSecret', 'A key, token or signing secret is written into source.',
    'Load secrets from the environment or a secret store and rotate any value that was committed.', ['secrets']),
  R('js/high-entropy-secret', 'medium', 'CWE-798', 'HighEntropySecret', 'A high-entropy string is assigned to a secret-like name.',
    'If this is a credential, move it out of source and rotate it.', ['secrets']),
  R('config/hardcoded-credential', 'medium', 'CWE-798', 'ConfigCredential', 'A config file holds a literal password, token or secret.',
    'Reference an environment variable or secret store instead of a literal.', ['secrets']),
  R('jwt/none-algorithm', 'critical', 'CWE-347', 'JwtNoneAlgorithm', 'JWT verification accepts the "none" algorithm.',
    'Pin algorithms to the one you issue (for example ["HS256"] or ["RS256"]) and never include "none".', ['jwt']),
  R('jwt/weak-secret', 'high', 'CWE-326', 'JwtWeakSecret', 'JWT signed or verified with a short literal secret.',
    'Use at least 32 random bytes from the environment, or an asymmetric key pair.', ['jwt']),
  R('jwt/no-algorithm-pin', 'medium', 'CWE-347', 'JwtNoAlgorithmPin', 'JWT verification does not pin the accepted algorithms.',
    'Pass an explicit `algorithms` list so a forged header cannot pick the algorithm.', ['jwt']),
  R('jwt/ignore-expiration', 'medium', 'CWE-613', 'JwtIgnoreExpiration', 'JWT expiry is ignored.',
    'Remove ignoreExpiration; refresh tokens instead of accepting expired ones.', ['jwt']),
  R('js/weak-hash', 'low', 'CWE-328', 'WeakHash', 'MD5 or SHA-1 used as a hash.',
    'Use SHA-256 or better for integrity, and scrypt, argon2 or bcrypt for passwords.', ['crypto']),
  R('js/cors-wildcard', 'medium', 'CWE-942', 'CorsWildcard', 'CORS allows every origin.',
    'List the exact origins that may call the API; never combine a wildcard with credentials.', ['cors']),
  R('js/cors-reflected-origin', 'high', 'CWE-942', 'CorsReflectedOrigin', 'The request Origin header is echoed back in Access-Control-Allow-Origin (worst with credentials).',
    'Compare the Origin with an exact allow-list and echo only a listed value; never reflect it with Access-Control-Allow-Credentials: true.', ['cors']),
  R('js/prototype-pollution', 'high', 'CWE-1321', 'PrototypePollution', 'A request-chosen key writes into an object, or request data is deep-merged, without a __proto__/constructor guard.',
    'Reject __proto__, constructor and prototype keys, use Map or Object.create(null) for user-keyed data, and use a merge that skips those keys.', ['injection']),
  R('js/directory-listing', 'medium', 'CWE-548', 'DirectoryListing', 'serveIndex exposes a directory listing.',
    'Serve files by exact name from a public folder only; remove directory indexes.', ['exposure']),
  R('express/missing-auth', 'high', 'CWE-306', 'MissingAuth', 'An Express route that writes data has no authentication middleware in its chain.',
    'Put an authentication middleware in the route chain or mount the router behind one, and check the caller owns the object.', ['auth']),
  R('deps/vulnerable-dependency', 'high', 'CWE-1104', 'VulnerableDependency', 'A locked dependency version matches an entry in the bundled advisory snapshot.',
    'Upgrade to the fixed version listed in the finding. The snapshot is partial and offline: also run npm audit.', ['dependencies']),
];

export const RULE_BY_ID = new Map(RULES.map(r => [r.id, r]));
