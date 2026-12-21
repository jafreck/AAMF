import assert from 'node:assert/strict'
import { test } from 'node:test'
import { money, formatDecimal, formatMoney, parseDate, addDays, formatDate, parseDecimal, decimal, addDecimal, allocateMoney } from './index.js'

export function examples() {
  return { date: addDays(parseDate('2024-02-28'), 1), total: addDecimal(parseDecimal('1.1'), decimal(2n)) }
}

test('publishes the ledger building blocks through one entry point', () => {
  assert.equal(formatMoney(money('1.25', 'USD')), '1.25')
  assert.equal(formatDate(examples().date), '2024-02-29')
  assert.equal(formatMoney(allocateMoney(money('0.03', 'USD'), [1, 2]).parts[1]), '0.02')
  assert.equal(formatDecimal(examples().total), '3.1')
})
