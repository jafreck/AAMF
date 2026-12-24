import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addDecimal, compareDecimal, decimal, divideDecimal, formatDecimal, multiplyDecimal,
  parseDecimal, quantize, subtractDecimal,
} from './decimal.js'

test('parses signs, fractions and exponents', () => {
  assert.equal(formatDecimal(parseDecimal('-12.340')), '-12.34')
  assert.equal(formatDecimal(parseDecimal('1.25e2')), '125')
  assert.equal(formatDecimal(parseDecimal('7e-3')), '0.007')
  assert.deepEqual(parseDecimal('0.000'), { coefficient: 0n, scale: 0 })
})

test('computes without floating point drift', () => {
  assert.equal(formatDecimal(addDecimal(parseDecimal('0.1'), parseDecimal('0.2'))), '0.3')
  assert.equal(formatDecimal(subtractDecimal(parseDecimal('10'), parseDecimal('0.001'))), '9.999')
  assert.equal(formatDecimal(multiplyDecimal(parseDecimal('1.20'), parseDecimal('3'))), '3.6')
})

test('rounds halves and negative quantities explicitly', () => {
  assert.equal(formatDecimal(quantize(parseDecimal('1.225'), 2)), '1.22')
  assert.equal(formatDecimal(quantize(parseDecimal('1.235'), 2)), '1.24')
  assert.equal(formatDecimal(quantize(parseDecimal('-1.5'), 0, 'floor')), '-2')
  assert.equal(formatDecimal(quantize(parseDecimal('-1.5'), 0, 'half-up')), '-2')
  assert.equal(formatDecimal(quantize(parseDecimal('-1.51'), 0, 'toward-zero')), '-1')
})

test('divides at an explicit precision', () => {
  assert.equal(formatDecimal(divideDecimal(decimal(1n), decimal(3n), { scale: 4 })), '0.3333')
  assert.equal(formatDecimal(divideDecimal(decimal(2n), decimal(3n), { scale: 4 })), '0.6667')
  assert.equal(compareDecimal(parseDecimal('1.0'), decimal(1n)), 0)
  assert.throws(() => divideDecimal(decimal(1n), decimal(0n)), /zero/i)
})
