import { ParseError, ValidationError } from './errors.js'

export interface CivilDate {
  readonly year: number
  readonly month: number
  readonly day: number
}

export interface DatePeriod {
  readonly start: CivilDate
  readonly end: CivilDate
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const DAY_MS = 86_400_000

export function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

export function daysInMonth(year: number, month: number): number {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new ValidationError('INVALID_VALUE', 'Month must be between 1 and 12', { year, month })
  }
  return [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
}

export function civilDate(year: number, month: number, day: number): CivilDate {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    throw new ValidationError('INVALID_VALUE', 'A civil date needs integer fields', { year, month, day })
  }
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new ValidationError('INVALID_VALUE', 'Invalid calendar date', { year, month, day })
  }
  return Object.freeze({ year, month, day })
}

export function parseDate(value: string): CivilDate {
  const match = DATE_PATTERN.exec(value)
  if (!match) throw new ParseError(`Invalid ISO date: ${value}`, { value })
  return civilDate(Number(match[1]), Number(match[2]), Number(match[3]))
}

export function formatDate(value: CivilDate): string {
  return `${String(value.year).padStart(4, '0')}-${String(value.month).padStart(2, '0')}-${String(value.day).padStart(2, '0')}`
}

function epoch(value: CivilDate): number {
  return Date.UTC(value.year, value.month - 1, value.day)
}

function fromEpoch(value: number): CivilDate {
  const date = new Date(value)
  return civilDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate())
}

export function addDays(value: CivilDate, count: number): CivilDate {
  if (!Number.isInteger(count)) throw new ValidationError('INVALID_VALUE', 'Day count must be an integer', { count })
  return fromEpoch(epoch(value) + count * DAY_MS)
}

export function addMonths(value: CivilDate, count: number): CivilDate {
  if (!Number.isInteger(count)) throw new ValidationError('INVALID_VALUE', 'Month count must be an integer', { count })
  const monthIndex = value.year * 12 + (value.month - 1) + count
  const year = Math.floor(monthIndex / 12)
  const month = monthIndex - year * 12 + 1
  return civilDate(year, month, Math.min(value.day, daysInMonth(year, month)))
}

export function compareDates(left: CivilDate, right: CivilDate): -1 | 0 | 1 {
  const a = formatDate(left)
  const b = formatDate(right)
  return a < b ? -1 : a > b ? 1 : 0
}

export function differenceInDays(left: CivilDate, right: CivilDate): number {
  return Math.round((epoch(left) - epoch(right)) / DAY_MS)
}

export function startOfMonth(value: CivilDate): CivilDate {
  return civilDate(value.year, value.month, 1)
}

export function endOfMonth(value: CivilDate): CivilDate {
  return civilDate(value.year, value.month, daysInMonth(value.year, value.month))
}

export function period(start: CivilDate, end: CivilDate): DatePeriod {
  if (compareDates(start, end) > 0) throw new ValidationError('INVALID_VALUE', 'Period ends before it starts')
  return Object.freeze({ start, end })
}

export function includesDate(value: DatePeriod, candidate: CivilDate): boolean {
  return compareDates(value.start, candidate) <= 0 && compareDates(candidate, value.end) <= 0
}

export function eachDay(value: DatePeriod): readonly CivilDate[] {
  const result: CivilDate[] = []
  for (let current = value.start; compareDates(current, value.end) <= 0; current = addDays(current, 1)) result.push(current)
  return result
}

export function monthKey(value: CivilDate): string {
  return `${String(value.year).padStart(4, '0')}-${String(value.month).padStart(2, '0')}`
}
