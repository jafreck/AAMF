import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import type { Stop } from '../../../../src/migration/stages.ts'
import type { CheckedDispatch, Revision } from '../../../../src/contracts.ts'
import { createDispatch } from '../../../../src/agents/index.ts'
import { simulated } from '../../../../src/agents/usage.ts'
import { backup, restore } from '../../../../src/backup.ts'
import { database, migrate } from '../../../../src/run.ts'
import { schema, type Spec } from '../../../../src/spec.ts'
import { open } from '../../../../src/state/schema.ts'
import { readAttemptDetails, readFacts } from '../../../../src/state/read-facts.ts'
import { accepted, required } from '../../../../src/state/identity.ts'
import { openGit } from '../../../../src/workspace/index.ts'
import { plan } from './fixture.ts'
import { installScriptedAgent, type ScriptedFailures } from './scripted.ts'

const build = 'find src -name "*.js" -type f -exec node --check {} \\;'
const unitBoundaryCheck = 'find "$AAMF_UNIT_PATH" -name "*.js" -type f -exec node --check {} \\;'
const captureAllocation = 'printf "0.03,0.02\\n" > "$AAMF_ORACLE_DIR/allocation.txt"'
const verifyAllocation = 'node --input-type=module -e "import { allocateMoney, money, formatMoney } from \'./src/analysis/index.js\'; import { readFileSync } from \'node:fs\'; const got=allocateMoney(money(\'0.05\',\'USD\'),[1,1]).parts.map(formatMoney).join(\',\'); const want=readFileSync(process.env.AAMF_ORACLE_DIR+\'/allocation.txt\',\'utf8\').trim(); if (got===want) process.exit(0); console.log(\'AAMF_ORACLE_FINDINGS_V1 \'+JSON.stringify({findings:[{id:\'two-way-allocation\',severity:\'major\',category:\'behavior\',message:\'Two-way allocation loses a cent\',repairPaths:[\'src/foundations/money.js\']}]})); process.exit(1)"'

export interface WorldOptions {
  readonly responseCorrection?: boolean
  readonly gateFailure?: boolean
  readonly wideDocuments?: boolean
  readonly apiEvolution?: boolean
  readonly workspaceRepair?: boolean
  readonly parityFinding?: boolean
  readonly maxConvergenceRounds?: number
}

export interface World {
  readonly root: string
  readonly source: string
  readonly target: string
  readonly state: string
  readonly config: string
  readonly agent: string
  readonly checkpoints: string
  readonly spec: Spec
  readonly failures: ScriptedFailures
}

export function createWorld(options: WorldOptions = {}): World {
  const root = mkdtempSync(join(resolve('.cache'), 'testbed-'))
  const source = join(root, 'source')
  const target = join(root, 'target')
  const state = join(root, 'state')
  const config = join(root, 'migration.config.json')
  const agent = join(root, 'scripted-agent.mjs')
  const checkpoints = join(root, 'checkpoints')
  mkdirSync(join(source, 'src'), { recursive: true })
  cpSync(join(import.meta.dirname, 'sample/src'), join(source, 'src'), { recursive: true })
  cpSync(join(import.meta.dirname, 'sample/tsconfig.json'), join(source, 'tsconfig.json'))
  writeFileSync(join(source, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  mkdirSync(target, { recursive: true })
  mkdirSync(state, { recursive: true })
  mkdirSync(checkpoints, { recursive: true })
  const failures = {
    responseCorrection: options.responseCorrection ?? true,
    gateFailure: options.gateFailure ?? false,
    apiEvolution: options.apiEvolution ?? false,
    workspaceRepair: options.workspaceRepair ?? false,
    parityFinding: options.parityFinding ?? false,
  }
  installScriptedAgent(agent, plan(), failures, Boolean(options.wideDocuments))
  const settings = {
    version: 2,
    projectName: 'ledger-testbed',
    source: { path: source, language: 'typescript', include: ['src/**/*.ts'] },
    target: {
      outputPath: target, language: 'javascript',
      commands: { build, unitBoundaryCheck, test: 'node --test', testRunner: 'node' },
    },
    verification: {
      offlineVerify: true,
      maxTaskRetries: 1,
      maxUnitRetries: 1,
      maxAuditRounds: 1,
      maxConvergenceRounds: options.maxConvergenceRounds ?? 3,
    },
    pipeline: {
      stateDir: state,
      maxLinesPerTask: 500,
      confinement: { enabled: false },
      ...(options.wideDocuments ? { coalesceSmallTasks: false } : {}),
    },
    agents: {
      runtime: 'claude-code',
      cliCommand: agent,
      concurrency: 1,
      schemaRetries: 2,
      transportRetries: 0,
    },
    ...(options.workspaceRepair ? { oracle: { captureCommand: captureAllocation, verifyCommand: verifyAllocation } } : {}),
  }
  writeFileSync(config, JSON.stringify(settings, null, 2))
  return { root, source, target, state, config, agent, checkpoints, spec: schema.parse(settings), failures }
}

export function scriptedDispatch(world: World): CheckedDispatch {
  const dispatch = createDispatch(world.spec)
  return (work, env, accounting) => dispatch(work, env, {
    start: (prefix, model, prompt, metadata) => accounting.start(prefix, model, prompt, metadata),
    finish: (id, usage, error) => accounting.finish(id, simulated(usage), error),
  })
}

export async function start(world: World, until: Stop) {
  return migrate(world.spec, 'run', until, new AbortController().signal, { checkedDispatch: scriptedDispatch(world) })
}

export async function resume(world: World, until: Stop) {
  return migrate(world.spec, 'resume', until, new AbortController().signal, { checkedDispatch: scriptedDispatch(world) })
}

export async function rewind(world: World, to: Stop, until: Stop = to) {
  return migrate(world.spec, { rewind: to }, until, new AbortController().signal, { checkedDispatch: scriptedDispatch(world) })
}

export async function retry(world: World, target: string, until: Stop) {
  return migrate(world.spec, { retry: target }, until, new AbortController().signal,
    { checkedDispatch: scriptedDispatch(world) })
}

export async function saveCheckpoint(world: World, name: string): Promise<string> {
  const destination = join(world.checkpoints, name)
  await backup(world.spec, destination)
  return destination
}

export async function restoreCheckpoint(world: World, name: string): Promise<void> {
  for (const directory of [world.state, world.target]) {
    rmSync(directory, { recursive: true, force: true })
    mkdirSync(directory, { recursive: true })
  }
  await restore(world.spec, join(world.checkpoints, name))
}

export function removeWorld(world: World): void {
  if (existsSync(world.root)) rmSync(world.root, { recursive: true, force: true })
}

function runId(world: World): string {
  using db = open(database(world.spec), true)
  return readFacts(db).id
}

export async function readFilesAt(world: World, revision: Revision, paths: readonly string[]): Promise<Readonly<Record<string, string>>> {
  await using git = await openGit(world.spec, runId(world))
  const entries = await git.entries(revision)
  return Object.fromEntries(await Promise.all(paths.map(async path => {
    const entry = entries.get(path)
    if (!entry) throw new Error(`Missing accepted file: ${path}`)
    return [path, (await git.readBlob(entry.blob)).toString('utf8')] as const
  })))
}

export async function observedRef(world: World, ref: string): Promise<string> {
  await using git = await openGit(world.spec, runId(world))
  return git.observeRef(ref)
}

export function storedHead(world: World, name: string) {
  using db = open(database(world.spec), true)
  return accepted(db, name)
}

export function currentHead(world: World) {
  using db = open(database(world.spec), true)
  return required(db)
}

export function stateEntries(world: World): readonly string[] {
  return readdirSync(world.state)
}

export function promptJobs(world: World): readonly string[] {
  using db = open(database(world.spec), true)
  const facts = readFacts(db)
  const details = readAttemptDetails(db, facts.attempts.map(item => item.id))
  const jobs = new Set<string>()
  for (const call of details.invocations) {
    if (!call.metadata) continue
    const parsed = z.looseObject({ jobId: z.string().optional() }).safeParse(JSON.parse(call.metadata))
    if (parsed.success && parsed.data.jobId) jobs.add(parsed.data.jobId)
  }
  return [...jobs].sort()
}
