// Round 20, second pass (REVIEW.md): Bicep files were "not scanned" and ARM JSON templates were read but not judged.
// Controller ruling 2: the Azure rules added for Terraform apply to .bicep and ARM JSON (azuredeploy*.json, or any
// .json whose $schema is a deploymentTemplate). My own shapes; the review's targets were not opened.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { scanRepo } from '../server/security/scan.js';
import { hipaaOfRule } from '../server/security/hipaa.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r20b-az-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
const scan = (files) => { const root = join(SCRATCH, `t${n++}`); for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); } return scanRepo(root, { history: false, deps: false }); };
const main = (r) => r.findings.filter(f => f.tier !== 'likely-safe');
const L = (...l) => l.join('\n') + '\n';

const BICEP = L(
  "param location string = resourceGroup().location",
  "resource sa 'Microsoft.Storage/storageAccounts@2023-01-01' = {",
  "  name: 'clinicphi'",
  "  location: location",
  "  kind: 'StorageV2'",
  "  properties: {",
  "    allowBlobPublicAccess: true",
  "    minimumTlsVersion: 'TLS1_0'",
  "    supportsHttpsTrafficOnly: false",
  "  }",
  "}",
  "resource nsg 'Microsoft.Network/networkSecurityGroups@2023-04-01' = {",
  "  name: 'app-nsg'",
  "  location: location",
  "  properties: {",
  "    securityRules: [",
  "      {",
  "        name: 'ssh'",
  "        properties: {",
  "          priority: 100",
  "          direction: 'Inbound'",
  "          access: 'Allow'",
  "          protocol: 'Tcp'",
  "          sourceAddressPrefix: 'Internet'",
  "          sourcePortRange: '*'",
  "          destinationPortRange: '22'",
  "          destinationAddressPrefix: '*'",
  "        }",
  "      }",
  "      {",
  "        name: 'https'",
  "        properties: {",
  "          priority: 110",
  "          direction: 'Inbound'",
  "          access: 'Allow'",
  "          protocol: 'Tcp'",
  "          sourceAddressPrefix: '*'",
  "          destinationPortRange: '443'",
  "        }",
  "      }",
  "    ]",
  "  }",
  "}",
  "resource fw 'Microsoft.Sql/servers/firewallRules@2022-05-01-preview' = {",
  "  name: '${sqlName}/all'",
  "  properties: {",
  "    startIpAddress: '0.0.0.0'",
  "    endIpAddress: '255.255.255.255'",
  "  }",
  "}");

test('bicep: public blob, old TLS, HTTP allowed, NSG open on 22, SQL firewall wide open; 443 is not flagged', () => {
  const r = scan({ 'infra/main.bicep': BICEP });
  assert.ok(!r.skipped.some(s => s.file === 'infra/main.bicep'), 'bicep is read, not skipped');
  const m = main(r);
  const at = (line, re) => m.some(f => f.file === 'infra/main.bicep' && f.line === line && re.test(f.ruleId));
  assert.ok(at(7, /^iac\/public-storage$/), JSON.stringify(m.map(f => `${f.line}:${f.ruleId}`)));
  assert.ok(at(8, /^tls\/weak-protocol$/));
  assert.ok(at(9, /^tls\/disabled$/));
  assert.ok(at(24, /^iac\/open-ingress$/));
  assert.ok(!m.some(f => f.line === 37), 'the 443 rule is a public web port');
  assert.ok(at(48, /^iac\/public-database$/));
  for (const f of m) assert.ok(hipaaOfRule(f.ruleId).length, f.ruleId);
  assert.ok(r.coverage.byLanguage.bicep?.supported, 'bicep counts as a supported language');
});

const ARM = JSON.stringify({
  $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
  contentVersion: '1.0.0.0',
  resources: [
    { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-01-01', name: 'phi', properties: { allowBlobPublicAccess: true, minimumTlsVersion: 'TLS1_1' } },
    { type: 'Microsoft.Sql/servers/firewallRules', apiVersion: '2022-05-01-preview', name: 'sql/all', properties: { startIpAddress: '0.0.0.0', endIpAddress: '255.255.255.255' } },
    { type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-04-01', name: 'nsg', properties: { securityRules: [
      { name: 'rdp', properties: { direction: 'Inbound', access: 'Allow', protocol: 'Tcp', sourceAddressPrefix: '0.0.0.0/0', destinationPortRanges: ['3389', '443'] } },
      { name: 'office', properties: { direction: 'Inbound', access: 'Allow', protocol: 'Tcp', sourceAddressPrefix: '203.0.113.0/24', destinationPortRange: '22' } },
    ] } },
  ],
}, null, 2);

test('ARM JSON (by $schema, any file name): the same Azure rules', () => {
  const r = scan({ 'deploy/clinic.json': ARM });
  const m = main(r).filter(f => f.file === 'deploy/clinic.json');
  const lines = ARM.split('\n');
  const lineOf = (needle, from = 0) => lines.findIndex((l, i) => i >= from && l.includes(needle)) + 1;
  const has = (needle, re) => m.some(f => f.line === lineOf(needle) && re.test(f.ruleId));
  assert.ok(has('"allowBlobPublicAccess": true', /^iac\/public-storage$/), JSON.stringify(m.map(f => `${f.line}:${f.ruleId}`)));
  assert.ok(has('"minimumTlsVersion": "TLS1_1"', /^tls\/weak-protocol$/));
  assert.ok(has('"endIpAddress": "255.255.255.255"', /^iac\/public-database$/));
  assert.ok(has('"sourceAddressPrefix": "0.0.0.0/0"', /^iac\/open-ingress$/));
  assert.ok(!m.some(f => f.line === lineOf('203.0.113.0/24')), 'an office range is not the internet');
});

test('azuredeploy*.json is a template by name; clean templates and ordinary JSON stay clean', () => {
  const clean = ARM.replace('"allowBlobPublicAccess": true', '"allowBlobPublicAccess": false').replace('TLS1_1', 'TLS1_2').replace('"255.255.255.255"', '"10.0.0.5"').replace('"0.0.0.0/0"', '"10.0.0.0/8"');
  const r = scan({ 'azuredeploy.parameters.json': '{ "parameters": {} }', 'azuredeploy.json': clean.replace(/"\$schema": "[^"]*"/, '"$schema": "https://example.org/x.json"'), 'data/rules.json': '{ "direction": "Inbound", "access": "Allow", "sourceAddressPrefix": "*", "destinationPortRange": "22", "allowBlobPublicAccess": true }' });
  assert.deepEqual(main(r).filter(f => /^(?:iac|tls)\//.test(f.ruleId)).map(f => `${f.file}:${f.line}:${f.ruleId}`), []);
  const r2 = scan({ 'azuredeploy.json': ARM.replace(/"\$schema": "[^"]*"/, '"$schema": "https://example.org/x.json"') });
  assert.ok(main(r2).some(f => f.ruleId === 'iac/public-storage'), 'azuredeploy.json is judged by its name');
});
