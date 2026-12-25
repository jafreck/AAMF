import { z } from 'zod'
import { expect, it } from 'vitest'
import { database } from '../../../../src/run.ts'
import { readAttemptDetails, readFacts } from '../../../../src/state/read-facts.ts'
import { open } from '../../../../src/state/schema.ts'
import { acceptanceTest, compiledSample } from './fixture.ts'
import { createWorld, readFilesAt, removeWorld, start } from './world.ts'

const invocation = z.looseObject({ retry: z.string(), jobId: z.string().optional() })

function invocationMetadata(metadata: string | null): z.infer<typeof invocation> | undefined {
  if (metadata === null) return undefined
  const parsed: unknown = JSON.parse(metadata)
  const shape = invocation.safeParse(parsed)
  return shape.success ? shape.data : undefined
}

it('migrates the ledger sample through every stage with real checks', async () => {
  const world = createWorld()
  try {
    const final = await start(world, 'final')
    expect(final.name).toBe('final')

    using db = open(database(world.spec), true)
    const facts = readFacts(db)
    const names = facts.decisions.filter(item => item.applicable === 1).map(item => item.name).sort()
    expect(names).toEqual([
      'final', 'final:doc-writer', 'final:e2e-tester', 'init',
      'inputs:imports:8', 'inputs:index:14', 'inputs:money:3', 'inputs:reports:14',
      'integrate:analysis', 'integrate:documents', 'integrate:foundations',
      'oracle', 'plan', 'publish:analysis', 'publish:documents', 'publish:foundations',
      'skeleton', 'task:accounts', 'task:csv', 'task:errors', 'task:imports',
      'task:index', 'task:money', 'task:reports', 'task:rules',
      'verified',
    ].sort())

    const obligations = facts.obligations.map(item => item.name)
    expect(obligations.length).toBeGreaterThan(0)
    for (const obligation of obligations) {
      expect(facts.witnesses.some(item => item.applicable === 1 && item.obligation === obligation)).toBe(true)
    }
    expect(facts.gates.every(item => item.passed === 1)).toBe(true)
    expect(facts.sessions.map(item => item.outcome)).toEqual(['completed'])

    const ports = compiledSample()
    const files = await readFilesAt(world, final, [...Object.keys(ports), 'tests/acceptance.test.js', 'README.md'])
    for (const [path, contents] of Object.entries(ports)) expect(files[path]).toBe(contents)
    expect(files['tests/acceptance.test.js']).toBe(acceptanceTest())
    expect(files['README.md']).toContain('Migrated ledger library')

    const details = readAttemptDetails(db, facts.attempts.map(item => item.id))
    const prompts = new Set(details.invocations.flatMap(item => {
      const jobId = invocationMetadata(item.metadata)?.jobId
      return jobId === undefined ? [] : [jobId]
    }))
    expect([...prompts].sort()).toEqual([
      'auditor.audit', 'auditor.discovery', 'auditor.verdict',
      'finalizer.docs', 'finalizer.test', 'implementer.scaffold', 'implementer.task', 'planner.proposal',
    ])
    const schemaRetries = details.invocations.filter(item => invocationMetadata(item.metadata)?.retry === 'schema')
    expect(schemaRetries).toHaveLength(0)
  } finally {
    removeWorld(world)
  }
})
