import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AuditorOutput } from '../../src/agents/role-schemas.js';

export function extractSourceParityAssignments(prompt: string) {
  const section = prompt.split('### Assigned Obligation Records\n\n')[1]?.split(/\n###? /)[0];
  return [...(section?.matchAll(/^-\s+`(stage4-parity:[^`]+)` \(stage4-source-parity,[^\n]+\): ([^\n]+)\n([\s\S]*?)(?=^- `|(?![\s\S]))/gm) ?? [])]
    .map(([, id, path, context]) => ({
      id: id!, path: path!,
      sourceRef: context?.match(/Mapped upstream references: ([^,\n]+)/)?.[1]
        ?? context?.match(/^`(contract:[^`]+)`:/m)?.[1],
      patchPaths: [...(context?.matchAll(/Patch artifact: `([^`]+)`/g) ?? [])].map((match) => match[1]!),
    }));
}

export async function makeSourceParityFixtureAudit(
  prompt: string,
  readableRoots?: readonly string[],
  explain: (path: string, patches: readonly string[]) => string =
    () => 'The repaired fixture implements the mapped result for the changed branch.',
): Promise<AuditorOutput | undefined> {
  const assignments = extractSourceParityAssignments(prompt);
  if (assignments.length === 0) return;
  const verdicts = await Promise.all(assignments.map(async ({ id, path, sourceRef, patchPaths }) => {
    if (!sourceRef || patchPaths.length === 0 || !patchPaths.every((patch) => readableRoots?.includes(dirname(patch)))) {
      throw new Error(`Missing scoped source or readable patch artifacts for ${id}`);
    }
    const patches = await Promise.all(patchPaths.map((patch) => readFile(patch, 'utf8')));
    if (!patches[0]?.startsWith(`diff --git a/${path} b/${path}\n`)) {
      throw new Error(`Stage 4 patch does not describe the assigned path ${path}`);
    }
    return {
      findingId: id, status: 'confirmed-fixed' as const,
      evidence: `Target: \`${path}\`\nSource: \`${sourceRef}\`\nParity: ${explain(path, patches)}`,
    };
  }));
  return {
    status: 'completed', summary: 'Stage 4 fixture changes retain parity', outputFiles: [], findings: [],
    coverage: { checkedFiles: assignments.map(({ path }) => path), checkedSymbols: [] }, verdicts,
  };
}
