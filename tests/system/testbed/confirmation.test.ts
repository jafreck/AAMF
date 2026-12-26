import { expect, it } from 'vitest'
import { database } from '../../../src/run.ts'
import { readFacts } from '../../../src/state/read-model.ts'
import { open } from '../../../src/state/schema.ts'
import { createWorld, promptJobs, removeWorld, start } from './world.ts'

it('repairs and re-audits a parity finding cleanly', async () => {
  const world = createWorld({ parityFinding: true, responseCorrection: false })
  try {
    const head = await start(world, 'verified')
    expect(head.name).toBe('verified')
    expect(promptJobs(world)).toEqual(expect.arrayContaining([
      'auditor.parity', 'resolver.parity',
    ]))

    using db = open(database(world.spec), true)
    const facts = readFacts(db)
    expect(facts.findings).toHaveLength(1)
    expect(facts.findings[0].paths).toEqual(['src/analysis/reports.js'])
    expect(facts.findings[0].status).toBe('confirmed')
  } finally {
    removeWorld(world)
  }
})
