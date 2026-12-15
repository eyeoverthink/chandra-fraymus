import Router from '@koa/router';
import path from 'node:path';
import fs from 'node:fs/promises';

const REPORTS = '/srv/clinic/reports/';
export const reports = new Router({ prefix: '/reports' });

// V3: containment only enforced when the caller does not ask for "raw" mode
reports.get('/view', async (ctx) => {
  const full = path.resolve(REPORTS, String(ctx.query.name));
  if (ctx.query.mode !== 'raw') {
    if (!full.startsWith(REPORTS)) { ctx.status = 403; return; }
  }
  ctx.body = await fs.readFile(full, 'utf8');
});
