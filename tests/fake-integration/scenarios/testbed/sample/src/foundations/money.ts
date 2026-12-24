import { CurrencyError } from './errors.js'
import {
  addDecimal, decimal, formatDecimal, multiplyDecimal, normalize, parseDecimal, quantize,
  subtractDecimal, type Decimal, type RoundingMode,
} from './decimal.js'

export interface Currency {
  readonly code: string
  readonly precision: number
  readonly symbol: string
}

export interface Money {
  readonly amount: Decimal
  readonly currency: string
}

const CURRENCIES: Readonly<Record<string, Currency>> = Object.freeze({
  USD: Object.freeze({ code: 'USD', precision: 2, symbol: '$' }),
  EUR: Object.freeze({ code: 'EUR', precision: 2, symbol: '€' }),
  GBP: Object.freeze({ code: 'GBP', precision: 2, symbol: '£' }),
  JPY: Object.freeze({ code: 'JPY', precision: 0, symbol: '¥' }),
  KWD: Object.freeze({ code: 'KWD', precision: 3, symbol: 'KD' }),
})

export function currency(code: string): Currency {
  const normalized = code.trim().toUpperCase()
  const result = CURRENCIES[normalized]
  if (!result) throw new CurrencyError(`Unsupported currency: ${normalized}`, { currency: normalized })
  return result
}

export function money(amount: Decimal | string | number, code: string): Money {
  const selected = currency(code)
  return Object.freeze({
    amount: normalize(quantize(parseDecimal(amount), selected.precision)),
    currency: selected.code,
  })
}

export function zeroMoney(code: string): Money {
  return money(decimal(0n), code)
}

export function assertSameCurrency(left: Money, right: Money): void {
  if (left.currency !== right.currency) {
    throw new CurrencyError(`Currency mismatch: ${left.currency} and ${right.currency}`, {
      left: left.currency, right: right.currency,
    })
  }
}

export function addMoney(left: Money, right: Money): Money {
  assertSameCurrency(left, right)
  return money(addDecimal(left.amount, right.amount), left.currency)
}

export function subtractMoney(left: Money, right: Money): Money {
  assertSameCurrency(left, right)
  return money(subtractDecimal(left.amount, right.amount), left.currency)
}

export function negateMoney(value: Money): Money {
  return money(decimal(-value.amount.coefficient, value.amount.scale), value.currency)
}

export function multiplyMoney(value: Money, factor: Decimal | string | number, rounding: RoundingMode = 'half-even'): Money {
  const selected = currency(value.currency)
  const product = multiplyDecimal(value.amount, parseDecimal(factor))
  return Object.freeze({ amount: quantize(product, selected.precision, rounding), currency: selected.code })
}

export function compareMoney(left: Money, right: Money): -1 | 0 | 1 {
  assertSameCurrency(left, right)
  const a = left.amount.coefficient * 10n ** BigInt(Math.max(left.amount.scale, right.amount.scale) - left.amount.scale)
  const b = right.amount.coefficient * 10n ** BigInt(Math.max(left.amount.scale, right.amount.scale) - right.amount.scale)
  return a < b ? -1 : a > b ? 1 : 0
}

export function formatMoney(
  value: Money,
  options: { symbol?: boolean; code?: boolean; grouping?: boolean; accounting?: boolean } = {},
): string {
  const selected = currency(value.currency)
  const negative = value.amount.coefficient < 0n
  const fixed = formatDecimal(quantize(value.amount, selected.precision), { fixedScale: selected.precision })
  let digits = fixed.replace('-', '')
  if (options.grouping) {
    const [whole, fraction] = digits.split('.')
    digits = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction ? `.${fraction}` : '')
  }
  let body = options.symbol ? `${selected.symbol}${digits}` : digits
  if (options.code) body = `${body} ${selected.code}`
  if (!negative) return body
  return options.accounting ? `(${body})` : `-${body}`
}

export interface Allocation {
  readonly parts: readonly Money[]
  readonly remainder: Money
}

export function allocateMoney(value: Money, ratios: readonly (number | bigint)[], rounding: RoundingMode = 'half-even'): Allocation {
  if (!ratios.length || ratios.some(ratio => ratio < 0)) throw new CurrencyError('Allocation ratios must be nonnegative')
  const total = ratios.reduce<bigint>((sum, ratio) => sum + BigInt(ratio), 0n)
  if (total === 0n) throw new CurrencyError('Allocation ratios must not sum to zero')
  const selected = currency(value.currency)
  const sign = value.amount.coefficient < 0n ? -1n : 1n
  const magnitude = value.amount.coefficient < 0n ? -value.amount.coefficient : value.amount.coefficient
  const shares = ratios.map(ratio => (magnitude * BigInt(ratio)) / total)
  let unassigned = magnitude - shares.reduce((sum, share) => sum + share, 0n)
  const order = shares.map((share, index) => ({ index, remainder: (magnitude * BigInt(ratios[index])) % total }))
    .sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1)
  for (const item of order) {
    if (unassigned === 0n) break
    shares[item.index] += 1n
    unassigned -= 1n
  }
  const scale = value.amount.scale
  const parts = shares.map(share => Object.freeze({
    amount: quantize(decimal(sign * share, scale), selected.precision, rounding),
    currency: selected.code,
  }))
  return Object.freeze({
    parts: Object.freeze(parts),
    remainder: Object.freeze({ amount: quantize(decimal(sign * unassigned, scale), selected.precision, rounding), currency: selected.code }),
  })
}
