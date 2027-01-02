/**
 * Routines (#1713): what a recurrence rule means for a task that is a routine.
 * Shared, so the server that moves a routine on and the tab that sorts by
 * urgency read the same rule the same way.
 */

const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

function parts(rule: string): { freq: string; interval: number; days: number; weekdays: number[] } {
  const map = new Map(String(rule).replace(/^RRULE:/i, '').split(';')
    .map((segment) => segment.split('=') as [string, string])
    .map(([key, value]) => [key.toUpperCase(), String(value ?? '').toUpperCase()]));
  const byDay = (map.get('BYDAY') ?? '').split(',').filter(Boolean);
  return {
    freq: map.get('FREQ') ?? '',
    interval: Math.max(1, Number.parseInt(map.get('INTERVAL') ?? '1', 10) || 1),
    days: byDay.length,
    weekdays: WEEKDAYS.flatMap((name, i) => (byDay.some((day) => day.endsWith(name)) ? [i] : [])),
  };
}

/** Days between two turns, roughly: only used to compare routines with each other. */
export function routinePeriodDays(rule: string): number {
  const { freq, interval, days } = parts(rule);
  if (freq === 'DAILY') return days ? 1 : interval;
  if (freq === 'WEEKLY') return (7 * interval) / Math.max(1, days);
  if (freq === 'YEARLY') return 365 * interval;
  return 30 * interval;
}

/**
 * The longest lead a reminder can have and still ring: a routine that moves on
 * reaches a turn only when the one before has passed, so a time further ahead
 * than the longest gap between two turns is over by then. No limit for a
 * routine that waits.
 */
export function routineLeadLimitDays(rule: string): number {
  if (!routineMovesOn(rule)) return Infinity;
  const { freq, interval, days, weekdays } = parts(rule);
  if (freq === 'DAILY' && !days) return interval;
  // With several weekdays the longest gap between two of them, the one across the
  // end of the week included (#3813).
  if (weekdays.length < 2 || interval > 1) return 7;
  return Math.max(...weekdays.map((day, i) => (weekdays[i + 1] ?? weekdays[0]! + 7) - day));
}

/**
 * Comes round at least once a week: a missed day is let go and the routine moves
 * on to its next turn. Anything longer stays where it is until it is done, and
 * counts its next turn from that day, so a six-monthly chore is not lost.
 */
export function routineMovesOn(rule: string): boolean {
  const { freq, interval, days } = parts(rule);
  if (freq === 'DAILY') return days > 0 || interval <= 7;
  return freq === 'WEEKLY' && interval === 1;
}

/** A checklist's time of day, read from the time a routine is due. */
export type RoutineMoment = 'morning' | 'evening' | 'day';

/** Before this hour it is morning on the board, from it on evening. */
export const EVENING_FROM_HOUR = 14;

/** The due time a new checklist gets; an existing time that says the same moment is kept. */
export const MOMENT_TIMES: Record<RoutineMoment, string | null> = { morning: '09:00', evening: '19:00', day: null };

export function routineMoment(dueTime: string | null | undefined): RoutineMoment {
  if (!dueTime) return 'day';
  return Number.parseInt(dueTime, 10) < EVENING_FROM_HOUR ? 'morning' : 'evening';
}

/**
 * The weekdays (0 = Monday) of a rule that is nothing but weekdays, so the board's
 * form can show and save it without losing anything. Null for every other rule.
 */
export function routineWeekdays(rule: string | null | undefined): number[] | null {
  if (!rule) return null;
  const keys = String(rule).replace(/^RRULE:/i, '').split(';').filter(Boolean).map((segment) => segment.split('=')[0]!.toUpperCase());
  if (keys.some((key) => !['FREQ', 'INTERVAL', 'BYDAY'].includes(key))) return null;
  const { freq, interval, days, weekdays } = parts(rule);
  if (interval !== 1 || days !== weekdays.length) return null;
  if (freq === 'DAILY') return days ? weekdays : [0, 1, 2, 3, 4, 5, 6];
  return freq === 'WEEKLY' && days ? weekdays : null;
}

export function weekdaysRule(weekdays: number[]): string {
  const days = WEEKDAYS.filter((_, i) => weekdays.includes(i));
  return days.length === 7 ? 'FREQ=DAILY' : `FREQ=WEEKLY;BYDAY=${days.join(',')}`;
}
