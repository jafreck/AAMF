import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseDate } from '../foundations/dates.js'
import { money } from '../foundations/money.js'
import { account, validateChart } from '../documents/accounts.js'
import { entry, posting } from '../documents/journal.js'
import { perfect, reconcile, statementLine } from './reconciliation.js'

const accounts = [...validateChart([
  account({ id: 'assets.bank', name: 'Bank', type: 'asset' }),
  account({ id: 'income.sales', name: 'Sales', type: 'income' }),
]).values()]
const entries = [
  entry({ id: 'INV-1', date: '2024-04-01', description: 'Sale INV-1', postings: [
    posting('assets.bank', 'debit', money('20.00', 'USD')),
    posting('income.sales', 'credit', money('20.00', 'USD')),
  ] }),
  entry({ id: 'expense-1', date: '2024-04-02', description: 'Bank fee', postings: [
    posting('income.sales', 'debit', money('1.00', 'USD')),
    posting('assets.bank', 'credit', money('1.00', 'USD')),
  ] }),
]

test('matches amount, sign and date against the chosen cash account', () => {
  const result = reconcile(entries, [
    statementLine('s1', parseDate('2024-04-01'), money('20.00', 'USD'), 'INV-1'),
  ], accounts, { account: 'assets.bank' })
  assert.equal(result.matches.length, 1)
  assert.equal(result.matches[0].entryId, 'INV-1')
  assert.equal(perfect(result), false)
  assert.equal(result.unmatchedEntries[0].id, 'expense-1')
})

test('offers an out-of-window line as a suggestion without matching it', () => {
  const result = reconcile(entries, [
    statementLine('late', parseDate('2024-04-08'), money('20.00', 'USD')),
  ], accounts, { account: 'assets.bank', toleranceDays: 3 })
  assert.equal(result.matches.length, 0)
  assert.equal(result.suggestions.length, 1)
  assert.equal(result.unmatchedStatement[0].id, 'late')
})

test('rejects duplicate statement ids and completes an exact statement', () => {
  const lines = [
    statementLine('a', parseDate('2024-04-01'), money('20.00', 'USD'), 'INV-1'),
    statementLine('b', parseDate('2024-04-02'), money('-1.00', 'USD')),
  ]
  const result = reconcile(entries, lines, accounts, { account: 'assets.bank' })
  assert.equal(perfect(result), true)
  assert.equal(result.matches.length, 2)
  assert.throws(() => reconcile(entries, [lines[0], lines[0]], accounts, { account: 'assets.bank' }), /duplicate/i)
})
