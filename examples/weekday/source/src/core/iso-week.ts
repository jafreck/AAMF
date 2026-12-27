import { dateFromEpochDays, daysSinceEpoch, weekdayOfDate, type CalendarDate } from './date.ts';

export interface IsoWeekDate {
  readonly isoYear: number;
  readonly week: number;
  readonly dayOfWeek: number;
}

export function isoWeekOfDate(date: CalendarDate): IsoWeekDate {
  const dow0 = weekdayOfDate(date);
  const dayOfWeek = dow0 + 1;
  const epochDays = daysSinceEpoch(date);
  const thursday = dateFromEpochDays(epochDays + (3 - dow0));
  const isoYear = thursday.year;
  const jan4 = { year: isoYear, month: 1, day: 4 };
  const week1MondayDays = daysSinceEpoch(jan4) - weekdayOfDate(jan4);
  const week = Math.floor((epochDays - week1MondayDays) / 7) + 1;
  return { isoYear, week, dayOfWeek };
}

export function formatIsoWeek(iso: IsoWeekDate): string {
  const year = String(iso.isoYear).padStart(4, '0');
  const week = String(iso.week).padStart(2, '0');
  return `${year}-W${week}-${iso.dayOfWeek}`;
}
