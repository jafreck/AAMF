import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseDate } from '../foundations/dates.js'
import { money } from '../foundations/money.js'
import { allOf, amountAtLeast, amountAtMost, anyOf, evaluateRules, memoContains, not, validateRules, type Rule } from './rules.js'

const rules: Rule[] = [
  {
    id: 'rent', when: allOf(amountAtLeast(money('500', 'USD')), memoContains('rent')),
    action: { account: 'expense.rent', addTags: { class: 'fixed' } },
  },
  {
    id: 'small', when: allOf(amountAtMost(money('20', 'USD')), not(memoContains('tip'))),
    action: { addTags: { class: 'small' } },
  },
  {
    id: 'catch-all', when: anyOf(amountAtLeast(money('10', 'USD')), memoContains('other')),
    action: { addTags: { reviewed: 'yes' } }, stop: true,
  },
]

const context = {
  date: parseDate('2024-03-01'), amount: money('1200', 'USD'), memo: 'Office rent for March',
}

test('evaluates nested predicates in order', () => {
  const result = evaluateRules(rules, context)
  assert.equal(result.account, 'expense.rent')
  assert.equal(result.tags.class, 'fixed')
  assert.deepEqual(result.matched, ['rent', 'catch-all'])
  assert.equal(result.tags.reviewed, 'yes')
})

test('starts from the supplied account and merges tags', () => {
  const result = evaluateRules(rules, { ...context, amount: money('15', 'USD'), memo: 'Tip', account: 'expense.labor', tags: { source: 'manual' } })
  assert.equal(result.account, 'expense.labor')
  assert.equal(result.tags.source, 'manual')
  assert.equal(result.tags.reviewed, 'yes')
})

test('rejects malformed or duplicate rules', () => {
  assert.throws(() => validateRules([{ id: 'a', when: memoContains(''), action: { addTags: { x: 'y' } } }]), /empty/i)
  assert.throws(() => validateRules([{ id: 'a', when: memoContains('rent'), action: { account: 'x' } },
    { id: 'a', when: memoContains('rent'), action: { account: 'y' } }]), /duplicate/i)
  assert.throws(() => validateRules([{ id: 'a', when: memoContains('rent'), action: {} }]), /action/i)
})
