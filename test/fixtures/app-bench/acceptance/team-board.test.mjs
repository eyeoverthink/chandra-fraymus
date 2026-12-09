// Hidden acceptance tests: team-board (R8 P3, Quanta-style full-stack spec). Never shown to the model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useApp, call, session, listOf, objOf } from './_lib.mjs';

const app = useApp();
const who = {};
const task = json => objOf(json, 'title');

test('first user is admin, later users member; no password material in replies; duplicate 409, short password 400', async () => {
  const first = await call(app, 'POST', '/api/register', { body: { username: 'ada', password: 'correct horse battery' } });
  assert.equal(first.status, 201);
  assert.equal(objOf(first.json, 'role').role, 'admin');
  assert.doesNotMatch(first.text, /correct horse|"(?:hash|salt|password)"/);
  const second = await call(app, 'POST', '/api/register', { body: { username: 'bob', password: 'correct horse battery' } });
  assert.equal(objOf(second.json, 'role').role, 'member');
  assert.equal((await call(app, 'POST', '/api/register', { body: { username: 'bob', password: 'another password' } })).status, 409);
  assert.equal((await call(app, 'POST', '/api/register', { body: { username: 'shorty', password: 'short' } })).status, 400);
});

test('login sets an HttpOnly session cookie; wrong password 401; /api/me needs the session', async () => {
  const bad = await call(app, 'POST', '/api/login', { body: { username: 'ada', password: 'wrong password!' } });
  assert.equal(bad.status, 401);
  const ok = await call(app, 'POST', '/api/login', { body: { username: 'ada', password: 'correct horse battery' } });
  assert.equal(ok.status, 200);
  assert.match(ok.setCookie ?? '', /HttpOnly/i);
  who.ada = ok.cookie;
  who.bob = await session(app, 'bob');
  who.cy = await session(app, 'cy');
  who.vi = await session(app, 'vi');
  assert.equal(objOf((await call(app, 'GET', '/api/me', { cookie: who.ada })).json, 'username').username, 'ada');
  assert.equal((await call(app, 'GET', '/api/me')).status, 401);
});

test('task routes need a session (401)', async () => {
  assert.equal((await call(app, 'GET', '/api/tasks')).status, 401);
  assert.equal((await call(app, 'POST', '/api/tasks', { body: { title: 'x' } })).status, 401);
});

test('viewer gets 403 creating a task; member creates and lists one; empty title 400', async () => {
  assert.equal((await call(app, 'PUT', '/api/users/vi/role', { cookie: who.bob, body: { role: 'admin' } })).status, 403);
  assert.ok([200, 204].includes((await call(app, 'PUT', '/api/users/vi/role', { cookie: who.ada, body: { role: 'viewer' } })).status));
  assert.equal((await call(app, 'POST', '/api/tasks', { cookie: who.vi, body: { title: 'viewer task' } })).status, 403);
  assert.equal((await call(app, 'POST', '/api/tasks', { cookie: who.bob, body: { title: '' } })).status, 400);
  const made = await call(app, 'POST', '/api/tasks', { cookie: who.bob, body: { title: 'Write the brief' } });
  assert.equal(made.status, 201);
  const t = task(made.json);
  assert.equal(t.title, 'Write the brief'); assert.equal(t.status, 'todo'); assert.equal(t.createdBy, 'bob'); assert.equal(t.assignee ?? null, null);
  who.bobTask = t.id;
  const list = listOf((await call(app, 'GET', '/api/tasks', { cookie: who.vi })).json);
  assert.ok(list.some(x => x.id === t.id && x.title === 'Write the brief'));
});

test('invalid status is 400; a member moves their own task', async () => {
  assert.equal((await call(app, 'PATCH', `/api/tasks/${who.bobTask}`, { cookie: who.bob, body: { status: 'finished' } })).status, 400);
  const moved = await call(app, 'PATCH', `/api/tasks/${who.bobTask}`, { cookie: who.bob, body: { status: 'doing' } });
  assert.equal(moved.status, 200);
  assert.equal(task(moved.json).status, 'doing');
});

test('a member gets 403 moving another member\'s task unless assigned to it; viewer 403; admin may', async () => {
  assert.equal((await call(app, 'PATCH', `/api/tasks/${who.bobTask}`, { cookie: who.cy, body: { status: 'done' } })).status, 403);
  assert.equal((await call(app, 'PATCH', `/api/tasks/${who.bobTask}`, { cookie: who.vi, body: { status: 'done' } })).status, 403);
  const assigned = task((await call(app, 'POST', '/api/tasks', { cookie: who.bob, body: { title: 'Review', assignee: 'cy' } })).json);
  assert.equal(assigned.assignee, 'cy');
  assert.equal((await call(app, 'PATCH', `/api/tasks/${assigned.id}`, { cookie: who.cy, body: { status: 'done' } })).status, 200);
  assert.equal((await call(app, 'PATCH', `/api/tasks/${who.bobTask}`, { cookie: who.ada, body: { status: 'done' } })).status, 200);
});

test('status filter and summary counts', async () => {
  await call(app, 'POST', '/api/tasks', { cookie: who.ada, body: { title: 'Plan' } });
  const done = listOf((await call(app, 'GET', '/api/tasks?status=done', { cookie: who.bob })).json);
  assert.equal(done.length, 2);
  assert.ok(done.every(x => x.status === 'done'));
  const summary = (await call(app, 'GET', '/api/tasks/summary', { cookie: who.vi })).json;
  assert.deepEqual({ todo: summary.todo, doing: summary.doing, done: summary.done }, { todo: 1, doing: 0, done: 2 });
});

test('only admin deletes (204)', async () => {
  assert.equal((await call(app, 'DELETE', `/api/tasks/${who.bobTask}`, { cookie: who.bob })).status, 403);
  assert.equal((await call(app, 'DELETE', `/api/tasks/${who.bobTask}`, { cookie: who.ada })).status, 204);
});

test('unknown task ids are 404 (a deleted task too)', async () => {
  assert.equal((await call(app, 'PATCH', `/api/tasks/${who.bobTask}`, { cookie: who.ada, body: { status: 'todo' } })).status, 404);
  assert.equal((await call(app, 'DELETE', '/api/tasks/999999', { cookie: who.ada })).status, 404);
  assert.equal((await call(app, 'PATCH', '/api/tasks/999999', { cookie: who.bob, body: { status: 'done' } })).status, 404);
});

test('GET / serves the React page', async () => {
  const page = await call(app, 'GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.match(page.text, /id="root"/);
});
