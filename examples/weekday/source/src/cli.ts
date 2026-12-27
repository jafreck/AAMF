import {
  addDays,
  dateFromEpochDays,
  daysInMonth,
  daysSinceEpoch,
  formatIsoDate,
  formatIsoWeek,
  isBusinessDay,
  isLeapYear,
  isoWeekOfDate,
  isWeekend,
  parseIsoDate,
  parseWeekday,
  weekday,
  weekdayName,
  weekdayOfDate,
  weekdayShortName,
  type CalendarDate,
} from './core/index.ts';
import {
  addBusinessDays,
  businessDaysBetween,
  expandWeeklyRecurrence,
  isWorkingDay,
  nextWeekday,
  nthWeekdayOfMonth,
} from './schedule/index.ts';

const INT_PATTERN = /^-?\d+$/;

function parseIntArg(raw: string, label: string): number {
  if (!INT_PATTERN.test(raw)) {
    throw new RangeError(`Invalid integer for ${label}: ${raw}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`Integer out of range for ${label}: ${raw}`);
  }
  return value;
}

function parseHolidaysOption(extra: readonly string[]): CalendarDate[] {
  if (extra.length === 0) return [];
  if (extra.length === 2 && extra[0] === '--holidays') {
    if (extra[1].length === 0) return [];
    return extra[1].split(',').map(parseIsoDate);
  }
  throw new Error(`Unexpected arguments: ${extra.join(' ')}`);
}

function parseWeekdayList(raw: string): number[] {
  if (raw.length === 0) {
    throw new RangeError('weekdays list must not be empty');
  }
  return raw.split(',').map(item => parseIntArg(item, 'weekday'));
}

export function runCli(args: readonly string[]): string {
  const [command, ...rest] = args;
  switch (command) {
    case 'offset': {
      if (rest.length !== 1) throw new Error('Usage: weekday offset <n>');
      return String(weekday(parseIntArg(rest[0], 'offset')));
    }
    case 'name': {
      if (rest.length !== 1) throw new Error('Usage: weekday name <n>');
      return weekdayName(parseIntArg(rest[0], 'day'));
    }
    case 'short-name': {
      if (rest.length !== 1) throw new Error('Usage: weekday short-name <n>');
      return weekdayShortName(parseIntArg(rest[0], 'day'));
    }
    case 'parse-weekday': {
      if (rest.length !== 1) throw new Error('Usage: weekday parse-weekday <name>');
      return String(parseWeekday(rest[0]));
    }
    case 'date-info': {
      if (rest.length !== 1) throw new Error('Usage: weekday date-info <YYYY-MM-DD>');
      const date = parseIsoDate(rest[0]);
      const epochDays = daysSinceEpoch(date);
      const wd = weekdayOfDate(date);
      const iso = isoWeekOfDate(date);
      return JSON.stringify({
        date: formatIsoDate(date),
        epochDays,
        weekday: wd,
        name: weekdayName(wd),
        shortName: weekdayShortName(wd),
        isWeekend: isWeekend(wd),
        isBusinessDay: isBusinessDay(wd),
        isLeapYear: isLeapYear(date.year),
        daysInMonth: daysInMonth(date.year, date.month),
        isoYear: iso.isoYear,
        isoWeek: iso.week,
        isoDay: iso.dayOfWeek,
        isoWeekString: formatIsoWeek(iso),
      });
    }
    case 'from-epoch': {
      if (rest.length !== 1) throw new Error('Usage: weekday from-epoch <days>');
      return formatIsoDate(dateFromEpochDays(parseIntArg(rest[0], 'days')));
    }
    case 'add-days': {
      if (rest.length !== 2) throw new Error('Usage: weekday add-days <YYYY-MM-DD> <delta>');
      const date = parseIsoDate(rest[0]);
      const delta = parseIntArg(rest[1], 'delta');
      return formatIsoDate(addDays(date, delta));
    }
    case 'is-working-day': {
      if (rest.length < 1) throw new Error('Usage: weekday is-working-day <YYYY-MM-DD> [--holidays <csv>]');
      const date = parseIsoDate(rest[0]);
      const holidays = parseHolidaysOption(rest.slice(1));
      return String(isWorkingDay(date, holidays));
    }
    case 'add-business-days': {
      if (rest.length < 2) {
        throw new Error('Usage: weekday add-business-days <YYYY-MM-DD> <delta> [--holidays <csv>]');
      }
      const date = parseIsoDate(rest[0]);
      const delta = parseIntArg(rest[1], 'delta');
      const holidays = parseHolidaysOption(rest.slice(2));
      return formatIsoDate(addBusinessDays(date, delta, holidays));
    }
    case 'business-days-between': {
      if (rest.length < 2) {
        throw new Error('Usage: weekday business-days-between <start> <end> [--holidays <csv>]');
      }
      const start = parseIsoDate(rest[0]);
      const end = parseIsoDate(rest[1]);
      const holidays = parseHolidaysOption(rest.slice(2));
      return String(businessDaysBetween(start, end, holidays));
    }
    case 'next-weekday': {
      if (rest.length !== 2 && !(rest.length === 3 && rest[2] === '--inclusive')) {
        throw new Error('Usage: weekday next-weekday <YYYY-MM-DD> <weekday> [--inclusive]');
      }
      const date = parseIsoDate(rest[0]);
      const target = parseIntArg(rest[1], 'weekday');
      const inclusive = rest.length === 3;
      return formatIsoDate(nextWeekday(date, target, inclusive));
    }
    case 'nth-weekday': {
      if (rest.length !== 4) {
        throw new Error('Usage: weekday nth-weekday <year> <month> <weekday> <nth>');
      }
      const year = parseIntArg(rest[0], 'year');
      const month = parseIntArg(rest[1], 'month');
      const target = parseIntArg(rest[2], 'weekday');
      const nth = parseIntArg(rest[3], 'nth');
      return formatIsoDate(nthWeekdayOfMonth(year, month, target, nth));
    }
    case 'recurrence': {
      if (rest.length < 4) {
        throw new Error('Usage: weekday recurrence <start> <end> <weekdays-csv> <interval> [--holidays <csv>]');
      }
      const start = parseIsoDate(rest[0]);
      const end = parseIsoDate(rest[1]);
      const weekdays = parseWeekdayList(rest[2]);
      const interval = parseIntArg(rest[3], 'interval');
      const holidays = parseHolidaysOption(rest.slice(4));
      return JSON.stringify(expandWeeklyRecurrence(start, end, weekdays, interval, holidays).map(formatIsoDate));
    }
    default:
      throw new Error(`Unknown command: ${command ?? '<missing>'}`);
  }
}
