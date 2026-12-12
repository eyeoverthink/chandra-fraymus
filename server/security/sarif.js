// SARIF 2.1.0 writer and a structural validator (required fields only; the full schema is not bundled).
import { RULES, RULE_BY_ID, SEVERITY_SCORE, SEVERITY_LEVEL } from './rules.js';

export const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';

export function toSarif(findings, { root = '', version = '1.0.0', startedAt, endedAt, notes = [], extraRuns = [], skipped = [] } = {}) {
  const ruleIndex = new Map(RULES.map((r, i) => [r.id, i]));
  const rules = RULES.map(r => ({
    id: r.id,
    name: r.name,
    shortDescription: { text: r.short },
    fullDescription: { text: `${r.short} (${r.cwe})` },
    help: { text: r.help, markdown: `${r.help}\n\nCWE: [${r.cwe}](https://cwe.mitre.org/data/definitions/${r.cwe.replace('CWE-', '')}.html)` },
    helpUri: `https://cwe.mitre.org/data/definitions/${r.cwe.replace('CWE-', '')}.html`,
    defaultConfiguration: { level: SEVERITY_LEVEL[r.severity] },
    properties: { tags: r.tags, precision: 'medium', 'security-severity': String(SEVERITY_SCORE[r.severity]), severity: r.severity },
  }));
  const results = findings.map(f => {
    const rule = RULE_BY_ID.get(f.ruleId);
    const sev = f.severity || rule?.severity || 'medium';
    return {
      ruleId: f.ruleId,
      ruleIndex: ruleIndex.get(f.ruleId) ?? -1,
      level: SEVERITY_LEVEL[sev],
      message: { text: f.message },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri: f.file, uriBaseId: '%SRCROOT%' },
          region: { startLine: Math.max(1, f.line), startColumn: Math.max(1, f.col || 1), snippet: { text: f.snippet || '' } },
        },
      }],
      partialFingerprints: { 'primaryLocationLineHash': fingerprint(f) },
      // likely-safe tier: a SARIF note with the reason, never a `suppressions` entry (viewers hide suppressed results)
      ...(f.tier === 'likely-safe' ? { level: 'note', rank: 10 } : {}),
      properties: { severity: sev, 'security-severity': String(SEVERITY_SCORE[sev]), ...(f.tier ? { tier: f.tier, likelySafeBecause: f.likelySafeBecause, originalSeverity: f.originalSeverity } : {}), ...(f.downgradedBecause ? { downgradedBecause: f.downgradedBecause } : {}), ...(f.properties || {}) },
    };
  });
  const run = {
    tool: { driver: { name: 'chandra-security-scan', version, informationUri: 'https://github.com/eyeoverthink/chandra-fraymus', rules } },
    originalUriBaseIds: { '%SRCROOT%': { uri: root ? `file:///${String(root).replace(/\\/g, '/').replace(/^\/+/, '')}/` : 'file:///' } },
    invocations: [{
      executionSuccessful: true,
      startTimeUtc: startedAt, endTimeUtc: endedAt,
      // round 18: every file the scan did not analyse is a notification of its own, with its location
      toolExecutionNotifications: [...notes.map(n => ({ level: 'note', message: { text: n } })),
        ...skipped.map(s => ({ level: 'note', descriptor: { id: 'chandra/not-scanned' }, message: { text: `not scanned: ${s.file} (${s.reason})` }, locations: [{ physicalLocation: { artifactLocation: { uri: s.file, uriBaseId: '%SRCROOT%' } } }] }))],
    }],
    results,
  };
  return { $schema: SARIF_SCHEMA, version: '2.1.0', runs: [run, ...extraRuns] };
}

function fingerprint(f) {
  let h = 2166136261;
  const s = `${f.ruleId}|${f.file}|${(f.snippet || '').replace(/\s+/g, ' ')}`;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return `${h.toString(16)}:1`;
}

/** Structural check against the SARIF 2.1.0 required fields. Returns [] when valid, else error strings. */
export function validateSarif(doc) {
  const errs = [];
  const need = (cond, msg) => { if (!cond) errs.push(msg); };
  need(doc && typeof doc === 'object', 'document must be an object');
  if (!doc || typeof doc !== 'object') return errs;
  need(doc.version === '2.1.0', 'version must be "2.1.0"');
  need(Array.isArray(doc.runs), 'runs must be an array');
  (doc.runs || []).forEach((run, ri) => {
    const at = `runs[${ri}]`;
    need(run && run.tool && run.tool.driver, `${at}.tool.driver required`);
    need(typeof run?.tool?.driver?.name === 'string' && run.tool.driver.name.length > 0, `${at}.tool.driver.name required`);
    const rules = run?.tool?.driver?.rules;
    if (rules !== undefined) {
      need(Array.isArray(rules), `${at}.tool.driver.rules must be an array`);
      const ids = new Set();
      (rules || []).forEach((r, i) => { need(typeof r.id === 'string' && r.id, `${at}.rules[${i}].id required`); need(!ids.has(r.id), `${at}.rules[${i}].id duplicate ${r.id}`); ids.add(r.id);
        if (r.defaultConfiguration?.level !== undefined) need(['none', 'note', 'warning', 'error'].includes(r.defaultConfiguration.level), `${at}.rules[${i}] bad level`); });
    }
    if (run.results !== undefined) {
      need(Array.isArray(run.results), `${at}.results must be an array`);
      (run.results || []).forEach((res, i) => {
        const p = `${at}.results[${i}]`;
        need(res.message && typeof res.message.text === 'string', `${p}.message.text required`);
        if (res.level !== undefined) need(['none', 'note', 'warning', 'error'].includes(res.level), `${p}.level invalid`);
        if (res.ruleIndex !== undefined && res.ruleIndex >= 0) need(rules && rules[res.ruleIndex] && rules[res.ruleIndex].id === res.ruleId, `${p}.ruleIndex does not point at ruleId`);
        for (const [li, loc] of (res.locations || []).entries()) {
          const pl = loc.physicalLocation;
          need(pl && pl.artifactLocation && typeof pl.artifactLocation.uri === 'string', `${p}.locations[${li}].physicalLocation.artifactLocation.uri required`);
          if (pl?.region) need(Number.isInteger(pl.region.startLine) && pl.region.startLine >= 1, `${p}.locations[${li}].region.startLine must be an integer >= 1`);
        }
      });
    }
  });
  return errs;
}
