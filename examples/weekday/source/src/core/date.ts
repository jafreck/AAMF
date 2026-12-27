import { weekday } from './weekday.ts';

export interface CalendarDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export function isLeapYear(year: number): boolean {
  if (!Number.isSafeInteger(year) || year < 1 || year > 9999) {
    throw new RangeError(`Year out of range (1..=9999): ${year}`);
  }
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (!Number.isSafeInteger(month) || month < 1 || month > 12) {
    throw new RangeError(`Month out of range (1..=12): ${month}`);
  }
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  isLeapYear(year);
  return MONTH_LENGTHS[month - 1];
}

export function validateDate(date: CalendarDate): void {
  const maxDay = daysInMonth(date.year, date.month);
  if (!Number.isSafeInteger(date.day) || date.day < 1 || date.day > maxDay) {
    throw new RangeError(`Day out of range (1..=${maxDay}) for ${date.year}-${date.month}: ${date.day}`);
  }
}

export function daysSinceEpoch(date: CalendarDate): number {
  validateDate(date);
  const y = date.month <= 2 ? date.year - 1 : date.year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const m = date.month;
  const doy = Math.floor((153 * (m > 2 ? m - 3 : m + 9) + 2) / 5) + date.day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

export function dateFromEpochDays(days: number): CalendarDate {
  if (!Number.isSafeInteger(days)) {
    throw new RangeError(`Expected integer epoch days, got ${days}`);
  }
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = month <= 2 ? y + 1 : y;
  const result = { year, month, day };
  validateDate(result);
  return result;
}

export function parseIsoDate(input: string): CalendarDate {
  const match = ISO_DATE_PATTERN.exec(input);
  if (!match) {
    throw new RangeError(`Invalid ISO date: ${input}`);
  }
  const date = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };
  validateDate(date);
  return date;
}

export function formatIsoDate(date: CalendarDate): string {
  validateDate(date);
  const year = String(date.year).padStart(4, '0');
  const month = String(date.month).padStart(2, '0');
  const day = String(date.day).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function weekdayOfDate(date: CalendarDate): number {
  return weekday(daysSinceEpoch(date) + 3);
}

export function addDays(date: CalendarDate, delta: number): CalendarDate {
  if (!Number.isSafeInteger(delta)) {
    throw new RangeError(`Expected integer day delta, got ${delta}`);
  }
  return dateFromEpochDays(daysSinceEpoch(date) + delta);
}
