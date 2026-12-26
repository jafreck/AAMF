import { expect, it } from 'vitest'
import { database } from '../../../src/run.ts'
import { readFacts } from '../../../src/state/read-model.ts'
import { open } from '../../../src/state/schema.ts'
import { acceptanceTest, compiledSample } from './fixture.ts'
import { createWorld, readFilesAt, removeWorld, start } from './world.ts'

it('migrates the ledger sample through every stage with real checks', async () => {
  const world = createWorld()
  try {
    const final = await start(world, 'final')
    expect(final.name).toBe('final')

    using db = open(database(world.spec), true)
    const facts = readFacts(db)
    const names = facts.checkpoints.map(item => item.name).sort()
    expect(names).toEqual([
      'final', 'init', 'oracle', 'plan', 'skeleton',
      'unit:analysis', 'unit:documents', 'unit:foundations', 'verified',
    ])

    expect(facts.gateRuns.every(item => item.passed)).toBe(true)
    expect(facts.sessions.map(item => item.outcome)).toEqual(['completed'])
    expect(facts.unitStates.every(item => item.phase === 'done')).toBe(true)

    const ports = compiledSample()
    const files = await readFilesAt(world, final, [...Object.keys(ports), 'tests/acceptance.test.js', 'README.md'])
    for (const [path, contents] of Object.entries(ports)) expect(files[path]).toBe(contents)
    expect(files['tests/acceptance.test.js']).toBe(acceptanceTest())
    expect(files['README.md'].length).toBeGreaterThan(0)

    const prompts = new Set(facts.invocations.flatMap(item => {
      const jobId = item.metadata?.jobId
      return jobId === undefined ? [] : [jobId]
    }))
    expect([...prompts].sort()).toEqual([
      'auditor.parity', 'auditor.task',
      'finalizer.docs', 'finalizer.test', 'implementer.scaffold', 'implementer.task', 'planner.proposal',
    ])
    const schemaRetries = facts.invocations.filter(item => item.metadata?.retry === 'schema')
    expect(schemaRetries).toHaveLength(0)
  } finally {
    removeWorld(world)
  }
})
