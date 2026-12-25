#!/usr/bin/env node
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { agentJob, role, type AgentJobId, type CheckedDispatch, type Role, type Usage } from '../../src/contracts.ts'
import { createDispatch } from '../../src/agents/index.ts'
import { database, migrate, type Action } from '../../src/run.ts'
import { readFacts } from '../../src/state/read-facts.ts'
import { open } from '../../src/state/schema.ts'
import { schema, type Spec } from '../../src/spec.ts'
import type { Stop } from '../../src/migration/stages.ts'
import { inScope } from '../../src/contracts.ts'
import { createWorld, removeWorld, scriptedDispatch, start, type World } from '../fake-integration/scenarios/testbed/world.ts'

export type LiveRuntime = Exclude<Spec['agents']['runtime'], 'replay'>

export interface LiveSelector {
  readonly role?: Role
  readonly job?: AgentJobId
  readonly stage?: number
  readonly scope?: string
}

export interface LiveOptions {
  readonly runtime: LiveRuntime
  readonly model: string
  readonly cliCommand?: string
  readonly maxCalls: number
  readonly selector?: LiveSelector
  readonly deepseekAuth?: Spec['agents']['deepseek']['auth']
  readonly deepseekHome?: string
}

export interface LiveGuard {
  readonly command: string
  readonly counter: string
  readonly maxCalls: number
  count(): number
}

export function liveModeBlocked(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CI)
}

export interface LiveStats {
  routed: number
  attempts: number
  readonly usage: Usage[]
}

export interface LiveSession {
  readonly dispatch: CheckedDispatch
  readonly guard: LiveGuard
  readonly stats: LiveStats
}

const commands: Readonly<Record<LiveRuntime, string>> = {
  copilot: 'copilot', 'claude-code': 'claude', deepseek: 'dsh', antigravity: 'agy',
}

function scopeMatches(root: string, selected: string): boolean {
  return inScope([root], selected) || inScope([selected], root)
}

export function liveMatches(selector: LiveSelector | undefined, work: {
  readonly role: Role
  readonly job?: AgentJobId
  readonly stage?: number
  readonly scope: readonly string[]
}): boolean {
  if (!selector) return true
  if (selector.role !== undefined && selector.role !== work.role) return false
  if (selector.job !== undefined && selector.job !== work.job) return false
  if (selector.stage !== undefined && selector.stage !== work.stage) return false
  if (selector.scope !== undefined && !work.scope.some(root => scopeMatches(root, selector.scope!))) return false
  return true
}

export function createLiveGuard(directory: string, command: string, maxCalls: number): LiveGuard {
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 1) throw new Error('Live call budget must be a positive integer')
  const area = join(directory, `live-${randomUUID()}`)
  const counter = join(area, 'count.txt')
  const guard = join(area, 'cli.mjs')
  mkdirSync(area, { recursive: true })
  writeFileSync(counter, '0')
  const config = JSON.stringify({ command, counter, maxCalls })
  writeFileSync(guard, [
    '#!/usr/bin/env node',
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "import { spawnSync } from 'node:child_process'",
    `const config = ${config}`,
    "const used = Number(readFileSync(config.counter, 'utf8'))",
    'if (used >= config.maxCalls) {',
    "  console.error('AAMF live call budget exhausted: ' + config.maxCalls)",
    '  process.exit(78)',
    '}',
    "writeFileSync(config.counter, String(used + 1))",
    'const result = spawnSync(config.command, process.argv.slice(2), { stdio: "inherit", env: process.env })',
    'if (result.error) {',
    '  console.error(result.error.message)',
    '  process.exit(127)',
    '}',
    'process.exit(result.status ?? 1)',
    '',
  ].join('\n'))
  chmodSync(guard, 0o755)
  return {
    command: guard,
    counter,
    maxCalls,
    count: () => Number(readFileSync(counter, 'utf8')),
  }
}

function liveSpec(world: World, guard: LiveGuard, options: LiveOptions): Spec {
  const spec = structuredClone(world.spec)
  spec.agents.runtime = options.runtime
  spec.agents.cliCommand = guard.command
  spec.agents.concurrency = 1
  if (options.deepseekAuth !== undefined) spec.agents.deepseek.auth = options.deepseekAuth
  if (options.deepseekHome !== undefined) spec.agents.deepseek.home = options.deepseekHome
  for (const tier of ['fast', 'balanced', 'frontier'] as const) {
    spec.agents.tiers[tier] = { ...spec.agents.tiers[tier], model: options.model }
  }
  return schema.parse(spec)
}

export function createLiveSession(world: World, options: LiveOptions): LiveSession {
  const command = options.cliCommand ?? process.env.AAMF_LIVE_CLI ?? commands[options.runtime]
  if (!command) throw new Error(`No CLI is configured for ${options.runtime}`)
  const guard = createLiveGuard(world.root, command, options.maxCalls)
  const live = createDispatch(liveSpec(world, guard, options))
  const scripted = scriptedDispatch(world)
  const stats: LiveStats = { routed: 0, attempts: 0, usage: [] }
  const accounting = (base: Parameters<CheckedDispatch>[2]) => ({
    start: (prefix: string, model: string, prompt: string, metadata?: Parameters<typeof base.start>[3]) => {
      stats.attempts += 1
      return base.start(prefix, model, prompt, metadata)
    },
    finish: (id: string, usage: Usage, error?: string) => {
      stats.usage.push({ ...usage })
      return base.finish(id, usage, error)
    },
  })
  const dispatch: CheckedDispatch = (work, env, base) => {
    if (!liveMatches(options.selector, work)) return scripted(work, env, base)
    stats.routed += 1
    return live(work, env, accounting(base))
  }
  return { dispatch, guard, stats }
}

export interface LiveSummary {
  readonly assignments: number
  readonly attempts: number
  readonly physicalCalls: number
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly cost: number | null
}

export function liveSummary(session: LiveSession): LiveSummary {
  const sum = (field: 'input' | 'output' | 'cacheRead' | 'cacheWrite') =>
    session.stats.usage.reduce((total, usage) => total + (usage[field] ?? 0), 0)
  const costs = session.stats.usage.flatMap(usage => usage.cost === undefined ? [] : [usage.cost])
  return {
    assignments: session.stats.routed,
    attempts: session.stats.attempts,
    physicalCalls: session.guard.count(),
    input: sum('input'), output: sum('output'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'),
    cost: costs.length ? costs.reduce((total, cost) => total + cost, 0) : null,
  }
}

export async function migrateWithLive(world: World, action: Action, until: Stop, session: LiveSession) {
  return migrate(world.spec, action, until, new AbortController().signal, { checkedDispatch: session.dispatch })
}

const runtime = z.enum(['copilot', 'claude-code', 'deepseek', 'antigravity'])

function parseStop(value: string): Stop {
  switch (value) {
    case 'init':
    case 'plan':
    case 'skeleton':
    case 'oracle':
    case 'verified':
    case 'final':
      return value
  }
  if (value.startsWith('unit:')) return `unit:${value.slice(5)}`
  throw new Error(`Invalid boundary: ${value}`)
}

function usage(): string {
  return [
    'Usage: npm run test:testbed:live -- --authorize --runtime <copilot|claude-code|deepseek|antigravity>',
    '  --model <model> --max-calls <n> [--cli <executable>] [--from <boundary>] [--until <boundary>]',
    '  [--all | --role <role> --job <job> [--stage <n>] [--scope <path>]] [--keep]',
    '  [--deepseek-auth <api-key|account>] [--dsh-home <path>]',
    '',
    'With --all every agent invocation uses the real provider from the starting boundary.',
    'Otherwise only matching invocations use it; the rest remain scripted.',
  ].join('\n')
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      authorize: { type: 'boolean', default: false }, runtime: { type: 'string' }, model: { type: 'string' },
      cli: { type: 'string' }, 'max-calls': { type: 'string' }, from: { type: 'string', default: 'init' },
      until: { type: 'string', default: 'final' }, all: { type: 'boolean', default: false },
      role: { type: 'string' }, job: { type: 'string' }, stage: { type: 'string' }, scope: { type: 'string' },
      'deepseek-auth': { type: 'string' }, 'dsh-home': { type: 'string' },
      keep: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })
  if (values.help) {
    console.log(usage())
    return
  }
  if (liveModeBlocked(process.env)) throw new Error('Live agent mode is disabled in CI')
  if (!values.authorize) throw new Error(`Live calls require explicit authorization.\\n${usage()}`)
  if (typeof values.runtime !== 'string' || typeof values.model !== 'string' || typeof values['max-calls'] !== 'string') {
    throw new Error(`Missing live provider arguments.\\n${usage()}`)
  }
  const liveRuntime = runtime.parse(values.runtime)
  const selected = {
    ...(values.role === undefined ? {} : { role: role.parse(values.role) }),
    ...(values.job === undefined ? {} : { job: agentJob.parse(values.job) }),
    ...(values.stage === undefined ? {} : { stage: z.int().positive().parse(Number(values.stage)) }),
    ...(values.scope === undefined ? {} : { scope: z.string().min(1).parse(values.scope) }),
  }
  if (values.all && Object.keys(selected).length) throw new Error('--all cannot be combined with a selector')
  if (!values.all && !Object.keys(selected).length) throw new Error('Choose --all or at least one selector')
  const maxCalls = z.int().positive().parse(Number(values['max-calls']))
  const deepseekAuth = values['deepseek-auth'] === undefined
    ? undefined : z.enum(['api-key', 'account']).parse(values['deepseek-auth'])
  const world = createWorld({ responseCorrection: false })
  let session: LiveSession | undefined
  let head: Awaited<ReturnType<typeof start>> | undefined
  let failure: unknown
  try {
    await start(world, parseStop(values.from))
    session = createLiveSession(world, {
      runtime: liveRuntime, model: values.model, maxCalls,
      ...(values.cli === undefined ? {} : { cliCommand: values.cli }),
      ...(deepseekAuth === undefined ? {} : { deepseekAuth }),
      ...(values['dsh-home'] === undefined ? {} : { deepseekHome: z.string().min(1).parse(values['dsh-home']) }),
      ...(values.all ? {} : { selector: selected }),
    })
    head = await migrateWithLive(world, 'resume', parseStop(values.until), session)
    if (!session.stats.routed) throw new Error('The live selector matched no agent invocation')
  } catch (error) {
    failure = error
    process.exitCode = 1
  } finally {
    const keep = values.keep || failure !== undefined
    const facts = head && (() => {
      using db = open(database(world.spec), true)
      return readFacts(db)
    })()
    console.log(JSON.stringify({
      mode: values.all ? 'full' : 'selected',
      runtime: liveRuntime,
      model: values.model,
      from: values.from,
      until: values.until,
      selection: values.all ? 'all' : selected,
      head: facts?.head?.name,
      ...(session ? { live: liveSummary(session) } : {}),
      ...(failure ? { error: failure instanceof Error ? failure.message : JSON.stringify(failure) ?? 'unknown error' } : {}),
      ...(keep ? { world: world.root } : {}),
    }, null, 2))
    if (!keep) removeWorld(world)
  }
}

if (import.meta.main) await main()
