import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseDate } from '../foundations/dates.js'
import { formatMoney, money } from '../foundations/money.js'
import { entry, posting } from '../documents/journal.js'
import { betweenDates, compareMonths, currencyRollups, monthlyTotals } from './rollup.js'

const entries = [
  entry({ id: 'jan-sale', date: '2024-01-04', description: 'Sale', postings: [
    posting('assets.cash', 'debit', money('10.00', 'USD')), posting('income.sales', 'credit', money('10.00', 'USD')),
  ] }),
  entry({ id: 'feb-sale', date: '2024-02-07', description: 'Sale', postings: [
    posting('assets.cash', 'debit', money('25.00', 'USD')), posting('income.sales', 'credit', money('25.00', 'USD')),
  ] }),
]

test('rolls journal postings into ordered monthly totals', () => {
  const totals = monthlyTotals(entries)
  assert.deepEqual(totals.map(item => item.month), ['2024-01', '2024-02'])
  assert.equal(formatMoney(totals[0].net), '0.00')
  assert.equal(currencyRollups(entries)[0].months.length, 2)
})

test('selects date ranges and compares month nets', () => {
  const january = betweenDates(entries, parseDate('2024-01-01'), parseDate('2024-01-31'))
  assert.deepEqual(january.map(item => item.id), ['jan-sale'])
  const change = compareMonths(monthlyTotals(entries), '2024-01', '2024-02')
  assert.equal(formatMoney(change[0].change), '0.00')
  assert.throws(() => betweenDates(entries, parseDate('2024-03-01'), parseDate('2024-02-01')), /before/i)
})
