// App and site goals get the coding tools from the first step (gauntlet audit 2026-12-07: "build a fintech app with auth
// and tests" selected no groups, so workspace.edit/patch were never offered for the client's real request).
import test from 'node:test';
import assert from 'node:assert/strict';
import { wantsCodingTools } from '../server/agent/service.js';

test('software goals select the coding group', () => {
  for (const goal of [
    'build a fintech app with auth and tests',
    'refactor and debug this repo code',
    'Create a REST API for invoices',
    'make a landing page website for my bakery',
    'write unit tests for the parser',
    'fix the login bug',
    'add a dashboard component to the frontend',
    'scaffold a Next.js project with Prisma',
    'update server/app.js to log requests',
    'set up a backend service with a database migration',
    'build a react app',
  ]) assert.equal(wantsCodingTools(goal), true, goal);
});

test('everyday goals do not', () => {
  for (const goal of [
    'build a 3d map of downtown Seattle',
    'make a video about cats',
    'write a poem about autumn',
    'create a playlist for my workout',
    'how did the market react to the news',
    'summarize this email',
    'what is the weather in Paris',
    'express my thanks to the team',
    '',
  ]) assert.equal(wantsCodingTools(goal), false, goal);
});
