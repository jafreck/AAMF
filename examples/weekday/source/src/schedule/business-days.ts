import {
  dateFromEpochDays,
  daysSinceEpoch,
  isBusinessDay,
  weekday,
  type CalendarDate,
} from '../core/index.ts';

function holidayDaySet(holidays: readonly CalendarDate[]): Set<number> {
  return new Set(holidays.map(daysSinceEpoch));
}

export function isWorkingDay(date: CalendarDate, holidays: readonly CalendarDate[] = []): boolean {
  const epochDays = daysSinceEpoch(date);
  return isBusinessDay(epochDays + 3) && !holidayDaySet(holidays).has(epochDays);
}

export function addBusinessDays(
  date: CalendarDate,
  delta: number,
  holidays: readonly CalendarDate[] = [],
): CalendarDate {
  if (!Number.isSafeInteger(delta)) {
    throw new RangeError(`Expected integer business day delta, got ${delta}`);
  }
  let current = daysSinceEpoch(date);
  const blocked = holidayDaySet(holidays);
  if (delta === 0) {
    return dateFromEpochDays(current);
  }
  const step = delta > 0 ? 1 : -1;
  let remaining = Math.abs(delta);
  while (remaining > 0) {
    current += step;
    if (isBusinessDay(current + 3) && !blocked.has(current)) {
      remaining -= 1;
    }
  }
  return dateFromEpochDays(current);
}

export function businessDaysBetween(
  start: CalendarDate,
  end: CalendarDate,
  holidays: readonly CalendarDate[] = [],
): number {
  const startDays = daysSinceEpoch(start);
  const endDays = daysSinceEpoch(end);
  const blocked = holidayDaySet(holidays);
  if (startDays === endDays) return 0;
  const step = endDays > startDays ? 1 : -1;
  let count = 0;
  for (let day = startDays + step; step > 0 ? day <= endDays : day >= endDays; day += step) {
    if (isBusinessDay(day + 3) && !blocked.has(day)) {
      count += 1;
    }
  }
  return count * step;
}

export function nextWeekday(
  date: CalendarDate,
  targetWeekday: number,
  inclusive = false,
): CalendarDate {
  const currentDays = daysSinceEpoch(date);
  const target = weekday(targetWeekday);
  const currentWeekday = weekday(currentDays + 3);
  let offset = (target - currentWeekday + 7) % 7;
  if (!inclusive && offset === 0) {
    offset = 7;
  }
  return dateFromEpochDays(currentDays + offset);
}
