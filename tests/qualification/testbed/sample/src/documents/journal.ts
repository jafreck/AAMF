import { isZero, parseDecimal } from '../foundations/decimal.js'
import { compareDates, formatDate, parseDate, type CivilDate } from '../foundations/dates.js'
import { EntryError } from '../foundations/errors.js'
import { addMoney, money, subtractMoney, zeroMoney, type Money } from '../foundations/money.js'
import { type Account, debitSign } from './accounts.js'

export type Direction = 'debit' | 'credit'

export interface Posting {
  readonly account: string
  readonly direction: Direction
  readonly amount: Money
}

export interface JournalEntry {
  readonly id: string
  readonly date: CivilDate
  readonly description: string
  readonly postings: readonly Posting[]
}

export interface Balance {
  readonly account: string
  readonly currency: string
  readonly debit: Money
  readonly credit: Money
  readonly signed: Money
  readonly normal: Money
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/

export function posting(account: string, direction: Direction, amount: Money): Posting {
  if (!account.trim()) throw new EntryError('Posting needs an account')
  if (direction !== 'debit' && direction !== 'credit') throw new EntryError('Unknown posting direction')
  if (amount.amount.coefficient <= 0n) throw new EntryError('Posting amount must be positive', { account })
  return Object.freeze({ account, direction, amount })
}

export function entry(input: {
  id: string
  date: string | CivilDate
  description: string
  postings: readonly Posting[]
}): JournalEntry {
  if (!ID.test(input.id)) throw new EntryError(`Invalid entry id: ${input.id}`, { id: input.id })
  if (!input.description.trim()) throw new EntryError('Entry description must not be empty', { id: input.id })
  if (!input.postings.length) throw new EntryError('Journal entry needs postings', { id: input.id })
  const createdAt = typeof input.date === 'string' ? parseDate(input.date) : input.date
  const currencies = new Set(input.postings.map(item => item.amount.currency))
  if (currencies.size !== 1) throw new EntryError('All postings in one entry must use one currency', { id: input.id })
  const parsed = input.postings.map(item => posting(item.account, item.direction, money(item.amount.amount, item.amount.currency)))
  assertBalanced(parsed)
  return Object.freeze({ id: input.id, date: createdAt, description: input.description.trim(), postings: Object.freeze(parsed) })
}

export function totals(postings: readonly Posting[]): { debit: Money; credit: Money } {
  if (!postings.length) throw new EntryError('Cannot total an empty posting list')
  const code = postings[0].amount.currency
  let debit = zeroMoney(code)
  let credit = zeroMoney(code)
  for (const item of postings) {
    if (item.amount.currency !== code) throw new EntryError('Posting currencies differ')
    if (item.direction === 'debit') debit = addMoney(debit, item.amount)
    else credit = addMoney(credit, item.amount)
  }
  return { debit, credit }
}

export function assertBalanced(postings: readonly Posting[]): void {
  const { debit, credit } = totals(postings)
  if (compareMoney(debit, credit) !== 0) {
    throw new EntryError(`Entry is out of balance: debit ${debit.amount.coefficient}, credit ${credit.amount.coefficient}`)
  }
}

function compareMoney(left: Money, right: Money): -1 | 0 | 1 {
  const scale = Math.max(left.amount.scale, right.amount.scale)
  const a = left.amount.coefficient * 10n ** BigInt(scale - left.amount.scale)
  const b = right.amount.coefficient * 10n ** BigInt(scale - right.amount.scale)
  return a < b ? -1 : a > b ? 1 : 0
}

export function validateEntry(value: JournalEntry, accounts: ReadonlyMap<string, Account>): void {
  if (!ID.test(value.id)) throw new EntryError(`Invalid entry id: ${value.id}`)
  if (!value.postings.length) throw new EntryError('Journal entry needs postings', { id: value.id })
  for (const item of value.postings) {
    const owner = accounts.get(item.account)
    if (!owner) throw new EntryError(`Unknown account: ${item.account}`, { id: value.id, account: item.account })
    if (owner.archived) throw new EntryError(`Account is archived: ${item.account}`, { id: value.id, account: item.account })
    if (item.amount.amount.coefficient <= 0n) throw new EntryError('Posting must be positive', { id: value.id })
    if (isZero(parseDecimal(item.amount.amount))) throw new EntryError('Posting must not be zero', { id: value.id })
  }
  assertBalanced(value.postings)
}

export const validateEntries = (entries: readonly JournalEntry[], accounts: ReadonlyMap<string, Account>): void => {
  const ids = new Set<string>()
  for (const item of entries) {
    if (ids.has(item.id)) throw new EntryError(`Duplicate entry id: ${item.id}`, { id: item.id })
    ids.add(item.id)
    validateEntry(item, accounts)
  }
}

function key(accountId: string, currency: string): string {
  return `${accountId}\u0000${currency}`
}

export function balances(
  entries: readonly JournalEntry[],
  accounts: ReadonlyMap<string, Account>,
): readonly Balance[] {
  validateEntries(entries, accounts)
  const totals = new Map<string, { account: string; currency: string; debit: Money; credit: Money }>()
  for (const item of entries) {
    for (const line of item.postings) {
      const id = key(line.account, line.amount.currency)
      const existing = totals.get(id) ?? {
        account: line.account, currency: line.amount.currency,
        debit: zeroMoney(line.amount.currency), credit: zeroMoney(line.amount.currency),
      }
      if (line.direction === 'debit') existing.debit = addMoney(existing.debit, line.amount)
      else existing.credit = addMoney(existing.credit, line.amount)
      totals.set(id, existing)
    }
  }
  return Object.freeze([...totals.values()].sort((a, b) => a.account.localeCompare(b.account) || a.currency.localeCompare(b.currency))
    .map(item => {
      const signed = subtractMoney(item.debit, item.credit)
      const sign = debitSign(accounts.get(item.account)!.type)
      const normal = Object.freeze({ amount: { coefficient: signed.amount.coefficient * BigInt(sign), scale: signed.amount.scale }, currency: signed.currency })
      return Object.freeze({ ...item, signed, normal })
    }))
}

export function reverseEntry(value: JournalEntry, id: string, date: string | CivilDate): JournalEntry {
  return entry({
    id,
    date,
    description: `Reversal of ${value.id}: ${value.description}`,
    postings: value.postings.map(item => posting(item.account, item.direction === 'debit' ? 'credit' : 'debit', item.amount)),
  })
}

export function inPeriod(value: JournalEntry, start: CivilDate, end: CivilDate): boolean {
  return compareDates(value.date, start) >= 0 && compareDates(value.date, end) <= 0
}

export function describeEntry(value: JournalEntry): string {
  const { debit } = totals(value.postings)
  return `${formatDate(value.date)} ${value.id} ${value.description} (${debit.amount.coefficient} ${debit.currency})`
}
