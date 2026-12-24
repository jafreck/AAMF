import { expect, it } from 'vitest'
import { database } from '../../../../src/run.ts'
import { readFacts } from '../../../../src/state/read-facts.ts'
import { open } from '../../../../src/state/schema.ts'
import { compiledSample } from './fixture.ts'
import { createWorld, promptJobs, readFilesAt, removeWorld, start } from './world.ts'

it('repairs an oracle-only defect at the workspace boundary', async () => {
  const world = createWorld({ workspaceRepair: true, responseCorrection: false })
  try {
    const head = await start(world, 'oracle')
    expect(head.name).toBe('oracle')
    expect(promptJobs(world)).toContain('resolver.workspace')

    using db = open(database(world.spec), true)
    const facts = readFacts(db)
    expect(facts.gates.filter(gate => gate.passed === 0).map(gate => gate.name)).toEqual(['oracle-verify'])
    expect(facts.findings).toHaveLength(1)
    expect(facts.findings[0].paths).toBe('["src/foundations/money.js"]')
    const files = await readFilesAt(world, head, ['src/foundations/money.js'])
    expect(files['src/foundations/money.js']).toBe(compiledSample()['src/foundations/money.js'])
  } finally {
    removeWorld(world)
  }
})
