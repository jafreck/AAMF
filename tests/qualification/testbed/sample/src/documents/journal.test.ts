import assert from 'node:assert/strict'
import { test } from 'node:test'
import { account, validateChart } from './accounts.js'
import { balances, entry, inPeriod, posting, reverseEntry, validateEntries } from './journal.js'
import { money, formatMoney } from '../foundations/money.js'
import { parseDate } from '../foundations/dates.js'

const chart = validateChart([
  account({ id: 'assets.cash', name: 'Cash', type: 'asset' }),
  account({ id: 'income.sales', name: 'Sales', type: 'income' }),
  account({ id: 'expense.rent', name: 'Rent', type: 'expense' }),
])

const sale = entry({
  id: 'sale-1', date: '2024-01-02', description: 'Cash sale',
  postings: [posting('assets.cash', 'debit', money('10.00', 'USD')), posting('income.sales', 'credit', money('10.00', 'USD'))],
})

test('rejects unbalanced and malformed entries', () => {
  assert.throws(() => entry({
    id: 'bad', date: '2024-01-02', description: 'Unbalanced',
    postings: [posting('assets.cash', 'debit', money('1.00', 'USD')), posting('income.sales', 'credit', money('2.00', 'USD'))],
  }), /out of balance/i)
  assert.throws(() => posting('assets.cash', 'debit', money('0', 'USD')), /positive/i)
})

test('derives signed and normal balances', () => {
  const result = balances([sale], chart)
  assert.equal(formatMoney(result.find(item => item.account === 'assets.cash')!.normal), '10.00')
  assert.equal(formatMoney(result.find(item => item.account === 'income.sales')!.normal), '10.00')
  validateEntries([sale], chart)
})

test('reverses an entry without changing the original', () => {
  const reversal = reverseEntry(sale, 'sale-void', '2024-01-03')
  assert.equal(reversal.postings[0].direction, 'credit')
  const after = balances([sale, reversal], chart)
  assert.equal(formatMoney(after.find(item => item.account === 'assets.cash')!.normal), '0.00')
  assert.equal(inPeriod(sale, parseDate('2024-01-01'), parseDate('2024-01-31')), true)
})
