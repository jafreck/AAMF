import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AccountError, assertValue, errorCode, LedgerError } from './errors.js'

test('carries stable codes and immutable details', () => {
  const error = new AccountError('Missing account', { id: 'missing' })
  assert.equal(error.code, 'INVALID_ACCOUNT')
  assert.equal(errorCode(error), 'INVALID_ACCOUNT')
  assert.equal(Object.isFrozen(error.details), true)
  assert.throws(() => assertValue(false, 'bad value', { field: 'x' }), (thrown: unknown) =>
    thrown instanceof LedgerError && thrown.code === 'INVALID_VALUE')
})
