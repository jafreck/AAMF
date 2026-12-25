import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { registeredJob } from '../../../src/agents/role-context.ts';
import { validateJobDispatch } from '../../../src/policy/agent-jobs.ts';
import { assertExportRevision, exportPageBytes, exportPageRecords, exportPages, sessionLiveness } from '../../../src/policy/observations.ts';

it('binds jobs to roles, stages and effective capabilities', () => {
  expect(registeredJob('confirmation').role).toBe('auditor');
  expect(registeredJob('discovery').stages).toEqual([5]);
  expect(registeredJob('task').tools).toBe('edit');
  expect(registeredJob('integrate').tools).toBe('edit');
  expect(() => validateJobDispatch('integrate', 'auditor', 3, ['lib'], ['lib'], ['read']))
    .toThrow(/implementer/);
  expect(() => validateJobDispatch('task', 'implementer', 3, ['lib'], ['lib'], ['shell']))
    .toThrow(/Unauthorized/);
  expect(() => validateJobDispatch('integrate', 'implementer', 3, ['lib'], ['lib'], ['shell']))
    .toThrow(/Unauthorized/);
  expect(() => validateJobDispatch('task', 'implementer', 4, ['lib'], ['lib'], ['write'])).toThrow(/stage 4/);
  expect(() => validateJobDispatch('docs', 'finalizer', 5, ['README.md'], ['README.md'], ['shell']))
    .toThrow(/Unauthorized/);
});

it('rejects paths outside the declared grant without rejecting contained paths', () => {
  expect(() => validateJobDispatch('task', 'implementer', 3, ['lib/a.ts', 'lib/nested/b.ts'], ['lib'], ['read', 'write']))
    .not.toThrow();
  expect(() => validateJobDispatch('task', 'implementer', 3, ['library/a.ts'], ['lib'], ['write'])).toThrow(/ownership/);
  expect(() => validateJobDispatch('task', 'implementer', 3, ['lib/../private.ts'], ['lib'], ['write'])).toThrow(/noncanonical/);
  expect(() => validateJobDispatch('task', 'implementer', 3, ['lib'], ['.'], ['write'])).toThrow(/scoped ownership/);
  expect(() => validateJobDispatch('workspace', 'resolver', 4, ['any/path'], ['.'], ['shell'])).not.toThrow();
});

it('does not infer process liveness from a started session', () => {
  expect(sessionLiveness(undefined)).toBeUndefined();
  expect(sessionLiveness({ outcome: null })).toBe('unknown');
  expect(sessionLiveness({ outcome: 'interrupted' })).toBe('stopped');
  expect(sessionLiveness({ outcome: 'completed' })).toBe('stopped');
});

it('bounds offline export pages and rejects mixed revisions', () => {
  expect(exportPageRecords).toBe(25);
  expect(exportPageBytes).toBe(50 * 1024 * 1024);
  expect(exportPages(Array.from({ length: 26 }, (_, index) => index)).map(page => page.length)).toEqual([25, 1]);
  expect(exportPages(['é', 'a'], 2, 8)).toEqual([['é'], ['a']]);
  expect(() => exportPages(['é'], 2, 4)).toThrow(/byte limit/);
  expect(() => assertExportRevision({ runId: 'run', revision: 2 }, { runId: 'run', revision: 3 })).toThrow(/Mixed export revisions/);
  expect(() => assertExportRevision({ runId: 'run', revision: 2 }, { runId: 'other', revision: 2 })).toThrow(/Mixed export revisions/);
});

it('keeps the backend and neutral reporting separate from CLI and presentation wiring', () => {
  const source = (path: string) => readFileSync(new URL(`../../../src/${path}`, import.meta.url), 'utf8');
  const backend = source('backend.ts');
  expect(backend).not.toMatch(/(?:from\s+|import\s*\()['"](?:commander|chalk|node:process|\.\/index\.ts)/);
  expect(backend).not.toMatch(/\b(?:console|process)\.(?:log|error|exit|on|off)\b/);
  expect(source('reporting/index.ts')).not.toMatch(/(?:from\s+|import\s*\()['"]\.\.\/(?:observability|migration)\//);
});

it('names the registry, prompt compiler and context service without a second registry', () => {
  const source = (path: string) => readFileSync(new URL(`../../../src/${path}`, import.meta.url), 'utf8');
  expect(source('agents/roles.ts')).toMatch(/export\s+(?:(?:const|class)\s+ROLE_REGISTRY\b|\{[^}]*\bROLE_REGISTRY\b)/);
  expect(source('agents/roles.ts')).not.toMatch(/export\s+(?:const|class)\s+JOB_REGISTRY\b/);
  expect(source('agents/prompt-assembler.ts')).toMatch(/export\s+(?:const|class|function|interface)\s+PromptAssembler\b/);
  expect(source('agents/context.ts')).toMatch(/export\s+(?:const|class|function|interface)\s+AgentContextService\b/);
});
