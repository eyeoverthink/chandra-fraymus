// Run script written by the app builder: npm start (PORT, default 3000; DB_PATH, default data/app.db;
// STRIPE_WEBHOOK_SECRET, a TEST-mode whsec_... secret).
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createApp } from './app.js';

const port = Number(process.env.PORT) || 3000;
const dbPath = process.env.DB_PATH || 'data/app.db';
if (dbPath !== ':memory:') mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
createApp({ dbPath }).listen(port, () => console.log(`listening on http://localhost:${port}`));
