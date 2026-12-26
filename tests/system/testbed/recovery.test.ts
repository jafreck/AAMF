import { expect, it } from 'vitest'
import { database } from '../../../src/run.ts'
import { readFacts } from '../../../src/state/read-model.ts'
import { open } from '../../../src/state/schema.ts'
import { compiledSample } from './fixture.ts'
import { createWorld, promptJobs, readFilesAt, removeWorld, start } from './world.ts'

it('repairs a unit after the real behavior gate rejects it', async () => {
  const world = createWorld({ responseCorrection: false, gateFailure: true })
  try {
    const head = await start(world, 'unit:foundations')
    expect(head.name).toBe('unit:foundations')
    expect(promptJobs(world)).toContain('resolver.verify')

    using db = open(database(world.spec), true)
    const facts = readFacts(db)
    expect(facts.gateRuns.some(item => !item.passed)).toBe(true)
    expect(facts.invocations.some(item => item.role === 'implementer')).toBe(true)
    expect(facts.invocations.some(item => item.role === 'resolver')).toBe(true)
    expect(facts.steps.some(item => item.outcome === 'failed')).toBe(true)
    const files = await readFilesAt(world, head, ['src/foundations/dates.js'])
    expect(files['src/foundations/dates.js']).toBe(compiledSample()['src/foundations/dates.js'])
  } finally {
    removeWorld(world)
  }
})
