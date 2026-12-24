import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import type { Plan, Task, Unit } from '../../../../src/contracts.ts'

export const sampleRoot = join(import.meta.dirname, 'sample')
export const sourceRoot = join(sampleRoot, 'src')

interface TaskSpec {
  readonly id: string
  readonly dependencies?: readonly string[]
  readonly obligations?: readonly string[]
}

interface UnitSpec {
  readonly id: string
  readonly directory: string
  readonly contract: string
  readonly dependencies: readonly string[]
  readonly tasks: readonly TaskSpec[]
}

const definitions: readonly UnitSpec[] = [
  {
    id: 'foundations', directory: 'foundations', dependencies: [],
    contract: 'Exact arithmetic, currencies, calendar dates and the shared error taxonomy.',
    tasks: [
      { id: 'errors' },
      { id: 'decimal', dependencies: ['errors'], obligations: ['exact-decimal'] },
      { id: 'dates', dependencies: ['errors'], obligations: ['calendar-period'] },
      { id: 'money', dependencies: ['decimal', 'dates'], obligations: ['currency-rounding'] },
    ],
  },
  {
    id: 'documents', directory: 'documents', dependencies: ['foundations'],
    contract: 'Validated business records built from the foundation primitives.',
    tasks: [
      { id: 'csv', obligations: ['csv-roundtrip'] },
      { id: 'accounts' },
      { id: 'journal', dependencies: ['accounts'], obligations: ['double-entry'] },
      { id: 'imports', dependencies: ['csv', 'journal'] },
    ],
  },
  {
    id: 'analysis', directory: 'analysis', dependencies: ['documents'],
    contract: 'Rules, reports and reconciliation over accepted documents; also the public entry point.',
    tasks: [
      { id: 'rules' },
      { id: 'reports', dependencies: ['rules'], obligations: ['report-balance'] },
      { id: 'rollup', dependencies: ['reports'] },
      { id: 'reconciliation', dependencies: ['reports'], obligations: ['reconciliation'] },
      { id: 'index', dependencies: ['rules', 'reports', 'rollup', 'reconciliation'] },
    ],
  },
]

export const obligationDescriptions: Readonly<Record<string, string>> = Object.freeze({
  'exact-decimal': 'Decimal arithmetic preserves precision and applies explicit rounding modes.',
  'calendar-period': 'Calendar arithmetic clamps months and treats periods as inclusive.',
  'currency-rounding': 'Money keeps currency precision and allocates without losing minor units.',
  'csv-roundtrip': 'CSV handles quoting, embedded line breaks and validated table widths.',
  'double-entry': 'Journal entries balance and reports retain signed normal balances.',
  'report-balance': 'Trial balances, ledgers and totals reconcile to the accepted journal.',
  reconciliation: 'Statement lines match by signed amount, currency and date without duplicate use.',
})

function paths(directory: string, name: string) {
  return {
    sources: [`src/${directory}/${name}.ts`, `src/${directory}/${name}.test.ts`],
    paths: [`src/${directory}/${name}.js`, `src/${directory}/${name}.test.js`],
  }
}

export function documentSpine(): Readonly<Record<string, string>> {
  return Object.freeze({
    'src/documents/api.js': [
      "export * from './csv.js'",
      "export * from './accounts.js'",
      "export * from './imports.js'",
      "export * from './journal.js'",
      '',
    ].join('\n'),
  })
}

export function plan(options: { wideDocuments?: boolean } = {}): Plan {
  const mappings: Record<string, string> = {}
  const units: Unit[] = definitions.map(unit => ({
    id: unit.id,
    root: `src/${unit.directory}`,
    contract: unit.contract,
    dependsOn: [...unit.dependencies],
    mode: 'serial',
    spine: options.wideDocuments && unit.id === 'documents' ? ['src/documents/api.js'] : [],
    wiring: {},
    tasks: unit.tasks.map(spec => {
      const target = paths(unit.directory, spec.id)
      for (const [index, source] of target.sources.entries()) mappings[source] = target.paths[index]
      const task: Task = {
        id: spec.id,
        description: `Port ${spec.id} and its behavior tests.`,
        sources: target.sources,
        paths: target.paths,
        dependsOn: [...spec.dependencies ?? []],
        obligations: [...spec.obligations ?? []],
        estimatedLines: 160,
      }
      return task
    }),
  }))
  return {
    architecture: [
      'A dependency-free ECMAScript ledger library.',
      'Foundations hold exact numbers, calendar values and typed errors.',
      'Documents validate accounts, CSV imports and balanced journal entries.',
      'Analysis classifies, reports and reconciles records and exposes the public surface.',
    ].join(' '),
    units,
    obligations: Object.entries(obligationDescriptions).map(([id, description]) => ({ id, description })),
    finalization: { tests: ['tests/acceptance.test.js'], documentation: ['README.md'] },
    fileMappings: mappings,
  }
}

export function transpileSource(text: string): string {
  const output = ts.transpileModule(text, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  })
  if (output.diagnostics?.length) throw new Error(`Sample did not transpile: ${text.slice(0, 80)}`)
  return output.outputText.replace(/from '(\.[^']+)\.ts'/g, "from '$1.js'")
}

export function compiledSample(): Readonly<Record<string, string>> {
  const contents: Record<string, string> = {}
  for (const file of readdirSync(sourceRoot, { recursive: true, encoding: 'utf8' }).sort()) {
    if (!file.endsWith('.ts')) continue
    contents[`src/${file.replace(/\.ts$/, '.js')}`] = transpileSource(readFileSync(join(sourceRoot, file), 'utf8'))
  }
  return Object.freeze(contents)
}

export function acceptanceTest(): string {
  return [
    "import assert from 'node:assert/strict'",
    "import { test } from 'node:test'",
    "import {",
    '  account, addDays, addDecimal, allocateMoney, balances, decimal, entry, formatDate, formatMoney,',
    '  formatDecimal, money, parseDate, parseDecimal, parseJournalCsv, parseCsv, parseTable, posting,',
    '  reconcile, records, stringifyCsv, trialBalance, validateChart, validateRules, evaluateRules,',
    "} from '../src/analysis/index.js'",
    '',
    "test('exact arithmetic, dates and money compose through the public entry point', () => {",
    "  assert.equal(formatDecimal(addDecimal(parseDecimal('0.10'), parseDecimal('0.20'))), '0.3')",
    "  assert.equal(formatDate(addDays(parseDate('2024-02-28'), 1)), '2024-02-29')",
    "  assert.deepEqual(allocateMoney(money('0.05', 'USD'), [1, 1, 1]).parts.map(formatMoney), ['0.02', '0.02', '0.01'])",
    '})',
    '',
    "test('CSV imports produce balanced entries and a reconciled report', () => {",
    '  const accounts = validateChart([',
    "    account({ id: 'assets.bank', name: 'Bank', type: 'asset' }),",
    "    account({ id: 'income.sales', name: 'Sales', type: 'income' }),",
    '  ])',
    '  const csv = stringifyCsv([',
    "    ['date', 'id', 'description', 'amount'],",
    "    ['2024-04-01', 'INV-1', 'Cash sale', '20.00'],",
    '  ])',
    '  const imported = parseJournalCsv(csv, {',
    '    accounts: [...accounts.values()], currency: \'USD\', debitAccount: \'assets.bank\', creditAccount: \'income.sales\',',
    '    idColumn: \'id\',',
    '  })',
    '  assert.deepEqual(imported.issues, [])',
    '  const report = trialBalance(imported.entries, [...accounts.values()])',
    "  assert.equal(formatMoney(report.rows.find(row => row.account === 'assets.bank').normal), '20.00')",
    '  const line = { id: "s1", date: parseDate("2024-04-01"), amount: money("20.00", "USD") }',
    '  const result = reconcile(imported.entries, [line], [...accounts.values()], { account: "assets.bank" })',
    '  assert.equal(result.matches.length, 1)',
    '})',
    '',
    "test('table parsing and classification share the same public surface', () => {",
    "  const table = parseTable('id,value\\n1,10\\n2,20')",
    '  assert.deepEqual(records(table).map(row => Number(row.value)), [10, 20])',
    '  assert.deepEqual(parseCsv(stringifyCsv(table.rows)), table.rows)',
    '  const rules = validateRules([{ id: "tag", when: { kind: "memo-contains", text: "sale" }, action: { addTags: { kind: "income" } } }])',
    '  assert.equal(evaluateRules(rules, { date: parseDate("2024-01-01"), amount: money("1", "USD"), memo: "Sale" }).tags.kind, "income")',
    '})',
  ].join('\n')
}

export function documentation(): string {
  return [
    '# Migrated ledger library',
    '',
    'This package contains ES modules for exact decimals, currencies, dates, CSV,',
    'accounts, journal entries, classification rules, reports and reconciliation.',
    '',
    'The public entry point is `src/analysis/index.js`. Every module has behavior',
    'tests; run them with `node --test`. `node --check` validates syntax through',
    'the configured build command.',
    '',
    'Amounts are decimal strings until parsed, and currencies round at their own',
    'precision. Journal entries must balance. Imported CSV rows with invalid',
    'fields are reported instead of becoming entries.',
    '',
  ].join('\n')
}
