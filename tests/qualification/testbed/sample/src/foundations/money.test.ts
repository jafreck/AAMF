import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addMoney, allocateMoney, currency, formatMoney, money, multiplyMoney, subtractMoney } from './money.js'

export const formattingCases = [
  { value: money('1234.5', 'USD'), options: { symbol: true, grouping: true }, expected: '$1,234.50' },
  { value: money('-1234.5', 'USD'), options: { symbol: true, grouping: true, accounting: true }, expected: '($1,234.50)' },
] as const

test('normalizes currencies and currency precision', () => {
  assert.equal(currency('jpy').precision, 0)
  assert.equal(formatMoney(money('12.6', 'JPY')), '13')
  assert.equal(formatMoney(money('12.3456', 'USD')), '12.35')
})

test('formats grouped and accounting amounts', () => {
  for (const item of formattingCases) assert.equal(formatMoney(item.value, item.options), item.expected)
  assert.equal(formatMoney(money('99.5', 'EUR'), { code: true }), '99.50 EUR')
})

test('adds and multiplies within one currency', () => {
  assert.equal(formatMoney(addMoney(money('1.10', 'USD'), money('2.20', 'USD'))), '3.30')
  assert.equal(formatMoney(subtractMoney(money('5', 'USD'), money('1.25', 'USD'))), '3.75')
  assert.equal(formatMoney(multiplyMoney(money('10.00', 'USD'), '0.3333')), '3.33')
  assert.throws(() => addMoney(money('1', 'USD'), money('1', 'EUR')), /mismatch/i)
})

test('allocates without losing minor units', () => {
  const result = allocateMoney(money('0.05', 'USD'), [1, 1, 1])
  assert.deepEqual(result.parts.map(part => formatMoney(part)), ['0.02', '0.02', '0.01'])
  assert.equal(formatMoney(result.remainder), '0.00')
})
