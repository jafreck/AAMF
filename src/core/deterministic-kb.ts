/**
 * @module core/deterministic-kb
 *
 * Generates structured Markdown knowledge-base documents directly from
 * `dependency-summary.json` (derived from the Lore symbol graph) at zero
 * LLM token cost.
 */

import { join } from 'node:path';
import type { CondensedModule, DependencySummary } from './task-projector.js';
import { normalizeSourcePath } from './task-projector.js';
import { atomicWrite, ensureDir } from '../util/fs.js';

export interface DeterministicKbOptions {
  sourceRoot?: string;
}

function sanitizeModuleFilename(moduleId: string): string {
  const cleaned = moduleId
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+/, '_');
  return cleaned.length > 0 ? cleaned : '_module';
}

function displayFile(file: string, sourceRoot?: string): string {
  if (!sourceRoot) return file;
  return normalizeSourcePath(file, sourceRoot) || file;
}

function buildReverseDependentsMap(modules: readonly CondensedModule[]): Map<string, string[]> {
  const dependents = new Map<string, string[]>();
  for (const mod of modules) {
    dependents.set(mod.id, []);
  }
  for (const mod of modules) {
    for (const dep of mod.dependsOn ?? []) {
      const list = dependents.get(dep) ?? [];
      if (!list.includes(mod.id)) list.push(mod.id);
      dependents.set(dep, list);
    }
  }
  for (const list of dependents.values()) {
    list.sort((a, b) => a.localeCompare(b));
  }
  return dependents;
}

function renderModuleMarkdown(
  mod: CondensedModule,
  dependents: readonly string[],
  componentIndex: number | undefined,
  sccPeers: readonly string[],
  summary: DependencySummary,
  sourceRoot?: string,
): string {
  const lines: string[] = [
    `# Module: ${mod.id}`,
    '',
    '## Overview',
    '',
    `- **Files:** ${mod.files.length}`,
    `- **Lines:** ${mod.lines}`,
    `- **Symbols:** ${mod.symbolCount}`,
    ...(componentIndex !== undefined ? [`- **Connected Component:** cc-${componentIndex}`] : []),
    ...(sccPeers.length > 0 ? [`- **Cyclic Group (SCC):** ${sccPeers.map(p => `\`${p}\``).join(', ')}`] : []),
    '',
    '## Files',
    '',
    '| File | Lines | Symbols |',
    '|------|------:|--------:|',
  ];

  const sortedFiles = [...mod.files].sort((a, b) => a.localeCompare(b));
  for (const file of sortedFiles) {
    const rel = displayFile(file, sourceRoot);
    const metrics = summary.fileMetrics?.[file] ?? summary.fileMetrics?.[rel];
    lines.push(`| \`${rel}\` | ${metrics?.lines ?? '—'} | ${metrics?.symbolCount ?? '—'} |`);
  }
  lines.push('');

  if (mod.symbols && mod.symbols.length > 0) {
    lines.push('## Key Symbols', '');
    for (const sym of mod.symbols.slice(0, 30)) {
      lines.push(`- \`${sym}\``);
    }
    if (mod.symbols.length > 30) {
      lines.push(`- *(+${mod.symbols.length - 30} more — query \`aamf-kb\` Lore tools for full symbol list)*`);
    }
    lines.push('');
  }

  lines.push('## Dependencies', '');
  const deps = [...(mod.dependsOn ?? [])].sort((a, b) => a.localeCompare(b));
  lines.push(`- **Imports / Depends On:** ${deps.length > 0 ? deps.map(d => `[\`${d}\`](./${sanitizeModuleFilename(d)}.md)`).join(', ') : 'none'}`);
  lines.push(`- **Depended On By:** ${dependents.length > 0 ? dependents.map(d => `[\`${d}\`](./${sanitizeModuleFilename(d)}.md)`).join(', ') : 'none'}`);
  lines.push('');

  lines.push(
    '## Migration Notes',
    '',
    sccPeers.length > 0
      ? `This module participates in a cyclic dependency group (${sccPeers.join(', ')}); migrate or stub shared interfaces together.`
      : 'Use `aamf-kb` (`lore_lookup`, `lore_graph`, `lore_snippet`) for exact symbol definitions and call edges when migrating.',
    '',
  );

  return lines.join('\n');
}

/**
 * Deterministically generate `knowledge-base/modules/<moduleId>.md` files
 * directly from `dependency-summary.json` with zero LLM invocations.
 */
export async function generateDeterministicModuleDocs(
  summary: DependencySummary,
  knowledgeBaseDir: string,
  options: Pick<DeterministicKbOptions, 'sourceRoot'> = {},
): Promise<string[]> {
  const modulesDir = join(knowledgeBaseDir, 'modules');
  await ensureDir(modulesDir);

  const modules = summary.modules ?? [];
  const dependentsMap = buildReverseDependentsMap(modules);

  const componentByModule = new Map<string, number>();
  (summary.connectedComponents ?? []).forEach((cc, idx) => {
    for (const modId of cc.moduleIds) {
      componentByModule.set(modId, idx);
    }
  });

  const sccPeersByModule = new Map<string, string[]>();
  for (const scc of summary.sccs ?? []) {
    if (scc.length <= 1) continue;
    for (const modId of scc) {
      sccPeersByModule.set(modId, scc.filter(id => id !== modId));
    }
  }

  const writtenPaths: string[] = [];
  for (const mod of modules) {
    const fileName = `${sanitizeModuleFilename(mod.id)}.md`;
    const filePath = join(modulesDir, fileName);
    const content = renderModuleMarkdown(
      mod,
      dependentsMap.get(mod.id) ?? [],
      componentByModule.get(mod.id),
      sccPeersByModule.get(mod.id) ?? [],
      summary,
      options.sourceRoot,
    );
    await atomicWrite(filePath, content);
    writtenPaths.push(filePath);
  }

  return writtenPaths.sort((a, b) => a.localeCompare(b));
}
