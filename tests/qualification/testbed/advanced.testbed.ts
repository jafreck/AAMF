import { expect, it } from 'vitest'
import { z } from 'zod'
import { database } from '../../../src/run.ts'
import { readFacts } from '../../../src/state/read-facts.ts'
import { open } from '../../../src/state/schema.ts'
import { compiledSample } from './fixture.ts'
import { createWorld, promptJobs, readFilesAt, removeWorld, start } from './world.ts'

it('covers leaf work, wide integration, and API evolution', async () => {
  const world = createWorld({ wideDocuments: true, apiEvolution: true, responseCorrection: false })
  try {
    const head = await start(world, 'unit:analysis')
    expect(head.name).toBe('publish:analysis')
    expect(promptJobs(world)).toEqual(expect.arrayContaining([
      'implementer.leaf', 'implementer.serial', 'integrator.spine', 'integrator.integration',
      'integrator.api', 'integrator.publish',
    ]))
    using db = open(database(world.spec), true)
    const plan = z.object({
      units: z.array(z.object({ id: z.string(), mode: z.string(), spine: z.array(z.string()) })),
    }).parse(JSON.parse(readFacts(db).plan!.definition))
    expect(plan.units.map(unit => [unit.id, unit.mode])).toEqual([
      ['foundations', 'wide'], ['documents', 'wide'], ['analysis', 'serial'],
    ])
    expect(plan.units.find(unit => unit.id === 'documents')?.spine).toEqual(['src/documents/api.js'])
    const requests = db.prepare('SELECT value FROM unit_state, json_each(api_requests_json)').all()
      .map(r => JSON.parse(String(r.value)) as { reservation?: unknown });
    expect({ requests: requests.length, reservations: requests.filter(r => r.reservation).length }).toEqual({ requests: 1, reservations: 1 })
    const files = await readFilesAt(world, head, [
      'src/documents/api.js', 'src/documents/accounts.js', 'src/foundations/money.js',
    ])
    expect(files['src/documents/api.js']).toContain("export * from './csv.js'")
    expect(files['src/documents/accounts.js']).toContain('export function accountByName(')
    expect(files['src/foundations/money.js']).toBe(compiledSample()['src/foundations/money.js'])
  } finally {
    removeWorld(world)
  }
})
