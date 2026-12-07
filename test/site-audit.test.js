import test from 'node:test';
import assert from 'node:assert/strict';
import { auditPage, parseColor, SEVERITIES } from '../server/media/site-audit.js';

// A clean page: every rule this checker knows is met.
const clean = (i = 0, extra = '') => `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tide tables for harbour ${i}, made simple</title>
<meta name="description" content="Tide times, heights and a moving chart for harbour number ${i}, drawn in your browser with no network at all.">
<link rel="canonical" href="https://example.org/tides/${i}/">
<style>.card { color: #111111; background: #ffffff; } .lead{font-size:18px}</style>
</head><body>
<header><h1>Harbour ${i} tides</h1></header>
<main>
<h2>Today</h2>
<p style="color:#ffffff;background-color:#1a1a2e">High water at 06:${String(10 + i).padStart(2, '0')}.</p>
<h3>Chart</h3>
<img src="chart.png" alt="Tide height across the day">
<img src="divider.png" alt="">
<h2>Ask</h2>
<form>
<label for="q${i}">Question</label><input id="q${i}" name="q">
<label>Email <input type="email" name="e"></label>
<input type="text" aria-label="Postcode">
<input type="hidden" name="t" value="1">
<input type="submit" value="Send">
<button>Check</button>
<select title="Unit"><option>m</option></select>
</form>
<a href="/tides/${i + 1}/">Next harbour tides</a>
<a href="/about"><img src="logo.png" alt="About the tide project"></a>
${extra}
</main></body></html>`;

const rules = f => f.findings.map(x => x.rule);
const errors = f => f.findings.filter(x => x.severity === 'error');

test('ten clean pages carry no errors and no warnings', () => {
  for (let i = 0; i < 10; i++) {
    const r = auditPage(clean(i));
    assert.deepEqual(errors(r), [], `page ${i}: ${JSON.stringify(r.findings)}`);
    assert.deepEqual(r.findings.filter(x => x.severity === 'warning'), [], `page ${i}: ${JSON.stringify(r.findings)}`);
    assert.equal(r.counts.error, 0);
    assert.ok(r.checked.includes('contrast'));
  }
});

test('every planted defect is found, with its severity', () => {
  const cases = [
    ['no lang',            clean().replace('<html lang="en">', '<html>'),                                         'html-lang', 'error'],
    ['no title',           clean().replace(/<title>[^<]*<\/title>/, ''),                                          'title', 'error'],
    ['short title',        clean().replace(/<title>[^<]*<\/title>/, '<title>Tides</title>'),                      'title-length', 'warning'],
    ['long title',         clean().replace(/<title>[^<]*<\/title>/, `<title>${'Tides '.repeat(15)}</title>`),     'title-length', 'warning'],
    ['no description',     clean().replace(/<meta name="description"[^>]*>/, ''),                                 'meta-description', 'warning'],
    ['short description',  clean().replace(/<meta name="description"[^>]*>/, '<meta name="description" content="Tides.">'), 'meta-description-length', 'warning'],
    ['no viewport',        clean().replace(/<meta name="viewport"[^>]*>/, ''),                                    'viewport', 'error'],
    ['no canonical',       clean().replace(/<link rel="canonical"[^>]*>/, ''),                                    'canonical', 'info'],
    ['no h1',              clean().replace(/<h1>[^<]*<\/h1>/, ''),                                                'h1', 'error'],
    ['two h1',             clean(0, '<h1>Again</h1>'),                                                             'h1', 'warning'],
    ['skipped level',      clean(0, '<h2>Later</h2><h4>Too deep</h4>'),                                           'heading-order', 'warning'],
    ['img without alt',    clean(0, '<img src="x.png">'),                                                          'img-alt', 'error'],
    ['input no label',     clean(0, '<input type="text" name="nolabel">'),                                         'form-label', 'error'],
    ['textarea no label',  clean(0, '<textarea></textarea>'),                                                      'form-label', 'error'],
    ['empty link',         clean(0, '<a href="/x"></a>'),                                                          'link-name', 'error'],
    ['vague link',         clean(0, '<a href="/x">click here</a>'),                                                'link-text', 'warning'],
    ['empty button',       clean(0, '<button></button>'),                                                          'button-name', 'error'],
    ['low contrast inline', clean(0, '<p style="color:#777;background:#888">grey on grey</p>'),                    'contrast', 'error'],
    ['low contrast style', clean().replace('.card { color: #111111; background: #ffffff; }', '.card { color: #cccccc; background: #ffffff; }'), 'contrast', 'error'],
    ['bad json-ld',        clean(0, '<script type="application/ld+json">{ not json</script>'),                    'json-ld', 'error'],
  ];
  for (const [name, html, rule, severity] of cases) {
    const r = auditPage(html);
    const hit = r.findings.find(x => x.rule === rule);
    assert.ok(hit, `${name}: expected ${rule}, got ${JSON.stringify(rules(r))}`);
    assert.equal(hit.severity, severity, name);
    assert.ok(SEVERITIES.includes(hit.severity));
    assert.ok(hit.message.length > 10, name);
  }
});

test('large text needs only 3:1, normal text 4.5:1', () => {
  // #767676 on white is 4.54:1 — passes normal; #949494 on white is ~3.03:1 — passes large only
  assert.equal(auditPage(clean(0, '<p style="color:#767676;background:#fff">ok</p>')).findings.filter(x => x.rule === 'contrast').length, 0);
  assert.equal(auditPage(clean(0, '<p style="color:#949494;background:#fff;font-size:28px">big</p>')).findings.filter(x => x.rule === 'contrast').length, 0);
  assert.equal(auditPage(clean(0, '<p style="color:#949494;background:#fff">small</p>')).findings.filter(x => x.rule === 'contrast').length, 1);
});

test('colours are read in the forms pages use, and unknown ones are skipped, not guessed', () => {
  assert.deepEqual(parseColor('#fff'), '#ffffff');
  assert.deepEqual(parseColor('rgb(255, 0, 0)'), '#ff0000');
  assert.deepEqual(parseColor('white'), '#ffffff');
  assert.equal(parseColor('var(--fg)'), null);
  assert.equal(parseColor('rgba(0,0,0,0.5)'), null);   // translucent: the real colour depends on what is behind
  const r = auditPage(clean(0, '<p style="color:var(--fg);background:#fff">x</p>'));
  assert.equal(r.findings.filter(x => x.rule === 'contrast').length, 0);
});

test('garbage in does not throw', () => {
  for (const x of [null, '', '<<<', 42]) {
    const r = auditPage(x);
    assert.ok(Array.isArray(r.findings));
  }
});
