export type ErrorCode =
  | 'ARITHMETIC'
  | 'CURRENCY'
  | 'INVALID_ACCOUNT'
  | 'INVALID_ENTRY'
  | 'INVALID_RULE'
  | 'INVALID_VALUE'
  | 'PARSE'

export interface ErrorDetail {
  readonly path?: string
  readonly value?: unknown
  readonly [name: string]: unknown
}

export class LedgerError extends Error {
  readonly code: ErrorCode
  readonly details: Readonly<Record<string, unknown>>

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = new.target.name
    this.code = code
    this.details = Object.freeze({ ...details })
  }

  withDetail(name: string, value: unknown): LedgerError {
    return new LedgerError(this.code, this.message, { ...this.details, [name]: value }, this)
  }
}

export class ParseError extends LedgerError {
  constructor(message: string, details: Record<string, unknown> = {}, cause?: unknown) {
    super('PARSE', message, details, cause)
  }
}

export class ValidationError extends LedgerError {
  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details)
  }
}

export class CurrencyError extends ValidationError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('CURRENCY', message, details)
  }
}

export class ArithmeticError extends LedgerError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('ARITHMETIC', message, details)
  }
}

export class AccountError extends ValidationError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('INVALID_ACCOUNT', message, details)
  }
}

export class EntryError extends ValidationError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('INVALID_ENTRY', message, details)
  }
}

export class RuleError extends ValidationError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('INVALID_RULE', message, details)
  }
}

export function assertValue(
  condition: unknown,
  message: string,
  details: Record<string, unknown> = {},
): asserts condition {
  if (!condition) throw new ValidationError('INVALID_VALUE', message, details)
}

export function isLedgerError(value: unknown): value is LedgerError {
  return value instanceof LedgerError
}

export function errorCode(value: unknown): ErrorCode | undefined {
  return isLedgerError(value) ? value.code : undefined
}

export function describeError(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`
  return String(value)
}
