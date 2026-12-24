import { ParseError, ValidationError } from '../foundations/errors.js'

export interface CsvOptions {
  readonly delimiter?: string
  readonly quote?: string
  readonly trim?: boolean
  readonly skipEmpty?: boolean
}

interface Reader {
  readonly text: string
  readonly delimiter: string
  readonly quote: string
  at: number
}

function assertOptions(options: CsvOptions): Required<Pick<CsvOptions, 'delimiter' | 'quote'>> & CsvOptions {
  const delimiter = options.delimiter ?? ','
  const quote = options.quote ?? '"'
  if (delimiter.length !== 1 || quote.length !== 1 || delimiter === quote) {
    throw new ValidationError('INVALID_VALUE', 'CSV delimiter and quote must be single, different characters')
  }
  if (delimiter === '\n' || delimiter === '\r' || quote === '\n' || quote === '\r') {
    throw new ValidationError('INVALID_VALUE', 'CSV controls cannot be line endings')
  }
  return { ...options, delimiter, quote }
}

function readQuoted(reader: Reader): string {
  const { text, quote } = reader
  let value = ''
  reader.at += 1
  while (reader.at < text.length) {
    const character = text[reader.at]
    if (character === quote) {
      if (text[reader.at + 1] === quote) {
        value += quote
        reader.at += 2
        continue
      }
      reader.at += 1
      return value
    }
    value += character
    reader.at += 1
  }
  throw new ParseError('Unterminated CSV quoted field', { offset: reader.at })
}

function readField(reader: Reader): string {
  const { text, delimiter, quote } = reader
  if (text[reader.at] === quote) return readQuoted(reader)
  let value = ''
  while (reader.at < text.length && text[reader.at] !== delimiter && text[reader.at] !== '\n' && text[reader.at] !== '\r') {
    value += text[reader.at]
    reader.at += 1
  }
  return value
}

export function parseCsv(input: string, options: CsvOptions = {}): readonly (readonly string[])[] {
  const { delimiter, quote, trim = false, skipEmpty = false } = assertOptions(options)
  const reader: Reader = { text: input.replace(/^\uFEFF/, ''), delimiter, quote, at: 0 }
  const rows: string[][] = []
  while (reader.at < reader.text.length) {
    const row: string[] = []
    while (true) {
      let field = readField(reader)
      if (trim) field = field.trim()
      row.push(field)
      if (reader.text[reader.at] === delimiter) {
        reader.at += 1
        continue
      }
      break
    }
    if (reader.text[reader.at] === '\r') reader.at += 1
    if (reader.text[reader.at] === '\n') reader.at += 1
    if (!skipEmpty || row.some(field => field.length > 0)) rows.push(row)
  }
  return rows
}

function quoteField(value: string, delimiter: string, quote: string): string {
  const needsQuotes = value.includes(delimiter) || value.includes(quote) || /[\r\n]/.test(value)
    || /^\s|\s$/.test(value) || value.startsWith('\uFEFF')
  if (!needsQuotes) return value
  return `${quote}${value.replaceAll(quote, `${quote}${quote}`)}${quote}`
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return ''
  switch (typeof value) {
    case 'string':
      return value
    case 'number':
    case 'bigint':
    case 'boolean':
      return String(value)
    case 'object':
      return JSON.stringify(value) ?? ''
    default:
      return ''
  }
}

export function stringifyCsv(rows: readonly (readonly unknown[])[], options: CsvOptions = {}): string {
  const { delimiter, quote } = assertOptions(options)
  return rows.map(row => row.map(value => {
    return quoteField(cell(value), delimiter, quote)
  }).join(delimiter)).join('\n')
}

export interface CsvTable {
  readonly headers: readonly string[]
  readonly rows: readonly (readonly string[])[]
}

export function parseTable(input: string, options: CsvOptions = {}): CsvTable {
  const rows = parseCsv(input, options)
  if (!rows.length) return { headers: Object.freeze([]), rows: Object.freeze([]) }
  const headers = [...rows[0]]
  if (headers.some(header => !header.trim())) throw new ParseError('CSV headers must be nonempty')
  if (new Set(headers).size !== headers.length) throw new ParseError('CSV headers must be unique')
  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index].length !== headers.length) {
      throw new ParseError('CSV row has the wrong number of fields', { row: index + 1, expected: headers.length })
    }
  }
  return Object.freeze({ headers: Object.freeze(headers), rows: Object.freeze(rows.slice(1)) })
}

export function records(table: CsvTable): readonly Readonly<Record<string, string>>[] {
  return Object.freeze(table.rows.map(row => Object.freeze(Object.fromEntries(
    table.headers.map((header, index) => [header, row[index]]),
  ))))
}

export function table(rows: readonly Readonly<Record<string, unknown>>[], headers?: readonly string[]): CsvTable {
  const names = headers ?? [...new Set(rows.flatMap(row => Object.keys(row)))]
  if (new Set(names).size !== names.length) throw new ValidationError('INVALID_VALUE', 'CSV headers must be unique')
  return {
    headers: names,
    rows: rows.map(row => names.map(name => cell(row[name]))),
  }
}
