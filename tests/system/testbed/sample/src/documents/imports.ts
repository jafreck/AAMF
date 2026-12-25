import { parseDecimal } from '../foundations/decimal.js'
import { parseDate } from '../foundations/dates.js'
import { money, type Money } from '../foundations/money.js'
import { type Account, validateChart } from './accounts.js'
import { parseTable, records, type CsvOptions } from './csv.js'
import { entry, posting, type JournalEntry } from './journal.js'

export interface ImportOptions {
  readonly accounts: readonly Account[]
  readonly currency: string
  readonly debitAccount: string
  readonly creditAccount: string
  readonly dateColumn?: string
  readonly descriptionColumn?: string
  readonly amountColumn?: string
  readonly idColumn?: string
  readonly csv?: CsvOptions
}

export interface ImportIssue {
  readonly row: number
  readonly field: string
  readonly message: string
}

export interface ImportResult {
  readonly entries: readonly JournalEntry[]
  readonly issues: readonly ImportIssue[]
}

interface Columns {
  readonly date: string
  readonly description: string
  readonly amount: string
  readonly id?: string
}

function columns(options: ImportOptions, headers: readonly string[]): Columns {
  const pick = (preferred: string | undefined, fallback: string): string => {
    const selected = preferred ?? fallback
    if (!headers.includes(selected)) throw new Error(`Missing CSV column: ${selected}`)
    return selected
  }
  const selected = {
    date: pick(options.dateColumn, 'date'),
    description: pick(options.descriptionColumn, 'description'),
    amount: pick(options.amountColumn, 'amount'),
  }
  const id = options.idColumn === undefined ? undefined : pick(options.idColumn, 'id')
  return id === undefined ? selected : { ...selected, id }
}

function validAccount(id: string, chart: ReadonlyMap<string, Account>): boolean {
  const selected = chart.get(id)
  return selected !== undefined && !selected.archived
}

export function parseJournalCsv(input: string, options: ImportOptions): ImportResult {
  const chart = validateChart(options.accounts)
  if (!validAccount(options.debitAccount, chart)) throw new Error(`Unknown debit account: ${options.debitAccount}`)
  if (!validAccount(options.creditAccount, chart)) throw new Error(`Unknown credit account: ${options.creditAccount}`)
  const table = parseTable(input, options.csv)
  const selected = columns(options, table.headers)
  const rowRecords = records(table)
  const entries: JournalEntry[] = []
  const issues: ImportIssue[] = []
  const ids = new Set<string>()
  for (const [index, row] of rowRecords.entries()) {
    const rowNumber = index + 2
    const id = (selected.id === undefined ? `import-${rowNumber}` : row[selected.id]?.trim())
    if (!id) {
      issues.push({ row: rowNumber, field: 'id', message: 'Entry id is missing' })
      continue
    }
    if (ids.has(id)) {
      issues.push({ row: rowNumber, field: 'id', message: `Duplicate entry id: ${id}` })
      continue
    }
    let field = 'date'
    try {
      const date = parseDate(row[selected.date]?.trim() ?? '')
      field = 'description'
      const description = row[selected.description]?.trim() ?? ''
      if (!description) throw new Error('Description is missing')
      field = 'amount'
      const amount = parseDecimal(row[selected.amount]?.trim() ?? '')
      if (amount.coefficient <= 0n) throw new Error('Amount must be positive')
      const value: Money = money(amount, options.currency)
      field = 'entry'
      const created = entry({
        id, date, description,
        postings: [
          posting(options.debitAccount, 'debit', value),
          posting(options.creditAccount, 'credit', value),
        ],
      })
      ids.add(id)
      entries.push(created)
    } catch (error) {
      issues.push({ row: rowNumber, field, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return Object.freeze({ entries: Object.freeze(entries), issues: Object.freeze(issues) })
}

export function formatImportIssues(issues: readonly ImportIssue[]): string {
  return issues.map(issue => `row ${issue.row}, ${issue.field}: ${issue.message}`).join('\n')
}

export function acceptedEntries(result: ImportResult): readonly JournalEntry[] {
  if (result.issues.length) throw new Error(`Import has ${result.issues.length} issue(s)`)
  return result.entries
}
