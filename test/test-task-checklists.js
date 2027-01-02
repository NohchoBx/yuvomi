/**
 * Test: the routine board - GET and POST /tasks/checklists, and what ticking a
 *       step and the whole list pays. Runs against the real server
 *       (test/server-ready.js), so gates, CSRF and sessions are the real ones.
 * Run: npm run test:task-checklists
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { startTestServer, cookieHeader } from './server-ready.js';
import { routineMoment, routineWeekdays, weekdaysRule } from '../public/shared/routine.ts';

const { baseUrl: BASE } = await startTestServer({
  name: 'task-checklists',
  env: { SESSION_SECRET: 'test-task-checklists-secret-min-32-chars', RATE_LIMIT_MAX_ATTEMPTS: '1000' },
});
const db = (await import('../server/db.js')).get();
const { DISPLAY_COOKIE } = await import('../server/services/display-accounts.js');

const PASSWORD = 'password-for-tests-1';

/** @param {string} cookie @param {string} [csrf] */
function caller(cookie, csrf = '') {
  /** @param {string} method @param {string} path @param {unknown} [body] */
  return async (method, path, body) => {
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method,
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json, data: json?.data, headers: res.headers };
  };
}

/** @param {string} username */
async function signIn(username) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: PASSWORD }),
  });
  assert.equal(res.status, 200, `login ${username}`);
  const cookie = cookieHeader(res.headers.get('set-cookie'));
  const me = (await caller(cookie)('GET', '/auth/me')).body;
  return Object.assign(caller(cookie, me.csrfToken), { id: Number(me.user.id) });
}

await fetch(`${BASE}/api/v1/auth/setup`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'anna', display_name: 'Anna', password: PASSWORD }),
});
const anna = await signIn('anna');
/** @param {string} username */
async function addMember(username) {
  const res = await anna('POST', '/auth/users', { username, display_name: username, password: PASSWORD, role: 'member', family_role: 'child' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return signIn(username);
}
const emma = await addMember('emma');
const leo = await addMember('leo');
for (const child of [emma, leo]) {
  assert.equal((await anna('PUT', `/rewards/participants/${child.id}`, { enabled: true })).status, 200);
}

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
/** @param {Record<string, unknown>} [over] */
const teeth = (over = {}) => ({
  user_ids: [emma.id, leo.id], title: 'Teeth', moment: 'evening', weekdays: EVERY_DAY, bonus: 3,
  steps: [{ title: 'Brush', points: 2 }, { title: 'Floss', points: 1 }], ...over,
});
/** @param {typeof anna} [as] */
const board = async (as = anna) => (await as('GET', '/tasks/checklists')).data;
/** @param {any} data @param {number} userId @param {string} [title] */
const listOf = (data, userId, title = 'Teeth') => data.lists.find((/** @type {any} */ l) => l.title === title && l.user_ids.includes(userId));
/** @param {any} data @param {string} [title] */
const routineOf = (data, title = 'Teeth') => data.routines.find((/** @type {any} */ r) => r.title === title);
/** @param {number} id */
const balance = async (id) => (await anna('GET', '/rewards/overview')).data.balances.find((/** @type {any} */ b) => b.id === id).balance;
/** A paired tablet, with the cookies and the CSRF token a browser would carry. */
async function pairedTablet() {
  const id = (await anna('POST', '/displays', { display_name: 'Kitchen' })).data.id;
  const { code } = (await anna('POST', `/displays/${id}/pairing-code`, {})).data;
  const paired = await fetch(`${BASE}/api/v1/displays/pair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
  });
  const token = String(paired.headers.get('set-cookie')).match(new RegExp(`${DISPLAY_COOKIE}=([^;]+)`))?.[1];
  const first = await caller(`${DISPLAY_COOKIE}=${token}`)('GET', '/preferences');
  return caller(`${DISPLAY_COOKIE}=${token}; ${cookieHeader(first.headers.get('set-cookie'))}`, first.headers.get('x-csrf-token') ?? '');
}
const wipe = () => db.exec('DELETE FROM tasks; DELETE FROM reward_ledger;');

test('moment and weekdays survive the way through the stored rule', () => {
  assert.deepEqual([routineMoment('07:30'), routineMoment('14:00'), routineMoment(null)], ['morning', 'evening', 'day']);
  for (const days of [EVERY_DAY, [0, 1, 2, 3, 4], [6]]) assert.deepEqual(routineWeekdays(weekdaysRule(days)), days);
  assert.equal(routineWeekdays('FREQ=MONTHLY'), null);
  assert.equal(routineWeekdays('FREQ=DAILY;INTERVAL=2'), null);
});

test('one save gives each person a list, and the form shows them as one routine', async () => {
  wipe();
  assert.equal((await anna('POST', '/tasks/checklists', teeth())).status, 200);
  const data = await board();
  assert.deepEqual(data.members.map((/** @type {any} */ m) => m.id), [emma.id, leo.id]);
  const list = listOf(data, emma.id);
  assert.equal(list.moment, 'evening');
  assert.equal(list.bonus, 3);
  assert.deepEqual(list.steps.map((/** @type {any} */ s) => [s.title, s.points, s.done]), [['Brush', 2, false], ['Floss', 1, false]]);
  assert.equal(data.routines.length, 1);
  assert.deepEqual(routineOf(data).user_ids, [emma.id, leo.id]);
});

test('each step pays, the finished list pays the bonus, and it stays on the board for the day', async () => {
  wipe();
  await anna('POST', '/tasks/checklists', teeth());
  const list = listOf(await board(), emma.id);
  for (const step of list.steps) {
    assert.equal((await emma('PATCH', `/tasks/${step.id}/status`, { status: 'done', done_by_user_id: emma.id })).status, 200);
  }
  assert.equal(await balance(emma.id), 3);
  assert.equal((await emma('PATCH', `/tasks/${list.id}/status`, { status: 'done', done_by_user_id: emma.id })).status, 200);
  assert.equal(await balance(emma.id), 6);
  assert.equal(await balance(leo.id), 0);

  const after = await board();
  const mine = after.lists.filter((/** @type {any} */ l) => l.user_ids.includes(emma.id));
  assert.equal(mine.length, 1, 'tomorrow’s turn is not on the board yet');
  assert.ok(mine[0].done);
  assert.deepEqual(routineOf(after).user_ids.toSorted(), [emma.id, leo.id].toSorted(), 'the next turn is the one to edit');

  // Taken back: the routine first, then a step.
  await emma('PATCH', `/tasks/${list.id}/status`, { status: 'open' });
  await emma('PATCH', `/tasks/${list.steps[0].id}/status`, { status: 'open' });
  assert.equal(await balance(emma.id), 1);
  const open = (await board()).lists.filter((/** @type {any} */ l) => l.user_ids.includes(emma.id));
  assert.equal(open.length, 1);
  assert.deepEqual(open[0].steps.map((/** @type {any} */ s) => s.done), [false, true]);
});

test('editing keeps what is ticked, and moves people in and out', async () => {
  wipe();
  await anna('POST', '/tasks/checklists', teeth());
  const before = await board();
  const list = listOf(before, emma.id);
  await emma('PATCH', `/tasks/${list.steps[0].id}/status`, { status: 'done', done_by_user_id: emma.id });
  // Ticking is no difference between two people's routines.
  const routine = routineOf(await board());
  assert.equal(routine.task_ids.length, 2);

  const res = await anna('POST', '/tasks/checklists', teeth({
    task_ids: routine.task_ids, user_ids: [emma.id, anna.id], title: 'Teeth and face', bonus: 5,
    steps: [{ title: 'Brush well', points: 4, was: 'Brush' }, { title: 'Wash face', points: 1 }],
  }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const data = await board();
  assert.equal(listOf(data, leo.id, 'Teeth and face'), undefined);
  const mine = listOf(data, emma.id, 'Teeth and face');
  assert.equal(mine.id, list.id);
  assert.deepEqual(mine.steps.map((/** @type {any} */ s) => [s.title, s.points, s.done]), [['Brush well', 4, true], ['Wash face', 1, false]]);
  assert.equal(await balance(emma.id), 2, 'points already earned stay as earned');
  assert.ok(listOf(data, anna.id, 'Teeth and face'));
});

test('a routine of other weekdays waits for its day', async () => {
  wipe();
  const today = new Date(`${(await board()).today}T00:00:00Z`).getUTCDay();
  await anna('POST', '/tasks/checklists', teeth({ weekdays: [(today + 6 + 2) % 7] }));
  const data = await board();
  assert.equal(data.lists.length, 0);
  assert.equal(data.routines.length, 1);
  assert.deepEqual(data.members.length, 2);
});

test('children tick but do not set points', async () => {
  wipe();
  await anna('POST', '/tasks/checklists', teeth());
  const { task_ids } = routineOf(await board());
  assert.deepEqual((await board(emma)).routines, []);
  assert.equal((await emma('POST', '/tasks/checklists', teeth({ task_ids, bonus: 500 }))).status, 403);
  assert.equal(routineOf(await board()).bonus, 3);
});

test('what no longer fits is refused and changes nothing', async () => {
  wipe();
  await anna('POST', '/tasks/checklists', teeth());
  const { task_ids } = routineOf(await board());
  await emma('PATCH', `/tasks/${listOf(await board(), emma.id).id}/status`, { status: 'done', done_by_user_id: emma.id });
  const late = await anna('POST', '/tasks/checklists', teeth({ task_ids, title: 'Other' }));
  assert.equal(late.status, 409);
  assert.equal(late.body.reason, 'tasks_checklist_changed');
  assert.equal((await anna('POST', '/tasks/checklists', teeth({ task_ids: [999999] }))).status, 404);
  assert.equal(routineOf(await board(), 'Other'), undefined);
  for (const wrong of [{ title: '  ' }, { user_ids: [] }, { user_ids: [999999] }, { weekdays: [] }, { weekdays: [7] },
    { moment: 'noon' }, { steps: [] }, { steps: [{ title: ' ', points: 1 }] }, { bonus: -1 }]) {
    assert.equal((await anna('POST', '/tasks/checklists', teeth(wrong))).status, 400, JSON.stringify(wrong));
  }
});

test('a private routine stays out of other people’s board', async () => {
  wipe();
  await anna('POST', '/tasks', {
    title: 'Secret', visibility: 'private', assigned_to: [anna.id], is_recurring: true, recurrence_rule: 'FREQ=DAILY', is_routine: true,
  });
  assert.ok(listOf(await board(), anna.id, 'Secret'));
  assert.equal((await board(emma)).lists.length, 0);
});

test('a wall tablet sees the lists, ticks a step for a child, and sets nothing up', async () => {
  wipe();
  await anna('POST', '/tasks/checklists', teeth());
  const { task_ids } = routineOf(await board());
  const tablet = await pairedTablet();
  const seen = await tablet('GET', '/tasks/checklists');
  assert.equal(seen.status, 200);
  assert.deepEqual(seen.data.routines, []);
  const list = listOf(seen.data, leo.id);
  for (const id of [...list.steps.map((/** @type {any} */ s) => s.id), list.id]) {
    const res = await tablet('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: leo.id });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  assert.equal(await balance(leo.id), 6);
  assert.equal((await tablet('POST', '/tasks/checklists', teeth({ task_ids }))).status, 403);
});
