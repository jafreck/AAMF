import { compareDates, monthKey, type CivilDate } from '../foundations/dates.js'
import { addMoney, subtractMoney, zeroMoney, type Money } from '../foundations/money.js'
import type { JournalEntry } from '../documents/journal.js'

export interface MonthlyTotal {
  readonly month: string
  readonly currency: string
  readonly debit: Money
  readonly credit: Money
  readonly net: Money
}

export interface CurrencyRollup {
  readonly currency: string
  readonly months: readonly MonthlyTotal[]
  readonly net: Money
}

interface Accumulator {
  readonly month: string
  readonly currency: string
  debit: Money
  credit: Money
}

function monthOf(date: CivilDate): string {
  return monthKey(date)
}

function rowKey(month: string, currency: string): string {
  return `${month}\u0000${currency}`
}

export function monthlyTotals(entries: readonly JournalEntry[]): readonly MonthlyTotal[] {
  const groups = new Map<string, Accumulator>()
  for (const entry of entries) {
    const month = monthOf(entry.date)
    for (const item of entry.postings) {
      const id = rowKey(month, item.amount.currency)
      const current = groups.get(id) ?? {
        month,
        currency: item.amount.currency,
        debit: zeroMoney(item.amount.currency),
        credit: zeroMoney(item.amount.currency),
      }
      if (item.direction === 'debit') current.debit = addMoney(current.debit, item.amount)
      else current.credit = addMoney(current.credit, item.amount)
      groups.set(id, current)
    }
  }
  return Object.freeze([...groups.values()]
    .sort((left, right) => left.month.localeCompare(right.month) || left.currency.localeCompare(right.currency))
    .map(item => Object.freeze({
      ...item,
      net: subtractMoney(item.debit, item.credit),
    })))
}

export function currencyRollups(entries: readonly JournalEntry[]): readonly CurrencyRollup[] {
  const totals = monthlyTotals(entries)
  const currencies = [...new Set(totals.map(item => item.currency))].sort()
  return Object.freeze(currencies.map(currency => {
    const months = totals.filter(item => item.currency === currency)
    const net = months.reduce((sum, item) => addMoney(sum, item.net), zeroMoney(currency))
    return Object.freeze({ currency, months: Object.freeze(months), net })
  }))
}

export function monthSlice(totals: readonly MonthlyTotal[], month: string): readonly MonthlyTotal[] {
  return totals.filter(item => item.month === month)
}

export function compareMonths(
  totals: readonly MonthlyTotal[],
  earlier: string,
  later: string,
): readonly { readonly currency: string; readonly change: Money }[] {
  if (earlier > later) throw new Error('Month comparison must be chronological')
  const currencies = [...new Set(totals.map(item => item.currency))].sort()
  const changes: { currency: string; change: Money }[] = []
  for (const currency of currencies) {
    const before = totals.find(item => item.month === earlier && item.currency === currency)?.net ?? zeroMoney(currency)
    const after = totals.find(item => item.month === later && item.currency === currency)?.net ?? zeroMoney(currency)
    changes.push({ currency, change: subtractMoney(after, before) })
  }
  return changes
}

export function betweenDates(
  entries: readonly JournalEntry[],
  start: CivilDate,
  end: CivilDate,
): readonly JournalEntry[] {
  if (compareDates(start, end) > 0) throw new Error('Rollup period ends before it starts')
  return entries.filter(item => compareDates(item.date, start) >= 0 && compareDates(item.date, end) <= 0)
    .toSorted((left, right) => compareDates(left.date, right.date) || left.id.localeCompare(right.id))
}
