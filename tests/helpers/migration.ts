import './memory-workspace-fs.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import * as tools from '../../src/languages/toolchain.ts';
import type { Spec } from '../../src/spec.ts';
import * as schema from '../../src/state/schema.ts';
import * as workspace from '../../src/workspace/index.ts';
import { createKeyedFakeWorkspace } from './fake-git-workspace.ts';

const repositories = new Map<string, ReturnType<typeof createKeyedFakeWorkspace>>();
const ledgers = new Map<string, ReturnType<typeof schema.open>>();

export function repository(spec: Spec) {
  const key = spec.target.outputPath;
  if (!repositories.has(key)) repositories.set(key, createKeyedFakeWorkspace(spec));
  return repositories.get(key)!;
}

beforeEach(() => {
  vi.spyOn(tools, 'toolchain').mockReturnValue({
    capture: undefined, verification: { executables: {}, modules: [] },
  });
  vi.spyOn(workspace, 'openGit').mockImplementation(async spec => repository(spec).git);
  vi.spyOn(workspace, 'lock').mockImplementation(async () => async () => {});
  const open = schema.open;
  vi.spyOn(schema, 'open').mockImplementation((file, readOnly) => {
    if (file === ':memory:') return open(file);
    const existing = ledgers.get(file);
    if (existing) return existing;
    if (readOnly) throw new Error(`No run at ${file}`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
    const db = open(':memory:');
    // migrate and the inspection helpers borrow this connection across resumes.
    db[Symbol.dispose] = () => {};
    ledgers.set(file, db);
    return db;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  repositories.clear();
  for (const db of ledgers.values()) db.close();
  ledgers.clear();
});
