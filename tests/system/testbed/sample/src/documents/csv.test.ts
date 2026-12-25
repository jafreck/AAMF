import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCsv, parseTable, records, stringifyCsv, table } from './csv.js'

test('parses quoting, escaped quotes, embedded breaks and CRLF', () => {
  const input = 'name,note\r\nAlice,"a, b"\r\nBob,"said ""hi"""\r\nCara,"one\ntwo"\r\n'
  assert.deepEqual(parseCsv(input), [
    ['name', 'note'], ['Alice', 'a, b'], ['Bob', 'said "hi"'], ['Cara', 'one\ntwo'],
  ])
})

test('round trips fields that need quoting', () => {
  const rows = [['id', 'text'], ['1', ' plain '], ['2', 'a,b'], ['3', 'line\nbreak'], ['4', 'say "yes"']]
  assert.deepEqual(parseCsv(stringifyCsv(rows)), rows)
})

test('validates headers and widths when reading tables', () => {
  assert.throws(() => parseTable('a,a\n1,2'), /unique/i)
  assert.throws(() => parseTable('a,b\n1'), /number of fields/i)
  const parsed = parseTable('id,amount\n1,10.00\n2,20.00')
  assert.deepEqual(records(parsed), [{ id: '1', amount: '10.00' }, { id: '2', amount: '20.00' }])
  assert.equal(stringifyCsv(table([{ b: 2, a: 1 }], ['a', 'b']).rows), '1,2')
})

test('supports alternate delimiters and rejects an unterminated quote', () => {
  assert.deepEqual(parseCsv('a;b\n1;"x;y"', { delimiter: ';' }), [['a', 'b'], ['1', 'x;y']])
  assert.throws(() => parseCsv('a,"b'), /unterminated/i)
})
