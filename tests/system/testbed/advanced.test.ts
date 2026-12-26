import { expect, it } from 'vitest'
import { database } from '../../../src/run.ts'
import { readFacts } from '../../../src/state/read-model.ts'
import { open } from '../../../src/state/schema.ts'
import { compiledSample } from './fixture.ts'
import { createWorld, promptJobs, readFilesAt, removeWorld, start } from './world.ts'

it('covers task DAG execution, justified out-of-scope spillover, and eager upstream re-verification', async () => {
  const world = createWorld({ wideDocuments: true, apiEvolution: true, responseCorrection: false })
  try {
    const head = await start(world, 'unit:analysis')
    expect(head.name).toBe('unit:analysis')
    expect(promptJobs(world)).toEqual(expect.arrayContaining([
      'implementer.task', 'auditor.task', 'auditor.parity',
    ]))
    using db = open(database(world.spec), true)
    const facts = readFacts(db)
    expect(facts.activePlan?.plan.units.map(unit => unit.id)).toEqual([
      'foundations', 'documents', 'analysis',
    ])
    expect(facts.outOfScopeEdits).toEqual([
      expect.objectContaining({
        unitId: 'analysis',
        path: 'src/documents/accounts.js',
        auditStatus: 'confirmed',
      }),
    ])
    expect(facts.steps.some(step => step.name.startsWith('reverify:documents') && step.unitId === 'documents' && step.outcome === 'completed'))
      .toBe(true)
    const files = await readFilesAt(world, head, [
      'src/documents/index.js', 'src/documents/accounts.js', 'src/foundations/money.js',
    ])
    expect(files['src/documents/index.js']).toContain("export * from './csv.js'")
    expect(files['src/documents/accounts.js']).toContain('export function accountByName(')
    expect(files['src/foundations/money.js']).toBe(compiledSample()['src/foundations/money.js'])
  } finally {
    removeWorld(world)
  }
})
