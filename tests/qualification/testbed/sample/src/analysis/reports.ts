import { isZero } from '../foundations/decimal.js'
import { compareDates, type CivilDate, type DatePeriod } from '../foundations/dates.js'
import { AccountError, ValidationError } from '../foundations/errors.js'
import { addMoney, compareMoney, formatMoney, subtractMoney, zeroMoney, type Money } from '../foundations/money.js'
import { type Account, type AccountType, validateChart } from '../documents/accounts.js'
import { balances, inPeriod, type Balance, type Direction, type JournalEntry } from '../documents/journal.js'

export interface TrialBalanceRow extends Balance {
  readonly type: AccountType
  readonly name: string
}

export interface TrialBalance {
  readonly period?: DatePeriod
  readonly rows: readonly TrialBalanceRow[]
  readonly debits: Readonly<Record<string, Money>>
  readonly credits: Readonly<Record<string, Money>>
}

export interface LedgerLine {
  readonly entryId: string
  readonly date: CivilDate
  readonly description: string
  readonly direction: Direction
  readonly amount: Money
  readonly running: Money
}

export interface AccountTotal {
  readonly type: AccountType
  readonly totals: readonly Money[]
}

function emptyBook(currencies: readonly string[]): Record<string, Money> {
  return Object.fromEntries(currencies.map(code => [code, zeroMoney(code)]))
}

export function trialBalance(
  entries: readonly JournalEntry[],
  accounts: readonly Account[],
  options: { period?: DatePeriod; includeZero?: boolean; currencies?: readonly string[] } = {},
): TrialBalance {
  const chart = validateChart(accounts)
  const selected = options.period
    ? entries.filter(entry => inPeriod(entry, options.period!.start, options.period!.end))
    : entries
  const currencies = options.currencies ?? [...new Set(entries.flatMap(entry => entry.postings.map(line => line.amount.currency)))].sort()
  const moneyBalances = balances(selected, chart)
  const filtered = moneyBalances.filter(row => options.currencies === undefined || options.currencies.includes(row.currency))
  const rows = filtered.map(row => {
    const owner = chart.get(row.account)!
    return Object.freeze({ ...row, type: owner.type, name: owner.name })
  }).filter(row => options.includeZero || !isZero(row.signed.amount))
  const debits = emptyBook(currencies)
  const credits = emptyBook(currencies)
  for (const row of filtered) {
    debits[row.currency] = addMoney(debits[row.currency] ?? zeroMoney(row.currency), row.debit)
    credits[row.currency] = addMoney(credits[row.currency] ?? zeroMoney(row.currency), row.credit)
  }
  return Object.freeze({ ...(options.period === undefined ? {} : { period: options.period }), rows: Object.freeze(rows), debits, credits })
}

export function ledgerFor(
  accountId: string,
  entries: readonly JournalEntry[],
  accounts: readonly Account[],
  options: { period?: DatePeriod; opening?: Money } = {},
): readonly LedgerLine[] {
  const chart = validateChart(accounts)
  const owner = chart.get(accountId)
  if (!owner) throw new AccountError(`Unknown account: ${accountId}`)
  const usable = options.period ? entries.filter(entry => inPeriod(entry, options.period!.start, options.period!.end)) : entries
  const currency = usable.flatMap(entry => entry.postings.filter(line => line.account === accountId).map(line => line.amount.currency))
    .sort()[0] ?? (options.opening?.currency ?? 'USD')
  let running = options.opening ?? zeroMoney(currency)
  const result: LedgerLine[] = []
  for (const entry of usable.toSorted((a, b) => compareDates(a.date, b.date) || a.id.localeCompare(b.id))) {
    for (const line of entry.postings.filter(item => item.account === accountId)) {
      if (line.amount.currency !== running.currency) throw new ValidationError('INVALID_VALUE', 'Ledger mixes currencies')
      running = line.direction === 'debit' ? addMoney(running, line.amount) : subtractMoney(running, line.amount)
      result.push(Object.freeze({
        entryId: entry.id, date: entry.date, description: entry.description,
        direction: line.direction, amount: line.amount, running,
      }))
    }
  }
  return Object.freeze(result)
}

export function totalsByType(report: TrialBalance, type: AccountType): readonly Money[] {
  const totals = new Map<string, Money>()
  for (const row of report.rows.filter(item => item.type === type)) {
    totals.set(row.currency, addMoney(totals.get(row.currency) ?? zeroMoney(row.currency), row.normal))
  }
  return Object.freeze([...totals.values()].sort((a, b) => a.currency.localeCompare(b.currency)))
}

export function profitAndLoss(report: TrialBalance): readonly Money[] {
  const income = totalsByType(report, 'income')
  const expense = totalsByType(report, 'expense')
  const currencies = [...new Set([...income, ...expense].map(item => item.currency))].sort()
  return currencies.map(code => {
    const earned = income.find(item => item.currency === code) ?? zeroMoney(code)
    const spent = expense.find(item => item.currency === code) ?? zeroMoney(code)
    return subtractMoney(earned, spent)
  })
}

export function equationCheck(report: TrialBalance): boolean {
  const codes = [...new Set([...Object.keys(report.debits), ...Object.keys(report.credits)])].sort()
  return codes.every(code => {
    const left = report.debits[code] ?? zeroMoney(code)
    const right = report.credits[code] ?? zeroMoney(code)
    return compareMoney(left, right) === 0
  })
}

export function summarize(report: TrialBalance): string {
  return report.rows.map(row => `${row.account} ${row.name}: ${formatMoney(row.normal)}`).join('\n')
}

export function totalBy(report: TrialBalance, type: AccountType): string {
  return totalsByType(report, type).map(value => formatMoney(value)).join(', ')
}
