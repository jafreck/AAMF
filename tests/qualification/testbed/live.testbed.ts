import { expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { database } from '../../../src/run.ts'
import { open } from '../../../src/state/schema.ts'
import {
  createLiveSession, liveModeBlocked, liveSummary, migrateWithLive,
} from './live.ts'
import { createWorld, promptJobs, removeWorld, start } from './world.ts'

it('routes one selected invocation through the guarded live dispatcher', async () => {
  const world = createWorld({ responseCorrection: false })
  try {
    await start(world, 'skeleton')
    const session = createLiveSession(world, {
      runtime: 'claude-code',
      model: 'test-model',
      cliCommand: world.agent,
      maxCalls: 1,
      selector: { role: 'implementer', job: 'serial', scope: 'src/foundations/dates.js' },
    })
    const head = await migrateWithLive(world, 'resume', 'unit:foundations', session)
    expect(head.name).toBe('publish:foundations')
    expect(session.stats.routed).toBe(1)
    expect(session.stats.attempts).toBe(1)
    expect(session.guard.count()).toBe(1)
    expect(liveSummary(session)).toMatchObject({
      assignments: 1, attempts: 1, physicalCalls: 1, input: 100, output: 50,
    })
    expect(promptJobs(world)).toContain('implementer.serial')
    using db = open(database(world.spec), true)
    const usages = z.object({ usage: z.string() }).array().parse(
      db.prepare('SELECT usage FROM invocations').all(),
    ).map(row => z.looseObject({ simulated: z.boolean().optional() }).parse(JSON.parse(row.usage)))
    expect(usages.filter(usage => !usage.simulated)).toHaveLength(1)
  } finally {
    removeWorld(world)
  }
})

it('refuses to launch an invocation beyond the live call budget', async () => {
  const world = createWorld({ responseCorrection: false })
  try {
    await start(world, 'init')
    const session = createLiveSession(world, {
      runtime: 'claude-code',
      model: 'test-model',
      cliCommand: world.agent,
      maxCalls: 1,
    })
    await expect(migrateWithLive(world, 'resume', 'unit:foundations', session)).rejects.toThrow(/Agent provider failed/)
    expect(session.guard.count()).toBe(1)
    expect(session.stats.routed).toBe(2)
    expect(session.stats.attempts).toBe(2)
  } finally {
    removeWorld(world)
  }
})

it('keeps live calls out of CI', () => {
  expect(liveModeBlocked({ CI: 'true' })).toBe(true)
  expect(liveModeBlocked({})).toBe(false)
  const workflows = join(import.meta.dirname, '../../../.github/workflows')
  for (const file of readdirSync(workflows)) {
    const contents = readFileSync(join(workflows, file), 'utf8')
    expect(contents).not.toContain('test:testbed:live')
    expect(contents).not.toContain('testbed/live.ts')
  }
})
