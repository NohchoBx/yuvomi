/**
 * Part of the tasks page; the entry and the order of the layers: tasks/index.ts.
 *
 * The routine board: one column per person with the steps of this morning or this
 * evening, their points and the way to the reward they save for. Made for the wall:
 * large rows, and a tap is for the person whose column it is in, so a paired
 * display never has to ask who did it.
 */

import { html, nothing } from 'lit-html';
import { api } from '/api.js';
import { t, getNumberFormat } from '/i18n.js';
import { navModuleAccess } from '/permissions.ts';
import { nowFields, todayKey } from '/shared/timezone.ts';
import { EVENING_FROM_HOUR } from '/shared/routine.ts';
import type { RoutineMoment } from '/shared/routine.ts';
import { AVATAR_FALLBACK_COLOR, getReadableTextColor, safeHexColor } from '/utils/color.ts';
import { emptyStateHTML, mountLoadError } from '/utils/empty-state.ts';
import { errorSentence } from '/utils/friendly-error.ts';
import { initials } from '/utils/initials.ts';
import { draw, foreign, lazyImage } from '/utils/lit-draw.ts';
import type { Markup } from '/utils/lit-draw.ts';
import { isRedeemable, rewardGoal } from '/utils/reward-goal.ts';
import type { RewardCatalogItem } from '/utils/reward-goal.ts';
import { SEGMENT_INDICATOR_CLASS, attachSegmentIndicator } from '/utils/segment-indicator.ts';
import { showToast } from '/utils/toast-show.ts';
import { state, taskState } from '../state.ts';
import { actingAsDisplay, readOnly } from '../access.ts';
import { openRewardPicker, openRoutineManager } from '../dialogs/checklists.ts';

export type BoardMember = { id: number; display_name: string; avatar_color: string | null; avatar_data: string | null };
type BoardStep = { id: number; title: string; points: number; done: boolean };
type BoardList = {
  id: number; title: string; done: boolean; moment: RoutineMoment; bonus: number; user_ids: number[]; steps: BoardStep[];
};
export type RoutineDefinition = {
  task_ids: number[]; user_ids: number[]; title: string; moment: RoutineMoment; weekdays: number[];
  bonus: number; steps: { title: string; points: number }[];
};
type Board = { today: string; members: BoardMember[]; lists: BoardList[]; routines: RoutineDefinition[] };
export type Rewards = {
  balances: { id: number; balance: number; goal_id: number | null }[]; catalog: (RewardCatalogItem & { id: number })[];
};
type Half = 'morning' | 'evening';

let board: Board | null = null;
let rewards: Rewards | null = null;
/** The half of the day somebody chose, and the one it was chosen in: a wall tablet goes back to the clock by itself. */
let chosen: { half: Half; during: string } | null = null;
/** Ticks go out one after the other, so the bonus follows the last step and never overtakes it. */
let writes: Promise<unknown> = Promise.resolve();
let writing = 0;
let loadSeq = 0;
let clock: { signal: AbortSignal | null; seen: string } | null = null;

const currentHalf = (): Half => (nowFields().hour < EVENING_FROM_HOUR ? 'morning' : 'evening');
const halfKey = () => `${todayKey()} ${currentHalf()}`;
const shownHalf = (): Half => (chosen?.during === halfKey() ? chosen.half : currentHalf());
const points = (n: number) => getNumberFormat().format(n);

async function loadRewards(): Promise<Rewards | null> {
  if (navModuleAccess('rewards') === 'none') return null;
  // The list stands without them: no points to show is no reason to show no steps.
  return api.get('/rewards/overview').then((res: { data: Rewards }) => res.data, () => null);
}

export async function renderBoard(container: HTMLElement): Promise<boolean> {
  watchClock(container);
  const listEl = container.querySelector<HTMLElement>('#task-list');
  if (!listEl) return false;
  const seq = ++loadSeq;
  try {
    const [res, overview] = await Promise.all([api.get('/tasks/checklists'), loadRewards()]);
    if (seq !== loadSeq || state.viewMode !== 'board') return false;
    // A tick on its way is newer than this answer; its own reload follows.
    if (writing) return false;
    board = res.data;
    rewards = overview;
    paint(container);
    return true;
  } catch (error) {
    if (seq !== loadSeq || state.viewMode !== 'board') return false;
    mountLoadError(listEl, {
      title: t('tasks.listLoadError'), description: t('common.loadErrorDescription'), error,
      retryLabel: t('common.retry'), onRetry: () => renderBoard(container),
    });
    return true;
  }
}

/** Noon and midnight turn the board over without a touch. */
function watchClock(container: HTMLElement) {
  const signal = taskState.pageSignal;
  if (clock && clock.signal === signal) return;
  const mine = { signal, seen: halfKey() };
  clock = mine;
  const timer = setInterval(() => {
    if (clock !== mine) return clearInterval(timer);
    if (state.viewMode !== 'board' || halfKey() === mine.seen) return;
    mine.seen = halfKey();
    void renderBoard(container);
  }, 30_000);
  signal?.addEventListener('abort', () => {
    clearInterval(timer);
    if (clock === mine) clock = null;
  }, { once: true });
}

const mayTickFor = (userId: number) => (actingAsDisplay()
  ? (state.displayPeople ?? []).some((p) => p.id === userId)
  : !readOnly());

function mayRedeemFor(userId: number) {
  if (actingAsDisplay()) return (state.displayPeople ?? []).some((p: any) => p.id === userId && p.can_redeem);
  return navModuleAccess('rewards') === 'write' && (state.isAdmin || userId === state.currentUserId);
}

function paint(container: HTMLElement) {
  const listEl = container.querySelector<HTMLElement>('#task-list');
  if (!listEl || !board) return;
  const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-board-key]')?.dataset.boardKey;
  const half = shownHalf();
  const canEdit = state.isAdmin && !readOnly() && !actingAsDisplay();
  const manage = () => openRoutineManager({
    routines: board!.routines, rewards, onSaved: () => renderBoard(container),
  });
  const pick = (next: Half) => {
    chosen = { half: next, during: halfKey() };
    paint(container);
  };
  const halfButton = (value: Half, label: string) => html`
    <button type="button" class="segmented__item${half === value ? ' is-active' : ''}" data-board-key="half-${value}"
            aria-pressed="${half === value}" @click=${() => pick(value)}>${label}</button>`;
  const withRoutine = new Set(board.lists.flatMap((list) => list.user_ids));
  const members = board.members.filter((m) => withRoutine.has(m.id) || board!.routines.some((r) => r.user_ids.includes(m.id)));

  draw(listEl, html`
    <div class="routine-board">
      <div class="routine-board__bar">
        <div class="segmented" role="group" aria-label="${t('tasks.boardMoment')}">
          ${halfButton('morning', t('tasks.boardMorning'))}${halfButton('evening', t('tasks.boardEvening'))}
        </div>
        ${canEdit ? html`<button type="button" class="btn btn--secondary" data-board-key="manage" @click=${manage}>${t('tasks.boardEdit')}</button>` : nothing}
      </div>
      ${members.length
        ? html`<div class="routine-board__people">${members.map((member) => column(container, member, half))}</div>`
        : foreign(emptyStateHTML({ icon: 'list-checks', title: t('tasks.routinesEmptyTitle'), description: t('tasks.routinesEmptyDescription') }))}
    </div>`);
  const halves = listEl.querySelector<HTMLElement>('.segmented')!;
  if (!halves.querySelector(`.${SEGMENT_INDICATOR_CLASS}`)) attachSegmentIndicator(halves);
  if (focused) listEl.querySelector<HTMLElement>(`[data-board-key="${focused}"]`)?.focus({ preventScroll: true });
}

function face(member: BoardMember): Markup {
  if (member.avatar_data) return html`<span class="routine-board__face" aria-hidden="true">${lazyImage(member.avatar_data)}</span>`;
  const color = safeHexColor(member.avatar_color, AVATAR_FALLBACK_COLOR);
  return html`<span class="routine-board__face" aria-hidden="true" style="background:${color};color:${getReadableTextColor(color)}">${initials(member.display_name, '?')}</span>`;
}

function column(container: HTMLElement, member: BoardMember, half: Half): Markup {
  const lists = board!.lists.filter((list) => list.user_ids.includes(member.id) && (list.moment === half || list.moment === 'day'));
  return html`
    <section class="routine-board__person" aria-label="${member.display_name}"
             style="--person-color:${safeHexColor(member.avatar_color, AVATAR_FALLBACK_COLOR)}">
      <header class="routine-board__head">
        <div class="routine-board__who">
          ${face(member)}<h2 class="routine-board__name">${member.display_name}</h2>${balance(member)}
        </div>
        ${goal(container, member)}
      </header>
      ${lists.length
        ? lists.map((list) => card(container, member, list, lists.length > 1))
        : html`<p class="routine-board__nothing">${t('tasks.boardNothing')}</p>`}
    </section>`;
}

const accountOf = (member: BoardMember) => rewards?.balances.find((b) => b.id === member.id);

function balance(member: BoardMember): Markup {
  const account = accountOf(member);
  if (!account) return nothing;
  return html`<p class="routine-board__balance"><strong>${points(account.balance)}</strong> ${t('rewards.pointsUnit')}</p>`;
}

function goal(container: HTMLElement, member: BoardMember): Markup {
  const account = accountOf(member);
  const way = account && rewardGoal(account.balance, rewards!.catalog, account.goal_id);
  if (!account || !way) return nothing;
  const affordable = rewards!.catalog.filter((item) => isRedeemable(item) && item.cost <= account.balance);
  const text = way.reached
    ? (way.chosen ? t('rewards.goalReady', { reward: way.target.name }) : t('rewards.canRedeemNow'))
    : t('rewards.remainingToReward', { points: points(way.missing), reward: way.target.name });
  const redeem = () => openRewardPicker({
    member, items: affordable, goalId: account.goal_id, onDone: () => renderBoard(container),
  });
  return html`
    <div class="routine-board__track" role="progressbar" aria-label="${t('rewards.progressLabel')}"
         aria-valuemin="0" aria-valuemax="100" aria-valuenow="${way.pct}"><div class="routine-board__fill" style="--way:${way.pct / 100}"></div></div>
    <div class="routine-board__goal">
      <span>${text}</span>
      ${affordable.length && mayRedeemFor(member.id)
        ? html`<button type="button" class="btn btn--primary" data-board-key="redeem-${member.id}" @click=${redeem}>${t('rewards.redeem')}</button>`
        : nothing}
    </div>`;
}

function card(container: HTMLElement, member: BoardMember, list: BoardList, titled: boolean): Markup {
  const showPoints = Boolean(accountOf(member));
  const allowed = mayTickFor(member.id);
  // A routine without steps is its own single step.
  const rows: BoardStep[] = list.steps.length ? list.steps : [{ id: list.id, title: list.title, points: list.bonus, done: list.done }];
  const left = rows.filter((row) => !row.done && !list.done).length;
  const waiting = list.steps.length > 0 && !list.done && !left;
  const row = (step: BoardStep) => {
    const done = step.done || list.done;
    const body = html`
      <span class="routine-board__ring check-ring${done ? ' check-ring--done' : ''}${allowed ? '' : ' check-ring--static'}" aria-hidden="true"><i data-lucide="check" class="check-ring__check"></i></span>
      <span class="routine-board__title">${step.title}</span>
      ${showPoints && step.points ? html`<span class="routine-board__points">+${points(step.points)}</span>` : nothing}`;
    const cls = `routine-board__step${done ? ' routine-board__step--done' : ''}`;
    // Taking a tick back stays with a signed-in person (#1209): on the wall a finished step is a sign, no button.
    if (!allowed || (done && actingAsDisplay())) {
      return html`<div class="${cls}">${body}<span class="sr-only">${t(done ? 'tasks.statusDone' : 'tasks.statusOpen')}</span></div>`;
    }
    return html`<button type="button" class="${cls}" aria-pressed="${done}" data-board-key="step-${member.id}-${step.id}"
      @click=${() => toggle(container, member, list, step)}>${body}</button>`;
  };
  return html`
    <div class="routine-board__card">
      ${titled && list.steps.length ? html`<h3 class="routine-board__list-title">${list.title}</h3>` : nothing}
      ${rows.map(row)}
      ${list.steps.length ? html`
        <div class="routine-board__end${left ? '' : ' routine-board__end--done'}" role="status">
          ${waiting && allowed
            ? html`<button type="button" class="btn btn--primary" data-board-key="finish-${member.id}-${list.id}"
                @click=${() => finish(container, member, list)}>${t('tasks.boardFinish')}</button>`
            : html`<span>${left ? t('tasks.boardStepsLeft', { count: left }) : t('tasks.boardDone')}</span>`}
          ${showPoints && list.bonus ? html`<span class="routine-board__points">${t('tasks.boardBonus', { points: points(list.bonus) })}</span>` : nothing}
        </div>` : nothing}
    </div>`;
}

/** Sends one change after the ones before it; the board is read again once the last one is through. */
function send(container: HTMLElement, work: () => Promise<unknown>) {
  writing += 1;
  writes = writes.then(work).catch((err) => {
    showToast(errorSentence(err), 'danger');
  }).finally(() => {
    writing -= 1;
    if (!writing && state.viewMode === 'board' && !taskState.pageSignal?.aborted) void renderBoard(container);
  });
}

const setStatus = (id: number, done: boolean, member: BoardMember) => api.patch(`/tasks/${id}/status`, done
  ? { status: 'done', done_by_user_id: member.id }
  : { status: 'open' });

function credit(member: BoardMember, delta: number) {
  const account = accountOf(member);
  if (account) account.balance += delta;
}

function toggle(container: HTMLElement, member: BoardMember, list: BoardList, step: BoardStep) {
  const done = !(step.done || list.done);
  const wasDone = list.done;
  const whole = list.steps.length === 0;
  // Finished from the list view with steps left open: those earned nothing, so nothing is taken back.
  if (step.done !== done) credit(member, done ? step.points : -step.points);
  step.done = done;
  list.done = whole ? done : list.steps.every((each) => each.done);
  const turned = !whole && list.done !== wasDone;
  if (turned) credit(member, list.done ? list.bonus : -list.bonus);
  paint(container);
  send(container, async () => {
    // The routine first when it opens again: that takes back the turn it had created.
    if (turned && !done) await setStatus(list.id, false, member);
    await setStatus(step.id, done, member);
    if (turned && done) await setStatus(list.id, true, member);
  });
}

/** Every step is ticked but the routine is still open, for instance from the list view. */
function finish(container: HTMLElement, member: BoardMember, list: BoardList) {
  list.done = true;
  credit(member, list.bonus);
  paint(container);
  send(container, () => setStatus(list.id, true, member));
}
