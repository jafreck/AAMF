import { ArithmeticError, ParseError } from './errors.js'

export type RoundingMode = 'half-even' | 'half-up' | 'floor' | 'ceil' | 'toward-zero'

export interface Decimal {
  readonly coefficient: bigint
  readonly scale: number
}

const DECIMAL_PATTERN = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/
const MAX_SCALE = 200

function power(ten: number): bigint {
  if (!Number.isSafeInteger(ten) || ten < 0 || ten > MAX_SCALE) {
    throw new ArithmeticError('Decimal scale is out of range', { scale: ten })
  }
  return 10n ** BigInt(ten)
}

export function decimal(coefficient: bigint | string | number, scale = 0): Decimal {
  validateScale(scale)
  const value = typeof coefficient === 'bigint' ? coefficient : BigInt(coefficient)
  return Object.freeze({ coefficient: value, scale })
}

export function validateScale(scale: number): void {
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > MAX_SCALE) {
    throw new ArithmeticError('Decimal scale must be an integer from 0 to 200', { scale })
  }
}

export function parseDecimal(input: string | number | bigint | Decimal): Decimal {
  if (typeof input === 'object') return input
  if (typeof input === 'bigint') return decimal(input)
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new ParseError('Decimal must be finite', { value: input })
    input = input.toString()
  }
  if (typeof input !== 'string') throw new ParseError('Decimal must be text or a number')
  const text = input.trim()
  const match = DECIMAL_PATTERN.exec(text)
  if (!match) throw new ParseError(`Invalid decimal: ${text}`, { value: input })
  const [, sign, whole, fraction = '', exponentText = '0'] = match
  const exponent = Number(exponentText)
  if (!Number.isSafeInteger(exponent)) throw new ParseError('Decimal exponent is out of range', { value: input })
  let digits = `${whole}${fraction}`
  let scale = fraction.length - exponent
  if (scale < 0) {
    digits += '0'.repeat(-scale)
    scale = 0
  }
  validateScale(scale)
  const coefficient = (sign === '-' ? -1n : 1n) * BigInt(digits || '0')
  return normalize(decimal(coefficient, scale))
}

export function normalize(value: Decimal): Decimal {
  validateScale(value.scale)
  let { coefficient, scale } = value
  while (scale > 0 && coefficient % 10n === 0n) {
    coefficient /= 10n
    scale -= 1
  }
  return Object.freeze({ coefficient, scale })
}

export function formatDecimal(value: Decimal, options: { fixedScale?: number; signed?: boolean } = {}): string {
  const normalized = normalize(value)
  const scale = options.fixedScale ?? normalized.scale
  validateScale(scale)
  const rounded = quantize(normalized, scale)
  const coefficient = rounded.coefficient * 10n ** BigInt(scale - rounded.scale)
  const negative = coefficient < 0n
  const digits = (negative ? -coefficient : coefficient).toString().padStart(scale + 1, '0')
  const whole = scale === 0 ? digits : digits.slice(0, -scale)
  const fraction = scale === 0 ? '' : `.${digits.slice(-scale)}`
  const sign = negative ? '-' : options.signed && coefficient > 0n ? '+' : ''
  return `${sign}${whole}${fraction}`
}

function aligned(left: Decimal, right: Decimal): [bigint, bigint, number] {
  const scale = Math.max(left.scale, right.scale)
  return [left.coefficient * power(scale - left.scale), right.coefficient * power(scale - right.scale), scale]
}

export function addDecimal(left: Decimal, right: Decimal): Decimal {
  const [a, b, scale] = aligned(left, right)
  return normalize(decimal(a + b, scale))
}

export function subtractDecimal(left: Decimal, right: Decimal): Decimal {
  const [a, b, scale] = aligned(left, right)
  return normalize(decimal(a - b, scale))
}

export function multiplyDecimal(left: Decimal, right: Decimal): Decimal {
  const scale = left.scale + right.scale
  validateScale(scale)
  return normalize(decimal(left.coefficient * right.coefficient, scale))
}

export function negateDecimal(value: Decimal): Decimal {
  return decimal(-value.coefficient, value.scale)
}

export function absDecimal(value: Decimal): Decimal {
  return value.coefficient < 0n ? negateDecimal(value) : value
}

export function compareDecimal(left: Decimal, right: Decimal): -1 | 0 | 1 {
  const [a, b] = aligned(left, right)
  return a < b ? -1 : a > b ? 1 : 0
}

export function isZero(value: Decimal): boolean {
  return value.coefficient === 0n
}

function roundedQuotient(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  if (denominator === 0n) throw new ArithmeticError('Cannot divide by zero')
  const negative = (numerator < 0n) !== (denominator < 0n)
  const top = numerator < 0n ? -numerator : numerator
  const bottom = denominator < 0n ? -denominator : denominator
  const quotient = top / bottom
  const remainder = top % bottom
  if (remainder === 0n) return negative ? -quotient : quotient
  let increment = false
  switch (mode) {
    case 'floor':
      increment = negative
      break
    case 'ceil':
      increment = !negative
      break
    case 'toward-zero':
      increment = false
      break
    case 'half-up':
      increment = remainder * 2n >= bottom
      break
    case 'half-even':
      increment = remainder * 2n > bottom || (remainder * 2n === bottom && quotient % 2n === 1n)
      break
  }
  const magnitude = quotient + (increment ? 1n : 0n)
  return negative ? -magnitude : magnitude
}

export function quantize(value: Decimal, scale: number, mode: RoundingMode = 'half-even'): Decimal {
  validateScale(scale)
  if (value.scale === scale) return normalize(value)
  if (value.scale < scale) return normalize(decimal(value.coefficient * power(scale - value.scale), scale))
  const divisor = power(value.scale - scale)
  return normalize(decimal(roundedQuotient(value.coefficient, divisor, mode), scale))
}

export function divideDecimal(
  left: Decimal,
  right: Decimal,
  options: { scale?: number; rounding?: RoundingMode } = {},
): Decimal {
  if (right.coefficient === 0n) throw new ArithmeticError('Cannot divide by zero')
  const scale = options.scale ?? Math.max(18, left.scale, right.scale)
  validateScale(scale)
  const numerator = left.coefficient * power(scale + right.scale - left.scale)
  return normalize(decimal(roundedQuotient(numerator, right.coefficient, options.rounding ?? 'half-even'), scale))
}

export function decimalToString(value: Decimal, fixedScale?: number): string {
  return formatDecimal(value, fixedScale === undefined ? {} : { fixedScale })
}

export function sumDecimals(values: readonly Decimal[]): Decimal {
  let total = decimal(0n)
  for (const value of values) total = addDecimal(total, value)
  return total
}
