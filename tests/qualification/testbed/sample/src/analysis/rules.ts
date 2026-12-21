import { compareDates, type CivilDate } from '../foundations/dates.js'
import { RuleError } from '../foundations/errors.js'
import { compareMoney, type Money } from '../foundations/money.js'

export interface RuleContext {
  readonly date: CivilDate
  readonly amount: Money
  readonly memo: string
  readonly account?: string
  readonly tags?: Readonly<Record<string, string>>
}

export type Condition =
  | { readonly kind: 'amount-at-least'; readonly value: Money }
  | { readonly kind: 'amount-at-most'; readonly value: Money }
  | { readonly kind: 'memo-contains'; readonly text: string }
  | { readonly kind: 'memo-matches'; readonly pattern: string }
  | { readonly kind: 'account-prefix'; readonly prefix: string }
  | { readonly kind: 'date-between'; readonly start: CivilDate; readonly end: CivilDate }
  | { readonly kind: 'tag-equals'; readonly name: string; readonly value: string }
  | { readonly kind: 'all'; readonly conditions: readonly Condition[] }
  | { readonly kind: 'any'; readonly conditions: readonly Condition[] }
  | { readonly kind: 'not'; readonly condition: Condition }

export interface RuleAction {
  readonly account?: string
  readonly addTags?: Readonly<Record<string, string>>
}

export interface Rule {
  readonly id: string
  readonly when: Condition
  readonly action: RuleAction
  readonly stop?: boolean
}

export interface RuleMatch {
  readonly rule: Rule
  readonly account?: string
  readonly tags: Readonly<Record<string, string>>
}

export interface Decision {
  readonly account?: string
  readonly tags: Readonly<Record<string, string>>
  readonly matched: readonly string[]
}

const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/

function checkCondition(condition: Condition, depth: number): void {
  if (depth > 20) throw new RuleError('Rule condition nesting is too deep')
  switch (condition.kind) {
    case 'amount-at-least':
    case 'amount-at-most':
      if (condition.value.amount.coefficient < 0n) throw new RuleError('Rule amount must be nonnegative')
      break
    case 'memo-contains':
      if (!condition.text.trim()) throw new RuleError('Memo text must not be empty')
      break
    case 'memo-matches':
      try {
        new RegExp(condition.pattern, 'u')
      } catch {
        throw new RuleError(`Invalid memo pattern: ${condition.pattern}`)
      }
      break
    case 'account-prefix':
      if (!condition.prefix.trim()) throw new RuleError('Account prefix must not be empty')
      break
    case 'date-between':
      if (compareDates(condition.start, condition.end) > 0) throw new RuleError('Rule date range is reversed')
      break
    case 'tag-equals':
      if (!condition.name.trim()) throw new RuleError('Tag name must not be empty')
      break
    case 'all':
    case 'any':
      if (!condition.conditions.length) throw new RuleError('Composite condition needs at least one child')
      condition.conditions.forEach(child => checkCondition(child, depth + 1))
      break
    case 'not':
      checkCondition(condition.condition, depth + 1)
      break
    default: {
      const exhaustive: never = condition
      throw new RuleError(`Unknown rule condition: ${String(exhaustive)}`)
    }
  }
}

export function validateRules(rules: readonly Rule[]): readonly Rule[] {
  const ids = new Set<string>()
  for (const rule of rules) {
    if (!RULE_ID.test(rule.id)) throw new RuleError(`Invalid rule id: ${rule.id}`)
    if (ids.has(rule.id)) throw new RuleError(`Duplicate rule id: ${rule.id}`)
    ids.add(rule.id)
    checkCondition(rule.when, 0)
    if (rule.action.account === undefined && rule.action.addTags === undefined) {
      throw new RuleError('Rule action must set an account or tags')
    }
    if (rule.action.account !== undefined && !rule.action.account.trim()) throw new RuleError('Target account must not be empty')
    for (const name of Object.keys(rule.action.addTags ?? {})) {
      if (!name.trim()) throw new RuleError('Tag names must not be empty')
    }
  }
  return rules
}

function matches(condition: Condition, context: RuleContext): boolean {
  switch (condition.kind) {
    case 'amount-at-least':
      return compareMoney(context.amount, condition.value) >= 0
    case 'amount-at-most':
      return compareMoney(context.amount, condition.value) <= 0
    case 'memo-contains':
      return context.memo.toLowerCase().includes(condition.text.toLowerCase())
    case 'memo-matches':
      return new RegExp(condition.pattern, 'u').test(context.memo)
    case 'account-prefix':
      return context.account !== undefined && context.account.startsWith(condition.prefix)
    case 'date-between':
      return compareDates(condition.start, context.date) <= 0 && compareDates(context.date, condition.end) <= 0
    case 'tag-equals':
      return context.tags?.[condition.name] === condition.value
    case 'all':
      return condition.conditions.every(child => matches(child, context))
    case 'any':
      return condition.conditions.some(child => matches(child, context))
    case 'not':
      return !matches(condition.condition, context)
  }
}

export function matchesRule(rule: Rule, context: RuleContext): boolean {
  return matches(rule.when, context)
}

export function evaluateRules(rules: readonly Rule[], context: RuleContext): Decision {
  validateRules(rules)
  let account: string | undefined = context.account
  let tags: Record<string, string> = { ...context.tags }
  const matched: string[] = []
  for (const rule of rules) {
    if (!matches(rule.when, { ...context, account, tags })) continue
    matched.push(rule.id)
    if (rule.action.account !== undefined) account = rule.action.account
    if (rule.action.addTags !== undefined) tags = { ...tags, ...rule.action.addTags }
    if (rule.stop) break
  }
  return Object.freeze({ ...(account === undefined ? {} : { account }), tags: Object.freeze(tags), matched: Object.freeze(matched) })
}

export function amountAtLeast(value: Money): Condition {
  return { kind: 'amount-at-least', value }
}

export function amountAtMost(value: Money): Condition {
  return { kind: 'amount-at-most', value }
}

export function memoContains(text: string): Condition {
  return { kind: 'memo-contains', text }
}

export function allOf(...conditions: readonly Condition[]): Condition {
  return { kind: 'all', conditions }
}

export function anyOf(...conditions: readonly Condition[]): Condition {
  return { kind: 'any', conditions }
}

export function not(condition: Condition): Condition {
  return { kind: 'not', condition }
}

export function ruleSet(rules: readonly Rule[]): ReadonlyMap<string, Rule> {
  return new Map(validateRules(rules).map(rule => [rule.id, rule]))
}
