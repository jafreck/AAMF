import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatMoney } from '../foundations/money.js'
import { account, validateChart } from './accounts.js'
import { parseJournalCsv, formatImportIssues, acceptedEntries } from './imports.js'

const chart = validateChart([
  account({ id: 'assets.cash', name: 'Cash', type: 'asset' }),
  account({ id: 'income.sales', name: 'Sales', type: 'income' }),
])
const accounts = [...chart.values()]
const options = { accounts, currency: 'USD', debitAccount: 'assets.cash', creditAccount: 'income.sales' }

test('imports balanced entries from CSV rows', () => {
  const result = parseJournalCsv('date,description,amount\n2024-01-02,Cash sale,10.50\n2024-01-03,Second sale,2\n', options)
  assert.deepEqual(result.issues, [])
  assert.equal(result.entries.length, 2)
  assert.equal(formatMoney(result.entries[0].postings[0].amount), '10.50')
  assert.equal(acceptedEntries(result).length, 2)
})

test('reports invalid rows without discarding valid ones', () => {
  const result = parseJournalCsv('date,description,amount\n2024-01-02,,10\nnot-a-date,Sale,4\n2024-01-04,Bad,-5\n', options)
  assert.equal(result.entries.length, 0)
  assert.deepEqual(result.issues.map(issue => issue.row), [2, 3, 4])
  assert.match(formatImportIssues(result.issues), /row 2, description/)
  assert.throws(() => acceptedEntries(result), /3 issue/i)
})

test('uses an explicit id column and rejects duplicates', () => {
  const result = parseJournalCsv('date,id,memo,value\n2024-01-02,a,Sale,1\n2024-01-03,a,Again,2\n', {
    ...options, idColumn: 'id', descriptionColumn: 'memo', amountColumn: 'value',
  })
  assert.equal(result.entries.length, 1)
  assert.match(result.issues[0].message, /duplicate/i)
})
