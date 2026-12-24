import { AccountError } from '../foundations/errors.js'

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense'

export interface Account {
  readonly id: string
  readonly name: string
  readonly type: AccountType
  readonly parent?: string
  readonly archived?: boolean
}

export interface AccountNode {
  readonly account: Account
  readonly depth: number
  readonly children: readonly AccountNode[]
}

const TYPES = new Set<AccountType>(['asset', 'liability', 'equity', 'income', 'expense'])
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/

export function account(input: Omit<Account, 'id'> & { id: string }): Account {
  if (!ID_PATTERN.test(input.id)) throw new AccountError(`Invalid account id: ${input.id}`, { id: input.id })
  if (!input.name.trim()) throw new AccountError('Account name must not be empty', { id: input.id })
  if (!TYPES.has(input.type)) throw new AccountError(`Unknown account type: ${input.type}`, { id: input.id })
  if (input.parent === input.id) throw new AccountError('An account cannot be its own parent', { id: input.id })
  return Object.freeze({ ...input, id: input.id.trim(), name: input.name.trim() })
}

export function validateChart(accounts: readonly Account[]): ReadonlyMap<string, Account> {
  const chart = new Map<string, Account>()
  for (const item of accounts) {
    if (chart.has(item.id)) throw new AccountError(`Duplicate account: ${item.id}`, { id: item.id })
    account(item)
    chart.set(item.id, item)
  }
  for (const item of chart.values()) {
    if (item.parent !== undefined && !chart.has(item.parent)) {
      throw new AccountError(`Missing parent account: ${item.parent}`, { id: item.id, parent: item.parent })
    }
  }
  for (const item of chart.values()) {
    const seen = new Set<string>()
    let current: Account | undefined = item
    while (current) {
      if (seen.has(current.id)) throw new AccountError(`Account cycle includes ${current.id}`, { id: current.id })
      seen.add(current.id)
      current = current.parent === undefined ? undefined : chart.get(current.parent)
    }
  }
  return chart
}

export function isDebitNormal(type: AccountType): boolean {
  return type === 'asset' || type === 'expense'
}

export function debitSign(type: AccountType): 1 | -1 {
  return isDebitNormal(type) ? 1 : -1
}

export function accountPath(id: string, chart: ReadonlyMap<string, Account>): readonly Account[] {
  const path: Account[] = []
  const seen = new Set<string>()
  let current = chart.get(id)
  if (!current) throw new AccountError(`Unknown account: ${id}`, { id })
  while (current) {
    if (seen.has(current.id)) throw new AccountError(`Account cycle includes ${current.id}`, { id })
    seen.add(current.id)
    path.unshift(current)
    current = current.parent === undefined ? undefined : chart.get(current.parent)
  }
  return Object.freeze(path)
}

export function fullName(id: string, chart: ReadonlyMap<string, Account>): string {
  return accountPath(id, chart).map(item => item.name).join(' / ')
}

export function buildTree(accounts: readonly Account[], parent?: string, depth = 0): readonly AccountNode[] {
  return accounts.filter(item => item.parent === parent).map(item => Object.freeze({
    account: item,
    depth,
    children: buildTree(accounts, item.id, depth + 1),
  }))
}

export function descendants(id: string, accounts: readonly Account[]): ReadonlySet<string> {
  const found = new Set<string>([id])
  let changed = true
  while (changed) {
    changed = false
    for (const item of accounts) {
      if (item.parent !== undefined && found.has(item.parent) && !found.has(item.id)) {
        found.add(item.id)
        changed = true
      }
    }
  }
  return found
}

export function leafAccounts(accounts: readonly Account[]): readonly Account[] {
  const parents = new Set(accounts.flatMap(item => item.parent === undefined ? [] : [item.parent]))
  return accounts.filter(item => !parents.has(item.id)).sort((a, b) => a.id.localeCompare(b.id))
}

export function searchAccounts(accounts: readonly Account[], query: string): readonly Account[] {
  const needle = query.trim().toLowerCase()
  return accounts.filter(item => item.name.toLowerCase().includes(needle) || item.id.toLowerCase().includes(needle))
    .sort((left, right) => left.id.localeCompare(right.id))
}
