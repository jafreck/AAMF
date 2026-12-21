import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseDate, period } from '../foundations/dates.js'
import { money, formatMoney } from '../foundations/money.js'
import { account, validateChart } from '../documents/accounts.js'
import { entry, posting } from '../documents/journal.js'
import { equationCheck, ledgerFor, profitAndLoss, summarize, totalBy, trialBalance } from './reports.js'

const accounts = [...validateChart([
  account({ id: 'assets.cash', name: 'Cash', type: 'asset' }),
  account({ id: 'income.sales', name: 'Sales', type: 'income' }),
  account({ id: 'expense.rent', name: 'Rent', type: 'expense' }),
]).values()]

const entries = [
  entry({ id: 'sale', date: '2024-01-05', description: 'Sale', postings: [
    posting('assets.cash', 'debit', money('100.00', 'USD')), posting('income.sales', 'credit', money('100.00', 'USD')),
  ] }),
  entry({ id: 'rent', date: '2024-01-10', description: 'Rent', postings: [
    posting('expense.rent', 'debit', money('30.00', 'USD')), posting('assets.cash', 'credit', money('30.00', 'USD')),
  ] }),
  entry({ id: 'feb', date: '2024-02-10', description: 'Sale', postings: [
    posting('assets.cash', 'debit', money('50.00', 'USD')), posting('income.sales', 'credit', money('50.00', 'USD')),
  ] }),
]

test('builds a trial balance and filters by period', () => {
  const report = trialBalance(entries, accounts, { period: period(parseDate('2024-01-01'), parseDate('2024-01-31')) })
  assert.equal(formatMoney(report.rows.find(row => row.account === 'assets.cash')!.normal), '70.00')
  assert.equal(formatMoney(report.debits.USD), '130.00')
  assert.equal(equationCheck(report), true)
  assert.deepEqual(profitAndLoss(report).map(value => formatMoney(value)), ['70.00'])
  assert.equal(summarize(report).split('\n').length, 3)
})

test('produces a running ledger for one account', () => {
  const lines = ledgerFor('assets.cash', entries, accounts)
  assert.deepEqual(lines.map(line => formatMoney(line.running)), ['100.00', '70.00', '120.00'])
})

test('groups totals by type and currency', () => {
  const report = trialBalance(entries, accounts)
  assert.equal(totalBy(report, 'income'), '150.00')
  assert.deepEqual([...new Set(report.rows.map(row => row.type))].sort(), ['asset', 'expense', 'income'])
})
