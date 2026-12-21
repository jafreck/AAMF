import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addDays, addMonths, compareDates, daysInMonth, differenceInDays, eachDay, endOfMonth,
  formatDate, includesDate, isLeapYear, parseDate, period, startOfMonth,
} from './dates.js'

export function calendarExamples() {
  return {
    afterYearEnd: formatDate(addDays(parseDate('2024-12-31'), 1)),
    afterLeapDay: formatDate(addDays(parseDate('2024-03-01'), -1)),
    monthEnd: formatDate(addMonths(parseDate('2024-01-31'), 1)),
  }
}

test('handles leap years and calendar boundaries', () => {
  assert.equal(isLeapYear(2000), true)
  assert.equal(isLeapYear(1900), false)
  assert.equal(daysInMonth(2024, 2), 29)
  assert.equal(calendarExamples().afterYearEnd, '2025-01-01')
  assert.equal(calendarExamples().afterLeapDay, '2024-02-29')
})

test('clamps month arithmetic to the last valid day', () => {
  assert.equal(calendarExamples().monthEnd, '2024-02-29')
  assert.equal(formatDate(addMonths(parseDate('2023-01-31'), 1)), '2023-02-28')
  assert.equal(formatDate(addMonths(parseDate('2024-03-31'), -1)), '2024-02-29')
})

test('constructs and enumerates inclusive periods', () => {
  const span = period(startOfMonth(parseDate('2024-02-10')), endOfMonth(parseDate('2024-02-10')))
  assert.equal(eachDay(span).length, 29)
  assert.equal(includesDate(span, parseDate('2024-02-29')), true)
  assert.equal(compareDates(span.start, parseDate('2024-02-01')), 0)
  assert.equal(differenceInDays(span.end, span.start), 28)
  assert.throws(() => period(span.end, span.start), /before/i)
})
