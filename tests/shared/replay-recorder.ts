import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { buildPrompt } from '../../src/agents/prompt.ts';
import type { Spec } from '../../src/config.ts';
import type { Dispatch } from '../../src/contracts.ts';
import { language } from '../../src/languages/index.ts';

function isIgnored(rel: string, patterns: readonly string[]): boolean {
  for (const raw of patterns) {
    const clean = raw.replace(/\/+$/, '');
    if (!clean) continue;
    if (clean.startsWith('*.')) {
      if (rel.endsWith(clean.slice(1))) return true;
      continue;
    }
    if (rel === clean || rel.startsWith(`${clean}/`) || rel.includes(`/${clean}/`) || rel.endsWith(`/${clean}`)) {
      return true;
    }
  }
  return false;
}

async function snapshotTree(root: string, ignorePatterns: readonly string[]): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  async function walk(rel: string) {
    const entries = await readdir(join(root, rel), { withFileTypes: true });
    for (const entry of entries) {
      if (!rel && entry.name === '.git') continue;
      const next = rel ? posix.join(rel, entry.name) : entry.name;
      if (isIgnored(next, ignorePatterns)) continue;
      if (entry.isDirectory()) await walk(next);
      else if (entry.isFile()) files.set(next, await readFile(join(root, next)));
    }
  }
  await walk('');
  return files;
}

export function createRecordingDispatch(
  spec: Spec,
  inner: Dispatch,
  replayDir: string,
): { readonly dispatch: Dispatch; readonly recordedHashes: string[] } {
  const recordedHashes: string[] = [];
  const ignorePatterns = language(spec, spec.target.language).ignorePatterns;
  const dispatch: Dispatch = async (assignment, env, accounting) => {
    const built = buildPrompt(spec, assignment);
    const before = await snapshotTree(env.cwd, ignorePatterns);
    let capturedUsage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number } = {};
    const wrappedAccounting = {
      start: (model: string, promptHash: string) => accounting.start(model, promptHash),
      finish: (
        id: string,
        usage: Parameters<typeof accounting.finish>[1],
        error?: string,
        diagnostics?: Parameters<typeof accounting.finish>[3],
      ) => {
        if (!error) {
          capturedUsage = {
            ...(usage.input !== undefined ? { input: usage.input } : {}),
            ...(usage.output !== undefined ? { output: usage.output } : {}),
            ...(usage.cacheRead !== undefined ? { cacheRead: usage.cacheRead } : {}),
            ...(usage.cacheWrite !== undefined ? { cacheWrite: usage.cacheWrite } : {}),
            ...(usage.cost !== undefined ? { cost: usage.cost } : {}),
          };
        }
        accounting.finish(id, usage, error, diagnostics);
      },
    };
    const result = await inner(assignment, env, wrappedAccounting);
    const after = await snapshotTree(env.cwd, ignorePatterns);
    const files: Record<string, string | null> = {};
    for (const [name, content] of after) {
      const prior = before.get(name);
      if (!prior || !content.equals(prior)) {
        files[name] = content.toString('utf8');
      }
    }
    for (const name of before.keys()) {
      if (!after.has(name)) files[name] = null;
    }
    await mkdir(replayDir, { recursive: true });
    await writeFile(
      join(replayDir, `${built.promptHash}.json`),
      JSON.stringify({ result, files, usage: capturedUsage }, null, 2) + '\n',
      'utf8',
    );
    recordedHashes.push(built.promptHash);
    return result;
  };
  return { dispatch, recordedHashes };
}
