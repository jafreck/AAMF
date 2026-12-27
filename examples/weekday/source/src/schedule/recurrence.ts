import {
  dateFromEpochDays,
  daysInMonth,
  daysSinceEpoch,
  weekday,
  weekdayOfDate,
  type CalendarDate,
} from '../core/index.ts';

export function nthWeekdayOfMonth(
  year: number,
  month: number,
  targetWeekday: number,
  nth: number,
): CalendarDate {
  if (!Number.isSafeInteger(nth) || nth === 0) {
    throw new RangeError(`nth must be a non-zero integer, got ${nth}`);
  }
  const target = weekday(targetWeekday);
  const lastDay = daysInMonth(year, month);
  if (nth > 0) {
    const firstWeekday = weekdayOfDate({ year, month, day: 1 });
    const firstMatch = 1 + ((target - firstWeekday + 7) % 7);
    const day = firstMatch + (nth - 1) * 7;
    if (day > lastDay) {
      throw new RangeError(`No occurrence #${nth} of weekday ${target} in ${year}-${month}`);
    }
    return { year, month, day };
  }
  const lastWeekday = weekdayOfDate({ year, month, day: lastDay });
  const lastMatch = lastDay - ((lastWeekday - target + 7) % 7);
  const day = lastMatch + (nth + 1) * 7;
  if (day < 1) {
    throw new RangeError(`No occurrence #${nth} of weekday ${target} in ${year}-${month}`);
  }
  return { year, month, day };
}

export function expandWeeklyRecurrence(
  start: CalendarDate,
  end: CalendarDate,
  weekdays: readonly number[],
  intervalWeeks: number,
  holidays: readonly CalendarDate[] = [],
): CalendarDate[] {
  if (!Number.isSafeInteger(intervalWeeks) || intervalWeeks < 1) {
    throw new RangeError(`intervalWeeks must be >= 1, got ${intervalWeeks}`);
  }
  if (weekdays.length === 0) {
    throw new RangeError('weekdays must not be empty');
  }
  const startDays = daysSinceEpoch(start);
  const endDays = daysSinceEpoch(end);
  if (startDays > endDays) {
    throw new RangeError('start date must not be after end date');
  }
  const targetWeekdays = new Set(weekdays.map(weekday));
  const blocked = new Set(holidays.map(daysSinceEpoch));
  const anchorMonday = startDays - weekday(startDays + 3);
  const dates: CalendarDate[] = [];
  for (let day = startDays; day <= endDays; day += 1) {
    const weekIndex = Math.floor((day - anchorMonday) / 7);
    if (weekIndex % intervalWeeks === 0 && targetWeekdays.has(weekday(day + 3)) && !blocked.has(day)) {
      dates.push(dateFromEpochDays(day));
    }
  }
  return dates;
}
