/**
 * Test: the full board of a wall display
 * Purpose: an administrator lets one paired display show every tile of the overview.
 *          Measured on the real server, through its global gates: the switch is off by
 *          default and only an administrator turns it; on, exactly the modules of
 *          DISPLAY_BOARD_MODULES become readable and nothing becomes writable; private
 *          rows, budget, health and amounts stay out; off counts from the next request.
 *          Its own file, because test:display-account uses up the request limit.
 * Run: npm run test:display-full-board
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { startTestServer, cookieHeader } from './server-ready.js';

const { baseUrl: BASE } = await startTestServer({
  name: 'display-full-board',
  env: { SESSION_SECRET: 'test-display-full-board-secret-min32chars', RATE_LIMIT_MAX_ATTEMPTS: '40' },
});
const db = (await import('../server/db.js')).get();
const { todayKey } = await import('../server/utils/timezone.js');
const { DISPLAY_COOKIE } = await import('../server/services/display-accounts.js');

await fetch(`${BASE}/api/v1/auth/setup`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'admin', display_name: 'Admin', password: 'adminpass123' }),
});

/** @param {string} username @param {string} password */
async function login(username, password) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `login ${username}`);
  const cookie = cookieHeader(res.headers.get('set-cookie'));
  const me = await (await fetch(`${BASE}/api/v1/auth/me`, { headers: { Cookie: cookie } })).json();
  return { cookie, csrfToken: me.csrfToken };
}

/** @typedef {(method: string, path: string, body?: unknown) => Promise<{ status: number, body: any }>} Call */

/** @param {{ cookie: string, csrfToken: string }} session @returns {Call} */
function as(session) {
  const headers = { 'Content-Type': 'application/json', Cookie: session.cookie, 'X-CSRF-Token': session.csrfToken };
  return async (method, path, body) => {
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

/** A request as the tablet sends it: the device cookie and nothing else. @param {string} token @returns {Call} */
function asDisplay(token) {
  return async (method, path, body) => {
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: `${DISPLAY_COOKIE}=${token}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
  };
}

/** @param {string} code */
async function pair(code) {
  const res = await fetch(`${BASE}/api/v1/displays/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const setCookie = String(res.headers.get('set-cookie') || '');
  const match = setCookie.match(new RegExp(`${DISPLAY_COOKIE}=([^;]+)`));
  return { status: res.status, token: match ? decodeURIComponent(match[1]) : null };
}

const admin = as(await login('admin', 'adminpass123'));

test('the full board opens the remaining tiles read-only, for that display alone, and closes again', async () => {
  const { DISPLAY_BOARD_MODULES } = await import('../server/display-scopes.js');
  const paired = async (/** @type {string} */ name) => {
    const id = (await admin('POST', '/displays', { display_name: name })).body.data.id;
    const code = (await admin('POST', `/displays/${id}/pairing-code`, {})).body.data.code;
    return { id, call: asDisplay(String((await pair(code)).token)) };
  };
  const wall = await paired('FullBoard');
  const other = await paired('NarrowBoard');
  const BOARD_READS = ['/meals', '/shopping', '/notes', '/pantry', '/housekeeping/workers', '/waste/occurrences/next', '/schedule/shift-types'];

  db.prepare("INSERT OR REPLACE INTO sync_config (key, value) VALUES ('household_timezone', 'UTC'), ('disabled_modules', '[]')").run();
  const today = todayKey(db);
  assert.equal((await admin('POST', '/meals', { date: today, meal_type: 'dinner', title: 'Board dinner' })).status, 201);
  assert.equal((await admin('POST', '/notes', { title: 'Board note', content: 'for all', visibility: 'all' })).status, 201);
  assert.equal((await admin('POST', '/notes', { title: 'Hidden note', content: 'mine', visibility: 'private' })).status, 201);
  const dinner = (/** @type {any} */ body) => body.todayMeals.some((/** @type {any} */ meal) => meal.title === 'Board dinner');
  const titles = (/** @type {any} */ body) => body.pinnedNotes.map((/** @type {any} */ note) => note.title);

  // Off by default.
  assert.equal((await admin('GET', '/displays')).body.data.find((/** @type {any} */ d) => d.id === wall.id).full_board, false);
  for (const path of BOARD_READS) assert.equal((await wall.call('GET', path)).status, 403, `${path} is closed before`);
  assert.equal(dinner((await wall.call('GET', '/dashboard')).body), false);

  // Only an administrator, only a real boolean, only a real display.
  assert.equal((await wall.call('PATCH', `/displays/${wall.id}`, { full_board: true })).status, 403);
  await admin('POST', '/auth/users', { username: 'nora', display_name: 'Nora', password: 'norapass12345', role: 'member' });
  const nora = as(await login('nora', 'norapass12345'));
  assert.equal((await nora('PATCH', `/displays/${wall.id}`, { full_board: true })).status, 403);
  assert.equal((await admin('PATCH', `/displays/${wall.id}`, { full_board: 'true' })).status, 400);
  assert.equal((await admin('PATCH', '/displays/999999', { full_board: true })).status, 404);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sync_config WHERE key LIKE 'display_full_board:%'").get().n, 0);

  const on = await admin('PATCH', `/displays/${wall.id}`, { full_board: true });
  assert.deepEqual(on.body, { data: { id: wall.id, full_board: true } });
  const list = (await admin('GET', '/displays')).body;
  assert.equal(list.data.find((/** @type {any} */ d) => d.id === wall.id).full_board, true);
  assert.deepEqual(list.board_modules, [...DISPLAY_BOARD_MODULES]);

  const board = (await wall.call('GET', '/dashboard')).body;
  assert.equal(dinner(board), true, 'the meal reaches the overview');
  assert.ok(titles(board).includes('Board note'));
  assert.ok(!titles(board).includes('Hidden note'), 'a private note stays private');
  for (const path of BOARD_READS) assert.equal((await wall.call('GET', path)).status, 200, `${path} is readable`);

  const { modules, widgets, capabilities } = (await wall.call('GET', '/auth/me')).body.permissions;
  for (const key of DISPLAY_BOARD_MODULES) assert.equal(modules[key], 'read', key);
  for (const key of ['budget', 'health', 'documents', 'contacts', 'inventory']) assert.equal(modules[key], 'none', key);
  for (const id of ['meals', 'shopping', 'notes', 'pantry', 'housekeeping', 'waste', 'schedule']) assert.equal(widgets[id], 'allow', id);
  for (const id of ['budget', 'health', 'cycle', 'fasting', 'nutrition']) assert.equal(widgets[id], 'none', id);
  assert.equal(capabilities.housekeeping_view_amounts, 'none', 'no amounts on a wall');

  // Still nothing to write, and nothing outside the list.
  for (const [method, path, body] of /** @type {[string, string, unknown?][]} */ ([
    ['POST', '/meals', { date: today, meal_type: 'lunch', title: 'x' }], ['POST', '/shopping', { name: 'x' }],
    ['POST', '/notes', { content: 'x' }], ['GET', '/budget'], ['GET', '/health/vitals'], ['GET', '/documents'],
    ['GET', '/contacts'], ['GET', '/meals/feed'], ['GET', '/displays'],
  ])) assert.equal((await wall.call(method, path, body)).status, 403, `${method} ${path}`);

  // The other tablet keeps its narrow board.
  assert.equal((await other.call('GET', '/meals')).status, 403);
  assert.equal(dinner((await other.call('GET', '/dashboard')).body), false);

  // Off again from the next request; deleting a display leaves no row behind.
  assert.equal((await admin('PATCH', `/displays/${wall.id}`, { full_board: false })).status, 200);
  assert.equal((await wall.call('GET', '/meals')).status, 403);
  assert.equal(dinner((await wall.call('GET', '/dashboard')).body), false);
  await admin('PATCH', `/displays/${wall.id}`, { full_board: true });
  await admin('DELETE', `/displays/${wall.id}`);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sync_config WHERE key LIKE 'display_full_board:%'").get().n, 0);
});
