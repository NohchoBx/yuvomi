/**
 * Module: Tasks (checklists)
 * Purpose: the routine board - per person the routines that are on today, with
 *          their steps and points - and saving one routine for several people at
 *          once. A checklist is no kind of its own: it is a routine (#1713) with
 *          sub-steps, one task per person, the steps' points on the steps and the
 *          bonus on the routine. Ticking goes through PATCH /:id/status like
 *          everywhere else, so points, history and wall displays keep their one rule.
 */

import { rowVisible, taskReader, taskVisibleWhere } from '../../authorize/index.ts';
import * as db from '../../db.js';
import { withTx } from '../../db/tx.ts';
import { validateRequest } from '../../api/validate-request.ts';
import { isDisplayRequest } from '../../services/display-acting.js';
import { householdMemberSql, isHouseholdMember, memberOrderSql, nonMemberMessage } from '../../services/household-members.js';
import { personAvatarUrlSql } from '../../services/person-avatar.js';
import { carryReminders } from '../../services/routines.ts';
import { sqlInList } from '../../utils/sql-in-list.ts';
import { daysBetweenDateKeys, householdTimeZone, shiftDateKey, utcToWall } from '../../utils/timezone.js';
import { MOMENT_TIMES, routineMoment, routineWeekdays, weekdaysRule } from '../../../public/shared/routine.ts';
import type { RoutineMoment } from '../../../public/shared/routine.ts';
import { LOCKED_ERROR, clampPoints, loadTaskCategories, mayEditTaskDefinition, setAssignments, todayInHouseholdZone } from './core.ts';
import { subtasksOf } from './detach.ts';

type Step = { id: number; title: string; status: string; points: number };
type Routine = {
  id: number; title: string; status: string; due_date: string; due_time: string | null;
  recurrence_rule: string; points: number; visibility: string; locked: number; created_by: number;
  parent_task_id: null; user_ids: number[]; steps: Step[]; hidden_steps: number;
};

/** What the form holds of one routine. `task_ids` are the open turns behind it, one per person. */
type Definition = {
  task_ids: number[]; user_ids: number[]; title: string; moment: RoutineMoment;
  weekdays: number[]; bonus: number; steps: { title: string; points: number }[];
};

const NOT_FOUND = { error: 'Task not found.', code: 404, reason: 'tasks_task_not_found' };

/**
 * The routines the board is made of: every open turn, and the turns somebody
 * finished today - ticking off creates the next turn at once, and without the
 * finished one a completed list would vanish under the child's finger.
 */
function loadRoutines(req: any, today: string): Routine[] {
  const d = db.get();
  const reader = taskReader(req);
  const zone = householdTimeZone(d);
  const rows = d.prepare(`
    SELECT t.id, t.title, t.status, t.due_date, t.due_time, t.recurrence_rule, t.points, t.visibility,
           t.locked, t.created_by, t.parent_task_id, c.completed_at,
           (SELECT COUNT(*) FROM tasks h WHERE h.parent_task_id = t.id AND NOT (${taskVisibleWhere(reader, 'h')})) AS hidden_steps
      FROM tasks t LEFT JOIN task_completions c ON c.task_id = t.id
     WHERE t.is_routine = 1 AND t.parent_task_id IS NULL AND t.archived_at IS NULL
       AND (t.status != 'done' OR c.completed_at >= @since)
       AND ${taskVisibleWhere(reader, 't')}
     ORDER BY t.due_time IS NULL, t.due_time, t.sort_order IS NULL, t.sort_order, t.id
  `).all({ me: reader.userId, since: shiftDateKey(today, -2) }) as any[];
  const people = d.prepare('SELECT user_id FROM task_assignments WHERE task_id = ? ORDER BY rowid');
  const steps = d.prepare(`
    SELECT s.id, s.title, s.status, s.points FROM tasks s
     WHERE s.parent_task_id = @id AND ${taskVisibleWhere(reader, 's')} ORDER BY s.id
  `);
  return rows
    .filter((row) => row.status !== 'done' || utcToWall(row.completed_at, zone)?.date === today)
    .map(({ completed_at: _at, ...row }) => ({
      ...row,
      user_ids: people.all(row.id).map((p: any) => Number(p.user_id)),
      steps: steps.all({ id: row.id, me: reader.userId }) as Step[],
    }));
}

/** The routine as the form shows it, or null if saving it from there would lose something. */
function definitionOf(routine: Routine, req: any): Definition | null {
  const weekdays = routineWeekdays(routine.recurrence_rule);
  if (!weekdays || routine.status === 'done' || routine.user_ids.length !== 1 || routine.hidden_steps) return null;
  if (!mayEditTaskDefinition(routine, req)) return null;
  return {
    task_ids: [routine.id], user_ids: [...routine.user_ids], title: routine.title,
    moment: routineMoment(routine.due_time), weekdays, bonus: routine.points,
    steps: routine.steps.map(({ title, points }) => ({ title, points })),
  };
}

/** The same routine for several people is one entry of the form: nothing marks the group, equal is equal. */
function groupDefinitions(routines: Routine[], req: any): Definition[] {
  const groups = new Map<string, Definition>();
  for (const routine of routines) {
    const definition = definitionOf(routine, req);
    if (!definition) continue;
    const { title, moment, weekdays, bonus, steps } = definition;
    const key = JSON.stringify([title, moment, weekdays, bonus, steps, routine.visibility]);
    const known = groups.get(key);
    // A second one for the same person is a routine of its own.
    if (!known || known.user_ids.includes(definition.user_ids[0]!)) {
      groups.set(known ? `${key}#${routine.id}` : key, definition);
      continue;
    }
    known.task_ids.push(...definition.task_ids);
    known.user_ids.push(...definition.user_ids);
  }
  return [...groups.values()];
}

/** The first of `weekdays` (0 = Monday) on or after `from`. */
function firstTurn(from: string, weekdays: number[]): string {
  for (let i = 0; i < 7; i += 1) {
    const day = shiftDateKey(from, i);
    if (weekdays.includes((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7)) return day;
  }
  return from;
}

type SaveInput = {
  task_ids?: number[]; user_ids: number[]; title: string; moment: RoutineMoment; weekdays: number[];
  bonus: number; steps: { title: string; points: number; was?: string | null }[];
};

function insertSteps(taskId: number | bigint, steps: SaveInput['steps'], category: string, visibility: string, me: number) {
  const insert = db.get().prepare(`
    INSERT INTO tasks (title, category, priority, status, created_by, parent_task_id, points, visibility)
    VALUES (?, ?, 'none', 'open', ?, ?, ?, ?)
  `);
  for (const step of steps) insert.run(step.title, category, me, taskId, step.points, visibility);
}

function createFor(userId: number, input: SaveInput, due: string, me: number) {
  // 'misc' unless the household deleted it, as for a task from a template.
  const categories = loadTaskCategories() as { key: string }[];
  const category = categories.some((c) => c.key === 'misc') ? 'misc' : categories[0]?.key ?? 'misc';
  // Locked: whoever earns the points does not set them (#830). Ticking stays open.
  const { lastInsertRowid } = db.get().prepare(`
    INSERT INTO tasks (title, category, priority, status, due_date, due_time, assigned_to, created_by,
                       is_recurring, recurrence_rule, points, visibility, locked, is_routine)
    VALUES (?, ?, 'none', 'open', ?, ?, ?, ?, 1, ?, ?, 'all', 1, 1)
  `).run(input.title, category, due, MOMENT_TIMES[input.moment], userId, me, weekdaysRule(input.weekdays), input.bonus);
  setAssignments(db.get(), lastInsertRowid, [userId]);
  insertSteps(lastInsertRowid, input.steps, category, 'all', me);
}

/** Changes one person's open turn in place, so what is ticked today stays ticked and earned. */
function updateTurn(task: any, input: SaveInput, today: string, me: number) {
  const d = db.get();
  const sameDays = JSON.stringify(routineWeekdays(task.recurrence_rule)) === JSON.stringify(input.weekdays);
  // Done once today already: the next turn starts tomorrow at the earliest.
  const before = task.recurrence_origin_id && d.prepare('SELECT completed_at FROM task_completions WHERE task_id = ?').get(task.recurrence_origin_id) as any;
  const doneToday = before && utcToWall(before.completed_at, householdTimeZone(d))?.date === today;
  const due = sameDays ? task.due_date : firstTurn(doneToday ? shiftDateKey(today, 1) : today, input.weekdays);
  d.prepare('UPDATE tasks SET title = ?, due_date = ?, start_date = NULL, due_time = ?, recurrence_rule = ?, points = ? WHERE id = ?').run(
    input.title, due,
    routineMoment(task.due_time) === input.moment ? task.due_time : MOMENT_TIMES[input.moment],
    sameDays ? task.recurrence_rule : weekdaysRule(input.weekdays), input.bonus, task.id,
  );
  const days = daysBetweenDateKeys(task.due_date, due);
  if (days) carryReminders(d, task.id, days, today, new Date());

  const left = d.prepare('SELECT id, title FROM tasks WHERE parent_task_id = ? ORDER BY id').all(task.id) as { id: number; title: string }[];
  const added: SaveInput['steps'] = [];
  for (const step of input.steps) {
    const at = step.was == null ? -1 : left.findIndex((sub) => sub.title === step.was);
    if (at < 0) { added.push(step); continue; }
    const [sub] = left.splice(at, 1);
    d.prepare('UPDATE tasks SET title = ?, points = ? WHERE id = ?').run(step.title, step.points, sub!.id);
  }
  for (const sub of left) d.prepare('DELETE FROM tasks WHERE id = ?').run(sub.id);
  insertSteps(task.id, added, task.category, task.visibility, me);
}

export function registerChecklistRoutes(router: any) {
  // GET /api/v1/tasks/checklists -> { data: { today, members, lists, routines } }
  router.get('/checklists', validateRequest(), (req: any, res: any) => {
    const today = todayInHouseholdZone();
    const routines = loadRoutines(req, today);
    const lists = routines
      .filter((routine) => routine.user_ids.length && (routine.status === 'done' || routine.due_date <= today))
      .map(({ id, title, status, due_time, points, user_ids, steps }) => ({
        id, title, done: status === 'done', moment: routineMoment(due_time), bonus: points, user_ids,
        steps: steps.map((step) => ({ id: step.id, title: step.title, points: step.points, done: step.status === 'done' })),
      }));
    const people = sqlInList(new Set(routines.flatMap((routine) => routine.user_ids)));
    const members = db.get().prepare(`
      SELECT u.id, u.display_name, u.avatar_color, ${personAvatarUrlSql('u')} AS avatar_data
        FROM users u WHERE u.id IN (${people.sql}) AND ${householdMemberSql('u')} ORDER BY ${memberOrderSql('u')}
    `).all(people.param);
    res.json({ data: { today, members, lists, routines: isDisplayRequest(req) ? [] : groupDefinitions(routines, req) } });
  });

  // POST /api/v1/tasks/checklists  Body: TaskChecklistInput -> { data: { saved } }
  router.post('/checklists', validateRequest(), (req: any, res: any) => {
    const d = db.get();
    const me = req.authUserId || req.session.userId;
    const input: SaveInput = {
      ...req.body,
      title: req.body.title.trim(),
      bonus: clampPoints(req.body.bonus),
      weekdays: [...new Set<number>(req.body.weekdays)].sort((a, b) => a - b),
      steps: req.body.steps.map((step: any) => ({ title: step.title.trim(), points: clampPoints(step.points), was: step.was ?? null })),
    };
    if (!input.title || input.steps.some((step) => !step.title)) {
      return res.status(400).json({ error: 'title and every step need a text.', code: 400 });
    }
    const userIds = [...new Set<number>(input.user_ids)];

    const turns = new Map<number, any>();
    for (const id of new Set<number>(input.task_ids ?? [])) {
      const task = d.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as any;
      if (!task || !rowVisible(d, 'tasks', task, me)) return res.status(404).json(NOT_FOUND);
      const { seen, hidden } = subtasksOf(d, task, me);
      if ([task, ...seen].some((row) => !mayEditTaskDefinition(row, req))) return res.status(403).json(LOCKED_ERROR);
      const people = d.prepare('SELECT user_id FROM task_assignments WHERE task_id = ?').all(id) as { user_id: number }[];
      const owner = Number(people[0]?.user_id);
      // Ticked off or changed in another tab since the form was opened: nothing is guessed.
      if (!task.is_routine || task.parent_task_id || task.status === 'done' || task.archived_at || people.length !== 1
        || turns.has(owner) || !routineWeekdays(task.recurrence_rule) || hidden.length) {
        return res.status(409).json({ error: 'The routine has changed meanwhile.', code: 409, reason: 'tasks_checklist_changed' });
      }
      turns.set(owner, task);
    }
    const strangers = userIds.filter((id) => !turns.has(id) && !isHouseholdMember(d, id));
    if (strangers.length) return res.status(400).json({ error: nonMemberMessage(strangers), code: 400 });

    const today = todayInHouseholdZone();
    withTx(d, () => {
      for (const [userId, task] of turns) {
        if (userIds.includes(userId)) updateTurn(task, input, today, me);
        else d.prepare('DELETE FROM tasks WHERE id = ?').run(task.id);
      }
      for (const userId of userIds) if (!turns.has(userId)) createFor(userId, input, firstTurn(today, input.weekdays), me);
    });
    res.json({ data: { saved: userIds.length } });
  });
}
