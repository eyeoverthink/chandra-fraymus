import { domainToUnicode } from 'node:url';
// Round 19 (2026-12-11): a form on a public site may only post to a public https host.
//
// The R19 audit published a clinic site whose request form posted to https://127.0.0.1:8787/api/admin: every visitor's
// browser would have sent the patient's name and phone to its own loopback (or, for a 10.x / 192.168.x host, into the
// visitor's own network). publicUrlProblem refuses, with the field's name, any URL that is not https or whose host is
// loopback, private (RFC 1918, ULA), link-local, CGNAT (100.64/10), unspecified, multicast, broadcast, documentation or
// benchmark space, or a name that never resolves on the public internet (localhost, *.localhost, *.local, *.internal,
// *.lan, *.home.arpa, *.home (round 20: a never-delegated name-collision TLD, like .corp), a single label). IPv4 written in decimal, hex, octal or short form is read the way browsers read
// it (the WHATWG URL parser turns https://2130706433/ and https://0x7f.1/ into 127.0.0.1), and IPv6 forms that embed an
// IPv4 address (::ffff:a.b.c.d mapped, ::a.b.c.d compatible, 64:ff9b::/96 NAT64, 2002::/16 6to4) are judged by that
// address. A name is not resolved here (no network); DNS that points a public name at a private address is the
// receiver's and the deployer's concern.

const v4num = h => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h); if (!m) return null; const p = m.slice(1).map(Number); return p.some(x => x > 255) ? null : ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]; };
const inV4 = (n, base, bits) => { const b = v4num(base); const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0; return ((n & mask) >>> 0) === ((b & mask) >>> 0); };
// [network, prefix bits, what it is]
const V4_BLOCKED = [
  ['0.0.0.0', 8, 'unspecified ("this network")'], ['10.0.0.0', 8, 'private (RFC 1918)'], ['100.64.0.0', 10, 'carrier-grade NAT (RFC 6598)'],
  ['127.0.0.0', 8, 'loopback'], ['169.254.0.0', 16, 'link-local'], ['172.16.0.0', 12, 'private (RFC 1918)'], ['192.0.0.0', 24, 'IETF protocol assignments'],
  ['192.0.2.0', 24, 'documentation'], ['192.88.99.0', 24, '6to4 relay'], ['192.168.0.0', 16, 'private (RFC 1918)'], ['198.18.0.0', 15, 'benchmarking'],
  ['198.51.100.0', 24, 'documentation'], ['203.0.113.0', 24, 'documentation'], ['224.0.0.0', 4, 'multicast'], ['240.0.0.0', 4, 'reserved / broadcast'],
];
function v4Problem(n) { for (const [b, bits, what] of V4_BLOCKED) if (inV4(n, b, bits)) return what; return null; }

/** "fe80::1" → [8 words] or null. Accepts an embedded dotted IPv4 tail. */
function v6words(h) {
  let s = h.replace(/^\[|\]$/g, '').toLowerCase().replace(/%.*$/, '');
  if (!/^[0-9a-f:.]+$/.test(s)) return null;
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (tail) { const n = v4num(tail[1]); if (n == null) return null; s = s.slice(0, -tail[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`; }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const part = x => (x ? x.split(':') : []);
  const a = part(halves[0]), b = halves.length === 2 ? part(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - a.length - b.length : 0;
  if (fill < 0 || (halves.length === 1 && a.length !== 8)) return null;
  const w = [...a, ...Array(fill).fill('0'), ...b];
  if (w.length !== 8 || w.some(x => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return w.map(x => parseInt(x, 16));
}
function v6Problem(w) {
  const embedded = (hi, lo) => ((w[hi] << 16) >>> 0) + w[lo];
  if (w.every(x => x === 0)) return 'unspecified (::)';
  if (w.slice(0, 7).every(x => x === 0) && w[7] === 1) return 'loopback (::1)';
  // IPv4-mapped ::ffff:a.b.c.d, IPv4-compatible ::a.b.c.d, IPv4-translated ::ffff:0:a.b.c.d
  if (w.slice(0, 5).every(x => x === 0) && (w[5] === 0xffff || w[5] === 0)) { const p = v4Problem(embedded(6, 7)); return p ? `${p}, as an IPv4 address inside IPv6` : null; }
  if (w.slice(0, 4).every(x => x === 0) && w[4] === 0xffff && w[5] === 0) { const p = v4Problem(embedded(6, 7)); return p ? `${p}, as an IPv4 address inside IPv6` : null; }
  // round 19 review: the local-use NAT64 prefix 64:ff9b:1::/48 (RFC 8215) only exists inside an operator's network
  if (w[0] === 0x64 && w[1] === 0xff9b && w[2] === 1) return 'local-use NAT64 (64:ff9b:1::/48)';
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every(x => x === 0)) { const p = v4Problem(embedded(6, 7)); return p ? `${p}, through NAT64` : null; }
  if (w[0] === 0x2002) { const p = v4Problem(embedded(1, 2)); return p ? `${p}, through 6to4` : null; }
  if ((w[0] & 0xfe00) === 0xfc00) return 'unique local (fc00::/7, private)';
  if ((w[0] & 0xffc0) === 0xfe80) return 'link-local (fe80::/10)';
  if ((w[0] & 0xffc0) === 0xfec0) return 'site-local (fec0::/10, private)';
  if ((w[0] & 0xff00) === 0xff00) return 'multicast';
  if (w[0] === 0x2001 && w[1] === 0x0db8) return 'documentation (2001:db8::/32)';
  if (w[0] === 0x0100 && w.slice(1, 4).every(x => x === 0)) return 'discard-only (100::/64)';
  return null;
}
// round 19 review: special-use and reserved names (RFC 2606, 6761, 6762, 7686, 8375, 9476, ICANN .internal): none of
// them reaches a public receiver; and the wildcard-DNS helpers that answer with whatever address the name spells
// (127.0.0.1.nip.io, *.localtest.me → 127.0.0.1), which a public form must never post to
// round 22 ruling: example.com, example.net and example.org are documentation names too (RFC 2606 section 3); no form
// receiver, link or address there may ship
const RESERVED_NAMES = [['example.com', 'reserved documentation name (example.com)'], ['example.net', 'reserved documentation name (example.net)'], ['example.org', 'reserved documentation name (example.org)'], ['test', 'reserved test name (.test)'], ['example', 'reserved documentation name (.example)'], ['invalid', 'reserved name that never resolves (.invalid)'], ['onion', 'Tor-only name (.onion)'], ['alt', 'non-DNS name (.alt)'], ['arpa', 'infrastructure name (.arpa)']];
const DNS_HELPERS = ['nip.io', 'sslip.io', 'xip.io', 'localtest.me', 'lvh.me', 'vcap.me', 'lacolhost.com'];
// letters that look like Latin ones (Cyrillic, Greek), so an IDN spelling of localhost is caught too
const CONFUSABLE = { '\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y', '\u0445': 'x', '\u0456': 'i', '\u0458': 'j', '\u0455': 's', '\u04bb': 'h', '\u03bf': 'o', '\u03b1': 'a', '\u03b9': 'i', '\u03ba': 'k', '\u03bd': 'v', '\u03c4': 't', '\u217c': 'l', '\u04cf': 'l' };
const PRIVATE_NAMES = [['localhost', 'loopback name'], ['local', 'mDNS name (.local, never on the public internet)'], ['internal', 'internal name (.internal)'], ['intranet', 'internal name'], ['lan', 'local network name (.lan)'], ['home.arpa', 'home network name (.home.arpa)'], ['corp', 'internal name (.corp)'], ['localdomain', 'loopback name'], ['home', 'home network name (.home, never delegated on the public internet)']];

// round 20 review: the alphabets a host label may use together (Japanese and Korean names mix Han with kana or Hangul,
// and Latin letters; anything else mixed in one label is refused)
const SCRIPTS = ['Latin', 'Cyrillic', 'Greek', 'Armenian', 'Hebrew', 'Arabic', 'Devanagari', 'Bengali', 'Tamil', 'Thai', 'Georgian', 'Han', 'Hiragana', 'Katakana', 'Hangul'].map(n => [n, new RegExp(`\\p{Script=${n}}`, 'u')]);
const MIX_OK = [['Latin', 'Han', 'Hiragana', 'Katakana'], ['Latin', 'Han', 'Hangul']];
/**
 * Round 21: the same check in the site owner's words (R21: a receiver on .example was called "not a public secure (https)
 * web address", which it is; the real reason, a reserved name, was only in the developer line). Null when the URL is fine.
 */
export function publicUrlPlain(url) {
  const why = publicUrlProblem(url, 'url');
  if (!why) return null;
  let host = ''; try { host = new URL(String(url)).hostname; } catch { /* not a URL */ }
  if (/\(it is empty\)/.test(why)) return 'no address is given yet';
  if (/is not an absolute URL|contains a space, quote/.test(why)) return 'that is not a complete web address (it should start with https:// and name the receiving service, with no spaces)';
  if (/http: is refused/.test(why)) return 'it starts with http:, so what visitors send would travel unencrypted; use the address that starts with https://';
  if (/: [a-z0-9+.-]+: is refused/i.test(why)) return 'a form can only send to an address that starts with https://';
  if (/user name or password/.test(why)) return 'it contains a user name or password; use the plain https address of the receiving service';
  if (/never reaches a public receiver/.test(why)) { const tld = (/\((\.[a-z]+)\)/.exec(why) || [])[1]; return `${host || 'that name'} is a reserved name${tld ? ` (${tld})` : ''} used only in examples and tests; it never reaches anyone, so visitors' requests would be lost`; }
  if (/mixes letters from different alphabets/.test(why)) return `${host} mixes letters from different alphabets, a common way to imitate another address`;
  if (/their own device or network/.test(why)) return `${host || 'that address'} is a private or local network address, so visitors' details would go to their own device or network instead of to you`;
  return 'it is not a public secure (https) web address';
}

/**
 * Why this URL cannot receive a public form, or null when it can: the field name leads the message
 * ("requestUrl must be a public https URL: … is loopback"). field defaults to "url".
 */
export function publicUrlProblem(url, field = 'url') {
  const raw = String(url ?? '');
  const head = `${field} must be a public https:// URL`;
  if (!raw.trim()) return `${head} (it is empty)`;
  if (/[\s"'<>`\\]/.test(raw)) return `${head}: it contains a space, quote, backslash or angle bracket (${JSON.stringify(raw.slice(0, 120))}); give the receiver's plain address`;
  let u; try { u = new URL(raw); } catch { return `${head} (${JSON.stringify(raw.slice(0, 120))} is not an absolute URL)`; }
  if (u.protocol !== 'https:') return `${head}: ${u.protocol} is refused (${u.protocol === 'http:' ? 'visitors’ data would travel unencrypted' : 'a form can only post to an https:// receiver'})`;
  if (u.username || u.password) return `${head}: it carries a user name or password (${u.host})`;
  const host = u.hostname.replace(/\.+$/, '').toLowerCase();
  const say = what => `${head}: the host ${u.hostname} is ${what}, so the form would send visitors' details to their own device or network instead of your receiver. Use the receiver's public https address.`;
  const sayName = what => `${head}: the host ${u.hostname} is ${what}; it never reaches a public receiver, so visitors' requests would be lost. Use the receiver's public https address.`;
  if (host.startsWith('[')) { const w = v6words(host); if (!w) return say('not a valid IPv6 address'); const p = v6Problem(w); return p ? say(p) : null; }
  const n = v4num(host);
  if (n != null) { const p = v4Problem(n); return p ? say(p) : null; }
  if (/^[\d.]+$/.test(host) || /^0x/i.test(host)) return say('not a valid address');
  for (const [suffix, what] of PRIVATE_NAMES) if (host === suffix || host.endsWith(`.${suffix}`)) return say(`a ${what}`);
  for (const [suffix, what] of RESERVED_NAMES) if (host === suffix || host.endsWith(`.${suffix}`)) return sayName(`a ${what}`);
  for (const h of DNS_HELPERS) if (host === h || host.endsWith(`.${h}`)) return say(`a wildcard-DNS helper (${h}) that answers with a local or arbitrary address`);
  let uni = host; try { uni = domainToUnicode(host) || host; } catch { /* keep the ASCII form */ }
  const skeleton = [...uni.normalize('NFKC')].map(ch => CONFUSABLE[ch] || ch).join('');
  if (skeleton.split('.').some(l => l === 'localhost')) return say('a look-alike spelling of localhost');
  // round 20 review: a private or reserved name spelled with look-alike letters (forms.l0430n, with a Cyrillic a), and a
  // label that mixes alphabets (p0430ypal.com) — the usual way to imitate another address
  const skel = skeleton.toLowerCase();
  if (skel !== host) {
    for (const [suffix, what] of PRIVATE_NAMES) if (skel === suffix || skel.endsWith(`.${suffix}`)) return say(`a look-alike spelling of a ${what}`);
    for (const [suffix, what] of RESERVED_NAMES) if (skel === suffix || skel.endsWith(`.${suffix}`)) return sayName(`a look-alike spelling of a ${what}`);
  }
  for (const label of uni.normalize('NFKC').split('.')) {
    const scripts = SCRIPTS.filter(([, re]) => re.test(label)).map(([name]) => name);
    if (scripts.length > 1 && !MIX_OK.some(ok => scripts.every(x => ok.includes(x)))) return `${head}: the host ${u.hostname} mixes letters from different alphabets (${scripts.join(' and ')}) in one part of its name, a common way to imitate another address. Use the receiver's real public https address.`;
  }
  if (!host.includes('.')) return say('a single-label name that only resolves on a local network');
  return null;
}

// ── round 22: the site's own public address (canonical, hreflang, sitemap.xml, robots.txt, og:url) ─────────────────
// R22: every deploy told search engines the site lived at https://www.example.com, and the CMS had no control for it.
// The address passes the same checks as a form receiver (public https host, no reserved, private or look-alike name),
// is not a placeholder name people type into templates (yourdomain.com, mysite.net), and has no ?query or #part.
const DOC_DOMAINS = ['example.com', 'example.net', 'example.org'];
const PLACEHOLDER_LABELS = new Set(['yourdomain', 'your-domain', 'yoursite', 'your-site', 'yourwebsite', 'your-website', 'mydomain', 'my-domain', 'mysite', 'my-site', 'yourbusiness', 'your-business', 'yourcompany', 'your-company', 'domainname', 'sitename', 'placeholder']);
/** Why url cannot be the site's public address (developer words), or null. */
export function siteUrlProblem(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return 'siteUrl is not set';
  const why = publicUrlProblem(raw, 'siteUrl');
  if (why) return why;
  const u = new URL(raw);
  if (u.search || u.hash || raw.includes('?') || raw.includes('#')) return `siteUrl must be the address of the site itself, without a ?query or #fragment (${JSON.stringify(raw.slice(0, 120))})`;
  const host = u.hostname.replace(/\.+$/, '').toLowerCase();
  // example.com, example.net and example.org are documentation names (RFC 2606 section 3): a site never lives there.
  // (Form receivers keep the round-19 rule, which lets them through.)
  if (DOC_DOMAINS.some(d => host === d || host.endsWith(`.${d}`))) return `siteUrl: the host ${host} is a reserved documentation name (${DOC_DOMAINS.find(d => host === d || host.endsWith(`.${d}`))}), a placeholder name, not a real address`;
  if (host.split('.').some(l => PLACEHOLDER_LABELS.has(l))) return `siteUrl: the host ${host} is a placeholder name used in templates, not a real address`;
  return null;
}
/** The same in the site owner's words: why this cannot be the site's address (null when it can). */
export function siteUrlPlain(url) {
  const raw = String(url ?? '').trim();
  const why = siteUrlProblem(raw);
  if (!why) return null;
  let host = ''; try { host = new URL(raw).hostname; } catch { /* not a URL */ }
  if (/is not set|\(it is empty\)/.test(why)) return 'no address is given yet';
  if (/is not an absolute URL|contains a space, quote/.test(why)) return 'that is not a complete web address (it starts with https:// and then your site’s name, with no spaces)';
  if (/http: is refused/.test(why)) return 'it starts with http:, but the site is served securely, so its address starts with https://';
  if (/: [a-z0-9+.-]+: is refused/i.test(why)) return 'a website address starts with https://';
  if (/user name or password/.test(why)) return 'it contains a user name or password; give only the site’s address';
  if (/without a \?query/.test(why)) return 'give only the address of the site itself, without a ? or # part';
  if (/never reaches a public receiver|placeholder name/.test(why)) return `${host || 'that name'} is a name used only in examples, templates and tests, not your site's real address`;
  if (/mixes letters from different alphabets/.test(why)) return `${host} mixes letters from different alphabets, a common way to imitate another address`;
  if (/their own device or network|single-label/.test(why)) return `${host || 'that address'} is a private or local network name that nobody else can open`;
  return 'it is not a public secure (https) web address';
}
/** A valid site address as the builder writes it: https://host[/path], no trailing slash (null when it is not valid). */
export function siteUrlNormal(url) {
  if (siteUrlProblem(url)) return null;
  const u = new URL(String(url).trim());
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

/** Round 22 ruling: whether host is a reserved, local or placeholder name that must never ship in a built site. */
export function isPlaceholderHost(host) {
  const h = String(host || '').replace(/\.+$/, '').toLowerCase();
  if (!h) return false;
  const tail = (suffix) => h === suffix || h.endsWith(`.${suffix}`);
  if (RESERVED_NAMES.some(([x]) => tail(x)) || PRIVATE_NAMES.some(([x]) => tail(x)) || DNS_HELPERS.some(tail)) return true;
  return h.split('.').some(l => PLACEHOLDER_LABELS.has(l));
}
/**
 * Round 22 ruling: the placeholder hosts written in text as a web address (//host) or an email address (@host), in the
 * order they appear, each once. Words like "re.test(" or "v1.example" without // or @ are not addresses.
 */
export function placeholderHostsIn(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/(?:\/\/|@)((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62})(?![a-z0-9.-]*[a-z0-9])/gi)) {
    const h = m[1].toLowerCase();
    if (isPlaceholderHost(h) && !out.includes(h)) out.push(h);
  }
  return out;
}
