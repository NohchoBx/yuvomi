/**
 * Part of the tasks page; the entry and the order of the layers: tasks/index.ts.
 *
 * The dialogs of the routine board: the routines with their steps, set up for one
 * or several people at once, and the rewards somebody can have now.
 */

import { html, nothing } from 'lit-html';
import { api } from '/api.js';
import { getLocale, getNumberFormat, t } from '/i18n.js';
import { openModal, closeModal, captureModalContext, confirmOverModal } from '/components/modal/index.ts';
import { refocusAfterRender } from '/components/dialog-focus.ts';
import { routineWeekdays } from '/shared/routine.ts';
import { errorSentence } from '/utils/friendly-error.ts';
import { draw, fieldDefault } from '/utils/lit-draw.ts';
import type { RewardCatalogItem } from '/utils/reward-goal.ts';
import { showToast } from '/utils/toast-show.ts';
import { state } from '../state.ts';
import type { BoardMember, Rewards, RoutineDefinition } from '../views/board.ts';

const EVERY_DAY = routineWeekdays('FREQ=DAILY')!;
const MAX_POINTS = 10000;

/** `at` 0 is a Monday. */
function weekdayName(at: number, width: 'short' | 'long') {
  return new Intl.DateTimeFormat(getLocale(), { weekday: width, timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 1 + at)));
}

const momentName = (moment: RoutineDefinition['moment']) => t({
  morning: 'tasks.boardMorning', evening: 'tasks.boardEvening', day: 'tasks.boardAllDay',
}[moment]);

const personName = (id: number) => state.users.find((user) => user.id === id)?.display_name ?? '';

type Options = { routines: RoutineDefinition[]; rewards: Rewards | null; onSaved: () => unknown };

/** The routines to choose from; without any, straight to the form of the first. */
export function openRoutineManager(options: Options) {
  const { routines } = options;
  if (!routines.length) return openRoutineForm(null, options);
  openModal({
    title: t('tasks.boardEdit'),
    dirtyGuard: false,
    content: '<div class="routine-list"></div>',
    onSave(panel: HTMLElement) {
      draw(panel.querySelector('.routine-list')!, html`
        ${routines.map((routine) => html`
          <button type="button" class="routine-list__item" @click=${() => openRoutineForm(routine, options)}>
            <span class="routine-list__title">${routine.title}</span>
            <span class="routine-list__meta">${[
              routine.user_ids.map(personName).filter(Boolean).join(', '), momentName(routine.moment),
            ].filter(Boolean).join(' · ')}</span>
          </button>`)}
        <button type="button" class="btn btn--secondary" @click=${() => openRoutineForm(null, options)}>${t('tasks.boardNew')}</button>`);
    },
  });
}

type Row = { title: string; points: number; was: string | null };

function openRoutineForm(routine: RoutineDefinition | null, { rewards, onSaved }: Options) {
  const showPoints = Boolean(rewards);
  const moment = routine?.moment ?? 'morning';
  const weekdays = routine?.weekdays ?? EVERY_DAY;
  const chosen = routine?.user_ids ?? [];
  let rows: Row[] = routine?.steps.length
    ? routine.steps.map((step) => ({ ...step, was: step.title }))
    : [{ title: '', points: 1, was: null }];

  const chip = (type: 'checkbox' | 'radio', name: string, value: string | number, label: string, checked: boolean, spoken: string | null = null) => html`
    <label class="routine-form__chip">
      <input class="sr-only" type="${type}" name="${name}" ${fieldDefault(String(value))} ?checked=${checked} aria-label="${spoken ?? label}">
      <span aria-hidden="true">${label}</span>
    </label>`;

  openModal({
    title: routine ? routine.title : t('tasks.boardNew'),
    size: 'lg',
    initialFocus: routine ? 'edit' : 'first-field',
    content: '<form class="routine-form" novalidate></form>',
    onSave(panel: HTMLElement) {
      const dialog = captureModalContext();
      const form = panel.querySelector<HTMLFormElement>('.routine-form')!;
      draw(form, html`
        <div class="form-group">
          <label class="form-label" for="routine-title">${t('rewards.nameLabel')}</label>
          <input class="form-input" id="routine-title" maxlength="200" autocomplete="off" ${fieldDefault(routine?.title ?? '')}>
        </div>
        <fieldset class="routine-form__group">
          <legend class="form-label">${t('tasks.boardWho')}</legend>
          <div class="routine-form__chips">${state.users.map((user) => chip('checkbox', 'person', user.id, user.display_name, chosen.includes(user.id)))}</div>
          ${showPoints ? html`<p class="form-hint">${t('tasks.boardWhoHint')}</p>` : nothing}
        </fieldset>
        <fieldset class="routine-form__group">
          <legend class="form-label">${t('tasks.boardMoment')}</legend>
          <div class="routine-form__chips">${(['morning', 'evening', 'day'] as const).map((value) => chip('radio', 'moment', value, momentName(value), moment === value))}</div>
          <p class="form-hint">${t('tasks.boardMomentHint')}</p>
        </fieldset>
        <fieldset class="routine-form__group">
          <legend class="form-label">${t('tasks.boardDays')}</legend>
          <div class="routine-form__chips">${EVERY_DAY.map((day) => chip('checkbox', 'day', day, weekdayName(day, 'short'), weekdays.includes(day), weekdayName(day, 'long')))}</div>
        </fieldset>
        <fieldset class="routine-form__group">
          <legend class="form-label">${t('tasks.boardSteps')}</legend>
          <div class="routine-form__steps"></div>
          <button type="button" class="btn btn--secondary routine-form__add" @click=${add}><i data-lucide="plus" aria-hidden="true"></i>${t('tasks.boardStepAdd')}</button>
        </fieldset>
        ${showPoints ? html`
          <div class="routine-form__sum">
            <label for="routine-bonus">${t('tasks.boardBonusLabel')}</label>
            ${number('routine-bonus', routine?.bonus ?? 0)}
            <span>${t('tasks.boardTotal')}</span><output class="routine-form__total"></output>
          </div>` : nothing}
        <div class="form-error" role="alert" hidden></div>
        <div class="modal-panel__footer modal-panel__footer--plain">
          ${routine ? html`<button type="button" class="btn btn--danger-outline" @click=${remove}>${t('common.delete')}</button>` : nothing}
          <button type="button" class="btn btn--secondary" data-action="close-modal">${t('common.cancel')}</button>
          <button type="submit" class="btn btn--primary">${t('common.save')}</button>
        </div>`);
      const stepsEl = form.querySelector<HTMLElement>('.routine-form__steps')!;
      const errorEl = form.querySelector<HTMLElement>('.form-error')!;
      const values = (name: string) => [...form.querySelectorAll<HTMLInputElement>(`input[name="${name}"]:checked`)].map((input) => input.value);
      let busy = false;

      function number(id: string, value: number, label: string | null = null) {
        return html`<input class="form-input routine-form__points" id="${id}" type="number" inputmode="numeric" min="0" max="${MAX_POINTS}" step="1"
          aria-label="${label ?? nothing}" ${fieldDefault(String(value))}>`;
      }
      /** What the fields hold now: the rows are drawn anew when one is added or taken out. */
      function read() {
        rows = rows.map((row, at) => ({
          was: row.was,
          title: form.querySelector<HTMLInputElement>(`#routine-step-${at}`)!.value.trim(),
          points: showPoints ? whole(form.querySelector<HTMLInputElement>(`#routine-points-${at}`)!) : row.points,
        }));
      }
      function whole(input: HTMLInputElement | null) {
        return Math.min(MAX_POINTS, Math.max(0, Math.round(Number(input?.value) || 0)));
      }
      function paintSteps() {
        draw(stepsEl, html`${rows.map((row, at) => {
          const name = row.title || t('tasks.boardStepNumber', { number: at + 1 });
          return html`
            <div class="routine-form__step">
              <input class="form-input" id="routine-step-${at}" maxlength="200" autocomplete="off" aria-label="${t('tasks.boardStepNumber', { number: at + 1 })}" ${fieldDefault(row.title)}>
              ${showPoints ? number(`routine-points-${at}`, row.points, t('tasks.boardStepPoints', { title: name })) : nothing}
              ${rows.length > 1 ? html`<button type="button" class="btn btn--icon btn--ghost" aria-label="${t('tasks.boardStepRemove', { title: name })}" @click=${() => take(at)}><i data-lucide="x" aria-hidden="true"></i></button>` : nothing}
            </div>`;
        })}`);
        total();
      }
      function total() {
        const out = form.querySelector('.routine-form__total');
        if (!out) return;
        read();
        const sum = rows.reduce((all, row) => all + row.points, 0) + whole(form.querySelector('#routine-bonus'));
        out.textContent = `${getNumberFormat().format(sum)} ${t('rewards.pointsUnit')}`;
      }
      function add() {
        read();
        rows.push({ title: '', points: rows[rows.length - 1]!.points, was: null });
        paintSteps();
        form.querySelector<HTMLInputElement>(`#routine-step-${rows.length - 1}`)?.focus();
      }
      function take(at: number) {
        read();
        rows.splice(at, 1);
        paintSteps();
        form.querySelector<HTMLInputElement>(`#routine-step-${Math.min(at, rows.length - 1)}`)?.focus();
      }
      function complain(message: string) {
        errorEl.textContent = message;
        errorEl.hidden = false;
        errorEl.scrollIntoView({ block: 'nearest' });
      }
      async function close(message: string) {
        await closeModal({ force: true, context: dialog });
        showToast(message, 'success');
        await onSaved();
        refocusAfterRender();
      }
      async function remove() {
        if (busy) return;
        const sure = await confirmOverModal(t('tasks.subtaskDeleteConfirm', { title: routine!.title }), {
          danger: true, detail: t('tasks.boardDeleteDetail'), confirmLabel: t('common.delete'), closeOnConfirm: false,
        });
        if (!sure) return;
        busy = true;
        try {
          for (const id of routine!.task_ids) await api.delete(`/tasks/${id}`);
          await close(t('tasks.deletedToast'));
        } catch (err) {
          complain(errorSentence(err));
        } finally {
          busy = false;
        }
      }

      paintSteps();
      form.addEventListener('input', total);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (busy) return;
        read();
        const title = form.querySelector<HTMLInputElement>('#routine-title')!.value.trim();
        const userIds = values('person').map(Number);
        const days = values('day').map(Number);
        const steps = rows.filter((row) => row.title);
        if (!title || !userIds.length || !days.length || !steps.length) return complain(t('tasks.boardIncomplete'));
        busy = true;
        errorEl.hidden = true;
        try {
          await api.post('/tasks/checklists', {
            task_ids: routine?.task_ids ?? [], user_ids: userIds, title, moment: values('moment')[0], weekdays: days, steps,
            bonus: showPoints ? whole(form.querySelector('#routine-bonus')) : routine?.bonus ?? 0,
          });
          // Points without an account go nowhere: whoever gets a routine with points starts collecting.
          const enrolled = new Set(rewards?.balances.map((account) => account.id));
          if (showPoints) {
            for (const id of userIds.filter((each) => !enrolled.has(each))) await api.put(`/rewards/participants/${id}`, { enabled: true });
          }
          await close(t('tasks.savedToast'));
        } catch (err) {
          complain(errorSentence(err));
        } finally {
          busy = false;
        }
      });
    },
  });
}

type PickerOptions = { member: BoardMember; items: (RewardCatalogItem & { id: number })[]; goalId: number | null; onDone: () => unknown };

/** What somebody can have now, the reward they save for first. A tap asks for it in their name. */
export function openRewardPicker({ member, items, goalId, onDone }: PickerOptions) {
  const sorted = [...items].sort((a, b) => Number(b.id === goalId) - Number(a.id === goalId) || b.cost - a.cost);
  openModal({
    title: `${t('rewards.redeem')} · ${member.display_name}`,
    dirtyGuard: false,
    content: '<div class="routine-list"></div>',
    onSave(panel: HTMLElement) {
      const dialog = captureModalContext();
      let busy = false;
      const ask = async (item: RewardCatalogItem & { id: number }) => {
        if (busy) return;
        busy = true;
        try {
          const { data } = await api.post('/rewards/redemptions', { catalog_id: item.id, user_id: member.id });
          await closeModal({ force: true, context: dialog });
          showToast(t(data.status === 'fulfilled' ? 'rewards.toastRedeemed' : 'rewards.toastRequested'), 'success');
          await onDone();
          refocusAfterRender();
        } catch (err) {
          showToast(errorSentence(err), 'danger');
        } finally {
          busy = false;
        }
      };
      draw(panel.querySelector('.routine-list')!, html`${sorted.map((item) => html`
        <div class="routine-list__item routine-list__item--reward">
          <span class="routine-list__title">${item.icon ? `${item.icon} ` : ''}${item.name}</span>
          <span class="routine-list__meta">${getNumberFormat().format(item.cost)} ${t('rewards.pointsUnit')}</span>
          <button type="button" class="btn btn--primary" @click=${() => ask(item)}>${t('rewards.redeem')}</button>
        </div>`)}`);
    },
  });
}
