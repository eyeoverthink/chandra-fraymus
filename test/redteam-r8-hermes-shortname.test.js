// Gauntlet r8 M-2 (2026-12-08): the security job was red on 10 of 11 master pushes because GitHub's Windows runner sets
// TEMP to C:\Users\RUNNER~1\AppData\Local\Temp. Every fixture the r4 Hermes tests made under os.tmpdir() carried that
// 8.3 alias in its typed path, and underRoots() refused it as an "8.3 short name", though the real path (alias expanded)
// was an ordinary allowed folder. Reproduced here with C:\PROGRA~1, which exists on every Windows install with 8.3 on C:.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

const SCRATCH = mkdtempSync(join(os.tmpdir(), 'chandra-r8-short-'));
process.env.CHANDRA_DATA_DIR = join(SCRATCH, 'data');
process.env.HERMES_ROOTS = 'C:/PROGRA~1';   // the root typed through its alias, as the runner's TEMP is
const { underRoots } = await import('../server/hermes/free-tools.js');
const { db } = await import('../server/db.js');
after(() => { try { db.close(); } catch { /* closed */ } rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 3 }); });

const SHORT = 'C:/PROGRA~1';
const hasAlias = process.platform === 'win32' && existsSync(SHORT) && /program files$/i.test(realpathSync.native(SHORT));

test('r8 M-2: a typed path through an existing 8.3 alias is judged by its real (long) path', { skip: !hasAlias && 'no C:\\PROGRA~1 alias here' }, () => {
  const real = underRoots(`${SHORT}/Common Files`);
  assert.match(real, /Program Files[\\/]Common Files$/i);
  // a file that does not exist yet, below the alias, is allowed too (the real ancestor is expanded)
  assert.match(underRoots(`${SHORT}/not-there-yet.json`), /Program Files[\\/]not-there-yet\.json$/i);
});

test('r8 M-2: an 8.3-looking part that does not exist (so cannot be expanded) is still refused', { skip: !hasAlias && 'no alias' }, () => {
  assert.throws(() => underRoots(`${SHORT}/DATA~1/keys.json`), /refused/);
  assert.throws(() => underRoots('C:/Program Files/SECRET~1'), /refused/);
});

test('r8 M-2: secrets are still refused through the alias', { skip: !hasAlias && 'no alias' }, () => {
  assert.throws(() => underRoots(`${SHORT}/.env`), /refused/);
  assert.throws(() => underRoots(`${SHORT}/keys/x.json`), /refused/);
});
