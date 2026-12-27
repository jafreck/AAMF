export const WEEKDAY_NAMES = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;

export const WEEKDAY_SHORT_NAMES = [
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
  'Sun',
] as const;

export function weekday(offset: number): number {
  if (!Number.isSafeInteger(offset)) {
    throw new RangeError(`Expected integer offset, got ${offset}`);
  }
  return ((offset % 7) + 7) % 7;
}

export function isWeekend(day: number): boolean {
  const normalized = weekday(day);
  return normalized === 5 || normalized === 6;
}

export function isBusinessDay(day: number): boolean {
  return !isWeekend(day);
}

export function weekdayName(day: number): string {
  return WEEKDAY_NAMES[weekday(day)];
}

export function weekdayShortName(day: number): string {
  return WEEKDAY_SHORT_NAMES[weekday(day)];
}

export function parseWeekday(input: string): number {
  const normalized = input.trim().toLowerCase();
  const fullIndex = WEEKDAY_NAMES.findIndex(name => name.toLowerCase() === normalized);
  if (fullIndex >= 0) return fullIndex;
  const shortIndex = WEEKDAY_SHORT_NAMES.findIndex(name => name.toLowerCase() === normalized);
  if (shortIndex >= 0) return shortIndex;
  throw new RangeError(`Unknown weekday: ${input}`);
}
