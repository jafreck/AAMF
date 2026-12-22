import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { liveModeBlocked } from './live.ts'

it('does not schedule live agent calls in CI', () => {
  expect(liveModeBlocked({ CI: 'true' })).toBe(true)
  const workflows = join(import.meta.dirname, '../../../.github/workflows')
  for (const file of readdirSync(workflows)) {
    const contents = readFileSync(join(workflows, file), 'utf8')
    expect(contents).not.toContain('test:testbed:live')
    expect(contents).not.toContain('testbed/live.ts')
  }
})
