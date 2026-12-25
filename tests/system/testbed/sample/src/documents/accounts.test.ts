import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  account, accountPath, buildTree, debitSign, descendants, fullName, leafAccounts, searchAccounts, validateChart,
} from './accounts.js'

const chart = validateChart([
  account({ id: 'assets', name: 'Assets', type: 'asset' }),
  account({ id: 'assets.cash', name: 'Cash', type: 'asset', parent: 'assets' }),
  account({ id: 'assets.bank', name: 'Bank', type: 'asset', parent: 'assets' }),
  account({ id: 'income', name: 'Income', type: 'income' }),
])

test('validates parents, duplicates and cycles', () => {
  assert.throws(() => validateChart([account({ id: 'a', name: 'A', type: 'asset', parent: 'missing' })]), /missing parent/i)
  assert.throws(() => validateChart([
    account({ id: 'a', name: 'A', type: 'asset', parent: 'b' }),
    account({ id: 'b', name: 'B', type: 'asset', parent: 'a' }),
  ]), /cycle/i)
  assert.equal(chart.size, 4)
})

test('walks account paths and builds trees', () => {
  assert.deepEqual(accountPath('assets.cash', chart).map(item => item.id), ['assets', 'assets.cash'])
  assert.equal(fullName('assets.cash', chart), 'Assets / Cash')
  assert.equal(buildTree([...chart.values()])[0].children.length, 2)
})

test('finds descendants, leaves and matching names', () => {
  assert.deepEqual([...descendants('assets', [...chart.values()])].sort(), ['assets', 'assets.bank', 'assets.cash'])
  assert.deepEqual(leafAccounts([...chart.values()]).map(item => item.id), ['assets.bank', 'assets.cash', 'income'])
  assert.deepEqual(searchAccounts([...chart.values()], 'cash').map(item => item.id), ['assets.cash'])
  assert.equal(debitSign('expense'), 1)
  assert.equal(debitSign('liability'), -1)
})
