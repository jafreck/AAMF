import { compareDecimal, negateDecimal } from '../foundations/decimal.js'
import { compareDates, differenceInDays, type CivilDate } from '../foundations/dates.js'
import { money, type Money } from '../foundations/money.js'
import { type Account, validateChart } from '../documents/accounts.js'
import { type JournalEntry } from '../documents/journal.js'

export interface StatementLine {
  readonly id: string
  readonly date: CivilDate
  readonly amount: Money
  readonly reference?: string
}

interface PostingCandidate {
  readonly entry: JournalEntry
  readonly amount: Money
  readonly signedAmount: Money
}

export interface Match {
  readonly statementId: string
  readonly entryId: string
  readonly score: number
  readonly reasons: readonly string[]
}

export interface Suggestion extends Match {
  readonly statementId: string
  readonly entryId: string
}

export interface Reconciliation {
  readonly matches: readonly Match[]
  readonly unmatchedStatement: readonly StatementLine[]
  readonly unmatchedEntries: readonly JournalEntry[]
  readonly suggestions: readonly Suggestion[]
}

export interface ReconcileOptions {
  readonly account: string
  readonly toleranceDays?: number
  readonly minimumSuggestionScore?: number
}

function signedPosting(direction: 'debit' | 'credit', amount: Money): Money {
  return direction === 'debit' ? amount : Object.freeze({
    amount: negateDecimal(amount.amount), currency: amount.currency,
  })
}

function candidates(entries: readonly JournalEntry[], accounts: ReadonlyMap<string, Account>, accountId: string): readonly PostingCandidate[] {
  if (!accounts.has(accountId)) throw new Error(`Unknown reconciliation account: ${accountId}`)
  return entries.flatMap(item => item.postings.filter(line => line.account === accountId).map(line => ({
    entry: item,
    amount: line.amount,
    signedAmount: signedPosting(line.direction, line.amount),
  })))
}

function daysApart(left: CivilDate, right: CivilDate): number {
  return Math.abs(differenceInDays(left, right))
}

function score(statement: StatementLine, candidate: PostingCandidate, toleranceDays: number): Match | undefined {
  if (compareDecimal(statement.amount.amount, candidate.signedAmount.amount) !== 0) return undefined
  if (statement.amount.currency !== candidate.signedAmount.currency) return undefined
  const gap = daysApart(statement.date, candidate.entry.date)
  if (gap > toleranceDays) return undefined
  let points = 60
  const reasons: string[] = ['amount', 'currency']
  if (gap === 0) {
    points += 25
    reasons.push('date')
  } else if (gap <= 2) {
    points += 15
    reasons.push('near-date')
  } else {
    points += 5
    reasons.push('date-tolerance')
  }
  const reference = statement.reference?.trim().toLowerCase()
  if (reference) {
    if (candidate.entry.id.toLowerCase() === reference) {
      points += 15
      reasons.push('reference')
    } else if (candidate.entry.description.toLowerCase().includes(reference)) {
      points += 10
      reasons.push('description')
    }
  }
  return { statementId: statement.id, entryId: candidate.entry.id, score: points, reasons }
}

export function reconcile(
  entries: readonly JournalEntry[],
  statement: readonly StatementLine[],
  accounts: readonly Account[],
  options: ReconcileOptions,
): Reconciliation {
  const chart = validateChart(accounts)
  const available = candidates(entries, chart, options.account)
  const tolerance = options.toleranceDays ?? 3
  const minimum = options.minimumSuggestionScore ?? 60
  const statementIds = new Set<string>()
  for (const line of statement) {
    if (statementIds.has(line.id)) throw new Error(`Duplicate statement line: ${line.id}`)
    statementIds.add(line.id)
  }
  const usedStatements = new Set<string>()
  const usedEntries = new Set<string>()
  const matches: Match[] = []
  for (const line of statement.toSorted((a, b) => compareDates(a.date, b.date) || a.id.localeCompare(b.id))) {
    const optionsForLine = available.filter(candidate => !usedEntries.has(candidate.entry.id))
      .map(candidate => score(line, candidate, tolerance)).filter((candidate): candidate is Match => candidate !== undefined)
      .sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId))
    const best = optionsForLine[0]
    if (!best || best.score < minimum) continue
    matches.push(best)
    usedStatements.add(line.id)
    usedEntries.add(best.entryId)
  }
  const suggestions: Suggestion[] = []
  for (const line of statement) {
    if (usedStatements.has(line.id)) continue
    const ranked = available.filter(candidate => !usedEntries.has(candidate.entry.id))
      .map(candidate => score(line, candidate, tolerance + 7)).filter((candidate): candidate is Match => candidate !== undefined)
      .sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId))
    if (ranked[0]) suggestions.push(ranked[0])
  }
  const unmatchedEntries = [...new Set(available.filter(candidate => !usedEntries.has(candidate.entry.id)).map(candidate => candidate.entry))]
  return Object.freeze({
    matches: Object.freeze(matches.sort((a, b) => a.statementId.localeCompare(b.statementId))),
    unmatchedStatement: Object.freeze(statement.filter(line => !usedStatements.has(line.id))),
    unmatchedEntries: Object.freeze(unmatchedEntries),
    suggestions: Object.freeze(suggestions.sort((a, b) => b.score - a.score || a.statementId.localeCompare(b.statementId))),
  })
}

export function statementLine(id: string, date: CivilDate, amount: Money, reference?: string): StatementLine {
  const line = { id, date, amount: money(amount.amount, amount.currency) }
  return Object.freeze(reference === undefined ? line : { ...line, reference })
}

export function perfect(reconciliation: Reconciliation): boolean {
  return reconciliation.unmatchedStatement.length === 0 && reconciliation.unmatchedEntries.length === 0
}

export function difference(reconciliation: Reconciliation): readonly Money[] {
  return reconciliation.unmatchedStatement.map(item => item.amount)
}
