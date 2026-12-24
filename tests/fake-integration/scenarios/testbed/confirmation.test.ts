import { expect, it } from 'vitest'
import { database } from '../../../../src/run.ts'
import { readFacts } from '../../../../src/state/read-facts.ts'
import { open } from '../../../../src/state/schema.ts'
import { createWorld, promptJobs, removeWorld, start } from './world.ts'

it('confirms a repaired parity finding independently', async () => {
  const world = createWorld({ parityFinding: true, responseCorrection: false })
  try {
    const head = await start(world, 'verified')
    expect(head.name).toBe('verified')
    expect(promptJobs(world)).toEqual(expect.arrayContaining([
      'auditor.discovery', 'resolver.repair', 'auditor.confirmation', 'auditor.verdict',
    ]))

    using db = open(database(world.spec), true)
    const facts = readFacts(db)
    expect(facts.findings).toHaveLength(1)
    expect(facts.findings[0].paths).toBe('["src/analysis/reports.js"]')
    expect(facts.confirmations).toHaveLength(1)
  } finally {
    removeWorld(world)
  }
})
