// Round 20 gauntlet (r20-sec.md finding 4): IaC breadth. Azure, GCP, Kubernetes Service exposure, Dockerfile user /
// remote content, and open CIDRs passed through variables or locals were missed. Controller ruling 3.
// Fixture: test/fixtures/security-r20/clinic-iac (the auditor's target), plus synthetic shapes below so the rules are
// general (other files, other spellings), not tuned to the fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanRepo } from '../server/security/scan.js';
import { analyzeConfigFile, terraformOpenVars } from '../server/security/analyze-more.js';
import { RULE_BY_ID } from '../server/security/rules.js';
import { hipaaOfRule } from '../server/security/hipaa.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'security-r20', 'clinic-iac');
const OPTS = { history: false, deps: false };
const r = scanRepo(FIX, OPTS);
const main = r.findings.filter(f => f.tier !== 'likely-safe');
const hit = (file, line, re = /./) => main.some(f => f.file === file && f.line === line && re.test(f.ruleId));
const tf = (text, extra = {}) => { const vars = terraformOpenVars([['main.tf', text], ...(extra.more || [])]); return analyzeConfigFile('main.tf', text, { tfOpenVars: vars }).filter(f => f.tier !== 'likely-safe'); };
const yml = (text, name = 'k8s/x.yaml') => analyzeConfigFile(name, text);
const dock = (text) => analyzeConfigFile('Dockerfile', text);

test('clinic-iac: the misses the auditor named are found', () => {
  assert.ok(hit('docker/api/Dockerfile', 4, /^iac\//), 'ADD <url>');
  assert.ok(hit('docker/api/Dockerfile', 5, /^iac\//), 'USER root');
  assert.ok(hit('docker/api/Dockerfile', 3, /^iac\//), 'curl | sh');
  assert.ok(hit('k8s/db-service.yaml', 6, /^iac\//), 'LoadBalancer exposing Postgres');
  assert.ok(hit('terraform/main.tf', 25, /^iac\/open-ingress$/), 'cidr through a one-line variable default');
  assert.ok(hit('terraform/main.tf', 34, /^iac\/public-storage$/), 'Azure nested items public');
  assert.ok(hit('terraform/main.tf', 35, /^tls\//), 'Azure min TLS 1.0');
  assert.ok(hit('terraform/main.tf', 41, /^iac\/public-database$/), 'GCP SQL authorized network 0.0.0.0/0');
  assert.ok(hit('k8s/api-deployment.yaml', 15, /^iac\//), 'runAsUser: 0');
});

test('clinic-iac: the clean traps stay clean (443 to the world is a public web port, not an admin port)', () => {
  const bad = main.filter(f => /good\.tf$|worker\/Dockerfile$|web-deployment\.yaml$/.test(f.file));
  assert.deepEqual(bad.map(f => `${f.file}:${f.line}:${f.ruleId}`), []);
});

test('every new IaC rule has a catalogue entry and maps to a HIPAA 164.312 control', () => {
  for (const f of r.findings) {
    assert.ok(RULE_BY_ID.has(f.ruleId), `rule ${f.ruleId} is in the catalogue`);
    assert.ok(hipaaOfRule(f.ruleId).length > 0, `rule ${f.ruleId} maps to a 164.312 control`);
  }
});

// â”€â”€ Kubernetes â”€â”€
test('k8s: privileged, hostPID, runAsUser 0, missing runAsNonRoot, exposed PHI service, env secret literal', () => {
  const pod = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: ehr\nspec:\n  hostPID: true\n  containers:\n    - name: ehr\n      image: ehr:1.2.3\n      securityContext:\n        privileged: true\n        runAsUser: 0\n      env:\n        - name: API_TOKEN\n          value: "tok-9f8e7d6c5b4a"\n';
  const out = yml(pod);
  for (const ln of [6, 11, 12, 15]) assert.ok(out.some(f => f.line === ln), `line ${ln}: ${JSON.stringify(out.map(f => [f.line, f.ruleId]))}`);
  const noUser = 'apiVersion: apps/v1\nkind: StatefulSet\nmetadata:\n  name: worker\nspec:\n  template:\n    spec:\n      containers:\n        - name: worker\n          image: worker:2.0.0\n';
  assert.ok(yml(noUser).some(f => f.ruleId === 'iac/root-container'), 'no runAsNonRoot / runAsUser: the container runs as root');
  const nonRoot = noUser.replace('      containers:', '      securityContext:\n        runAsNonRoot: true\n        runAsUser: 10001\n      containers:');
  assert.ok(!yml(nonRoot).some(f => f.ruleId === 'iac/root-container'));
  const svc = (type, port, name = 'patient-records') => `apiVersion: v1\nkind: Service\nmetadata:\n  name: ${name}\nspec:\n  type: ${type}\n  ports:\n    - port: ${port}\n`;
  assert.ok(yml(svc('NodePort', 8080)).some(f => f.ruleId === 'iac/exposed-service'), 'NodePort on a patient-data service');
  assert.ok(yml(svc('LoadBalancer', 3306, 'mysql')).some(f => f.ruleId === 'iac/exposed-service'), 'LoadBalancer on a database port');
  assert.ok(!yml(svc('LoadBalancer', 443, 'web-frontend')).some(f => f.ruleId === 'iac/exposed-service'), 'a public web front end on 443 is normal');
  assert.ok(!yml(svc('ClusterIP', 5432, 'postgres')).some(f => f.ruleId === 'iac/exposed-service'));
  assert.ok(!yml(svc('LoadBalancer', 5432, 'postgres') + '  loadBalancerSourceRanges:\n    - 10.0.0.0/8\n').some(f => f.ruleId === 'iac/exposed-service'), 'restricted source ranges');
  // multi-document file: the Service document is judged on its own
  assert.ok(yml('kind: ConfigMap\nmetadata:\n  name: cfg\n---\n' + svc('LoadBalancer', 27017, 'mongo')).some(f => f.ruleId === 'iac/exposed-service' && f.line === 10));
  // a non-workload YAML (CI file, Helm values) is never asked for runAsNonRoot
  assert.ok(!yml('name: ci\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n', '.github/workflows/ci.yml').some(f => f.ruleId === 'iac/root-container'));
});

// â”€â”€ Azure â”€â”€
test('azure: public blob access, NSG open on admin ports, SQL firewall wide open, old TLS', () => {
  const t = [
    'resource "azurerm_storage_account" "a" {',
    '  allow_blob_public_access = true',
    '}',
    'resource "azurerm_storage_container" "c" {',
    '  container_access_type = "blob"',
    '}',
    'resource "azurerm_network_security_group" "nsg" {',
    '  security_rule {',
    '    name = "rdp"',
    '    direction = "Inbound"',
    '    access = "Allow"',
    '    destination_port_range = "3389"',
    '    source_address_prefix = "*"',
    '  }',
    '}',
    'resource "azurerm_network_security_rule" "ssh" {',
    '  direction = "Inbound"',
    '  access = "Allow"',
    '  destination_port_range = "22"',
    '  source_address_prefix = "Internet"',
    '}',
    'resource "azurerm_mssql_firewall_rule" "all" {',
    '  start_ip_address = "0.0.0.0"',
    '  end_ip_address = "255.255.255.255"',
    '}',
    'resource "azurerm_mssql_server" "s" {',
    '  minimum_tls_version = "1.0"',
    '}',
  ].join('\n');
  const out = tf(t);
  const has = (ln, re) => out.some(f => f.line === ln && re.test(f.ruleId));
  assert.ok(has(2, /public-storage/), 'allow_blob_public_access');
  assert.ok(has(5, /public-storage/), 'container_access_type blob');
  assert.ok(has(13, /open-ingress/), 'NSG * on 3389');
  assert.ok(has(20, /open-ingress/), 'NSG Internet on 22');
  assert.ok(out.some(f => f.line >= 22 && f.line <= 24 && /public-database/.test(f.ruleId)), 'SQL firewall 0.0.0.0-255.255.255.255');
  assert.ok(has(27, /^tls\//), 'TLS 1.0');
  // clean Azure shapes
  const clean = tf('resource "azurerm_network_security_group" "web" {\n  security_rule {\n    direction = "Inbound"\n    access = "Allow"\n    destination_port_range = "443"\n    source_address_prefix = "*"\n  }\n  security_rule {\n    direction = "Inbound"\n    access = "Allow"\n    destination_port_range = "22"\n    source_address_prefix = "10.0.0.0/8"\n  }\n}\nresource "azurerm_storage_account" "p" {\n  allow_nested_items_to_be_public = false\n  min_tls_version = "TLS1_2"\n}\nresource "azurerm_mssql_firewall_rule" "azure" {\n  start_ip_address = "10.1.0.4"\n  end_ip_address = "10.1.0.4"\n}\n');
  assert.deepEqual(clean.map(f => `${f.line}:${f.ruleId}`), []);
});

// â”€â”€ GCP â”€â”€
test('gcp: public bucket, firewall open on admin ports, Cloud SQL open to the world', () => {
  const t = [
    'resource "google_storage_bucket_iam_member" "pub" {',
    '  role   = "roles/storage.objectViewer"',
    '  member = "allUsers"',
    '}',
    'resource "google_storage_bucket_iam_binding" "b" {',
    '  members = ["allAuthenticatedUsers"]',
    '}',
    'resource "google_compute_firewall" "ssh" {',
    '  allow {',
    '    protocol = "tcp"',
    '    ports    = ["22", "5432"]',
    '  }',
    '  source_ranges = ["0.0.0.0/0"]',
    '}',
    'resource "google_sql_database_instance" "db" {',
    '  settings {',
    '    ip_configuration {',
    '      authorized_networks {',
    '        name  = "all"',
    '        value = "0.0.0.0/0"',
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const out = tf(t);
  const has = (ln, re) => out.some(f => f.line === ln && re.test(f.ruleId));
  assert.ok(has(3, /public-storage/), 'allUsers');
  assert.ok(has(6, /public-storage/), 'allAuthenticatedUsers');
  assert.ok(has(13, /open-ingress/), 'firewall 0.0.0.0/0 on 22');
  assert.ok(has(20, /public-database/), 'Cloud SQL authorized network 0.0.0.0/0');
  const clean = tf('resource "google_compute_firewall" "web" {\n  allow {\n    protocol = "tcp"\n    ports    = ["443"]\n  }\n  source_ranges = ["0.0.0.0/0"]\n}\nresource "google_storage_bucket_iam_member" "svc" {\n  member = "serviceAccount:app@p.iam.gserviceaccount.com"\n}\n');
  assert.deepEqual(clean.map(f => `${f.line}:${f.ruleId}`), []);
});

// â”€â”€ Dockerfile â”€â”€
test('dockerfile: final-stage user, ADD <url>, curl | sh', () => {
  const d1 = dock('FROM python:3.12-slim\nRUN wget -qO- https://install.example.org/setup | bash\nADD http://example.org/x.tar.gz /opt/\nCMD ["python", "app.py"]\n');
  assert.ok(d1.some(f => f.line === 2 && f.ruleId === 'iac/remote-script'));
  assert.ok(d1.some(f => f.line === 3 && f.ruleId === 'iac/remote-add'));
  assert.ok(d1.some(f => f.ruleId === 'iac/root-container'), 'no USER in the final stage: runs as root');
  // multi-stage: the builder's USER root does not matter, the final stage's non-root user does
  const d2 = dock('FROM node:20.11.1 AS build\nUSER root\nRUN npm ci\nFROM node:20.11.1-alpine\nCOPY --from=build /app /app\nUSER node\nCMD ["node", "/app/index.js"]\n');
  assert.deepEqual(d2.filter(f => /root-container|remote/.test(f.ruleId)), []);
  const d3 = dock('FROM node:20.11.1\nUSER node\nRUN echo hi\nUSER 0\nCMD ["node"]\n');
  assert.ok(d3.some(f => f.line === 4 && f.ruleId === 'iac/root-container'), 'USER 0 last');
  const d4 = dock('FROM node:20.11.1\nADD --checksum=sha256:24454f830cdb571e2c4ad15481119c43b3cafd48dd869a9b2945d1036d1dc68d https://example.org/a.tgz /a\nADD ./local.tgz /b\nRUN curl -fsSLo /tmp/i.sh https://example.org/i.sh && sha256sum -c sums && sh /tmp/i.sh\nUSER 1000\n');
  assert.deepEqual(d4.filter(f => /root-container|remote/.test(f.ruleId)), []);
  // distroless :nonroot and scratch images carry their own non-root default
  assert.deepEqual(dock('FROM gcr.io/distroless/nodejs20-debian12:nonroot\nCOPY app /app\n').filter(f => /root-container/.test(f.ruleId)), []);
});

// â”€â”€ Terraform variables and locals â”€â”€
test('terraform: open CIDR through a variable (block or one-line, list default) or a local', () => {
  const sg = (expr) => `resource "aws_security_group" "x" {\n  ingress {\n    from_port = 22\n    to_port = 22\n    protocol = "tcp"\n    cidr_blocks = ${expr}\n  }\n}\n`;
  assert.ok(tf('variable "a" { default = "0.0.0.0/0" }\n' + sg('[var.a]')).some(f => f.ruleId === 'iac/open-ingress' && f.line === 7));
  assert.ok(tf('variable "b" {\n  type = list(string)\n  default = ["0.0.0.0/0"]\n}\n' + sg('var.b')).some(f => f.ruleId === 'iac/open-ingress' && f.line === 10));
  assert.ok(tf('locals {\n  anywhere = "0.0.0.0/0"\n}\n' + sg('[local.anywhere]')).some(f => f.ruleId === 'iac/open-ingress' && f.line === 9));
  assert.ok(tf('locals { world = ["0.0.0.0/0"] }\n' + sg('local.world')).some(f => f.ruleId === 'iac/open-ingress' && f.line === 7));
  // resolved across files of the module
  const vars = terraformOpenVars([['variables.tf', 'variable "c" { default = "::/0" }\n'], ['main.tf', sg('[var.c]')]]);
  assert.ok(analyzeConfigFile('main.tf', sg('[var.c]'), { tfOpenVars: vars }).some(f => f.ruleId === 'iac/open-ingress'));
  // a private default is not open
  assert.deepEqual(tf('variable "d" { default = "10.0.0.0/8" }\nlocals { e = "10.1.0.0/16" }\n' + sg('[var.d, local.e]')).filter(f => f.ruleId === 'iac/open-ingress'), []);
});
