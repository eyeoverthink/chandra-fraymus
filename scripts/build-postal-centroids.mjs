#!/usr/bin/env node
// Rebuild the US ZIP3 / Canadian FSA-district centroids in server/media/postal-centroids.js from official files, once
// the owner has downloaded them (this script never downloads anything):
//
//   US:     2020_Gaz_zcta_national.txt — US Census Bureau ZCTA Gazetteer (public domain, US federal work). Tab-separated
//           with GEOID, INTPTLAT, INTPTLONG columns: https://www.census.gov/geographies/reference-files/time-series/geo/gazetteer-files.html
//   Canada: a CSV with FSA, latitude, longitude columns (e.g. FSA centroids computed from Statistics Canada's Forward
//           Sortation Area boundary file, Open Government Licence – Canada).
//
//   node scripts/build-postal-centroids.mjs --us <gazetteer.txt> --ca <fsa.csv> [--out <file>]
//
// Each ZIP3 / two-character FSA district becomes the mean of its ZCTA / FSA points (unweighted), rounded to 0.01°, in
// the "prefix:lat,lng;" format postal-centroids.js parses. Paste the two strings over US3 and CA2 there and update the
// SOURCE AND LICENCE paragraph.
import { readFileSync, writeFileSync } from 'node:fs';

const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const mean = groups => Object.entries(groups).sort(([a], [b]) => a.localeCompare(b)).map(([k, pts]) => `${k}:${(pts.reduce((s, p) => s + p[0], 0) / pts.length).toFixed(2)},${(pts.reduce((s, p) => s + p[1], 0) / pts.length).toFixed(2)}`).join(';');
const out = {};
if (arg('--us')) {
  const lines = readFileSync(arg('--us'), 'utf8').split(/\r?\n/).filter(Boolean);
  const head = lines[0].split('\t').map(h => h.trim());
  const [g, la, lo] = ['GEOID', 'INTPTLAT', 'INTPTLONG'].map(h => head.indexOf(h));
  if (g < 0 || la < 0 || lo < 0) throw new Error('the US file needs GEOID, INTPTLAT and INTPTLONG columns');
  const groups = {};
  for (const l of lines.slice(1)) { const c = l.split('\t'); const z = c[g].trim(); if (!/^\d{5}$/.test(z)) continue; (groups[z.slice(0, 3)] ||= []).push([Number(c[la]), Number(c[lo])]); }
  out.US3 = mean(groups);
}
if (arg('--ca')) {
  const lines = readFileSync(arg('--ca'), 'utf8').split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(',').map(h => h.trim().toLowerCase());
  const [f, la, lo] = [head.findIndex(h => /fsa|cfsauid/.test(h)), head.findIndex(h => /^lat/.test(h)), head.findIndex(h => /^(lon|lng)/.test(h))];
  if (f < 0 || la < 0 || lo < 0) throw new Error('the Canadian file needs FSA, latitude and longitude columns');
  const groups = {};
  for (const l of lines.slice(1)) { const c = l.split(','); const k = c[f].trim().toUpperCase(); if (!/^[A-Z]\d[A-Z]$/.test(k)) continue; (groups[k.slice(0, 2)] ||= []).push([Number(c[la]), Number(c[lo])]); }
  out.CA2 = mean(groups);
}
if (!Object.keys(out).length) { console.error('give --us <gazetteer.txt> and/or --ca <fsa.csv>'); process.exit(2); }
const text = Object.entries(out).map(([k, v]) => `const ${k} = \`${v}\`;`).join('\n\n') + '\n';
if (arg('--out')) writeFileSync(arg('--out'), text); else process.stdout.write(text);
