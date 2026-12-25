import { expect, it } from 'vitest'
import { deliver, database } from '../../../../src/run.ts'
import { readFacts } from '../../../../src/state/read-facts.ts'
import { open } from '../../../../src/state/schema.ts'
import {
  createWorld, currentHead, observedRef, removeWorld, restoreCheckpoint, resume, retry, rewind,
  saveCheckpoint, start, type World,
} from './world.ts'

function generation(world: World): number {
  using db = open(database(world.spec), true)
  return readFacts(db).generation
}

it('restores, resumes, rewinds and retries from constructed checkpoints', async () => {
  const world = createWorld({ responseCorrection: false })
  try {
    expect((await start(world, 'init')).name).toBe('init')
    await saveCheckpoint(world, 'init')
    expect((await resume(world, 'plan')).name).toBe('plan')
    await saveCheckpoint(world, 'plan')

    await restoreCheckpoint(world, 'init')
    expect(currentHead(world).name).toBe('init')
    expect((await resume(world, 'plan')).name).toBe('plan')
    await expect(resume(world, 'init')).rejects.toThrow(/behind the current head/)

    const beforeRewind = generation(world)
    const planBeforeRewind = currentHead(world)
    const rewound = await rewind(world, 'init', 'plan')
    expect(rewound.name).toBe('plan')
    {
      using db = open(database(world.spec), true)
      const afterRewind = readFacts(db)
      expect(afterRewind.generation).toBe(beforeRewind + 1)
      expect(afterRewind.invalidations.map(item => item.kind)).toContain('rewind')
      expect(afterRewind.decisions.some(item => item.id === planBeforeRewind.id && item.applicable === 0)).toBe(true)
      expect(afterRewind.decisions.some(item => item.id === planBeforeRewind.id)).toBe(true)
    }
    expect((await resume(world, 'skeleton')).name).toBe('skeleton')

    await restoreCheckpoint(world, 'plan')
    expect(currentHead(world).name).toBe('plan')
    expect((await resume(world, 'unit:foundations')).name).toBe('publish:foundations')

    const beforeRetry = generation(world)
    const retried = await retry(world, 'task:dates', 'unit:foundations')
    expect(retried.name).toBe('publish:foundations')
    {
      using db = open(database(world.spec), true)
      expect(readFacts(db).generation).toBeGreaterThan(beforeRetry)
    }

    const ref = 'refs/heads/testbed-head'
    const delivered = await deliver(world.spec, 'head', ref)
    expect(await observedRef(world, ref)).toBe(delivered.commit)
  } finally {
    removeWorld(world)
  }
})
