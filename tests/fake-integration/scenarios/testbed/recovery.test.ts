import { expect, it } from 'vitest'
import { database } from '../../../../src/run.ts'
import { readFacts } from '../../../../src/state/read-facts.ts'
import { open } from '../../../../src/state/schema.ts'
import { compiledSample } from './fixture.ts'
import { createWorld, promptJobs, readFilesAt, removeWorld, start } from './world.ts'

it('repairs a task after the real behavior gate rejects it', async () => {
  const world = createWorld({ responseCorrection: false, gateFailure: true })
  try {
    const head = await start(world, 'unit:foundations')
    expect(head.name).toBe('publish:foundations')
    expect(promptJobs(world)).toContain('auditor.confirmation')

    using db = open(database(world.spec), true)
    const facts = readFacts(db)
    expect(facts.gates.some(item => item.passed === 0)).toBe(true)
    expect(facts.assignments.some(item => item.role === 'implementer')).toBe(true)
    expect(facts.assignments.some(item => item.role === 'resolver')).toBe(true)
    expect(facts.attempts.some(item => item.outcome === 'failed')).toBe(true)
    const files = await readFilesAt(world, head, ['src/foundations/dates.js'])
    expect(files['src/foundations/dates.js']).toBe(compiledSample()['src/foundations/dates.js'])
  } finally {
    removeWorld(world)
  }
})
