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
  projectName?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
  sourceRoot?: string;
}

export interface DeterministicKbResult {
  moduleDocs: string[];
  indexPath: string;
  architecturePath: string;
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

/**
 * Deterministically generate the complete knowledge base (`modules/*.md`,
 * `index.md`, and `architecture.md`) directly from `dependency-summary.json`
 * at zero LLM token cost.
 */
export async function generateDeterministicKnowledgeBase(
  summary: DependencySummary | undefined,
  knowledgeBaseDir: string,
  options: DeterministicKbOptions = {},
): Promise<DeterministicKbResult> {
  await ensureDir(knowledgeBaseDir);
  await ensureDir(join(knowledgeBaseDir, 'modules'));

  const moduleDocs = summary
    ? await generateDeterministicModuleDocs(summary, knowledgeBaseDir, { sourceRoot: options.sourceRoot })
    : [];

  const modules = summary?.modules ?? [];
  const dependentsMap = buildReverseDependentsMap(modules);
  const projectLabel = options.projectName ?? 'Project';
  const langLine = options.sourceLanguage && options.targetLanguage
    ? `${options.sourceLanguage} → ${options.targetLanguage}`
    : options.sourceLanguage ?? 'unknown';

  const indexLines: string[] = [
    `# Knowledge Base Index — ${projectLabel}`,
    '',
    'Generated deterministically from Lore index (`dependency-summary.json`).',
    'Query `aamf-kb` MCP tools (`lore_architecture`, `lore_lookup`, `lore_graph`, `lore_search`) for live symbol details.',
    '',
    '## Summary',
    '',
    `- **Migration:** ${langLine}`,
    `- **Source files:** ${summary?.fileCount ?? 0}`,
    `- **Total lines:** ${summary?.totalLines ?? 0}`,
    `- **Modules:** ${modules.length}`,
    `- **Connected components:** ${summary?.connectedComponents?.length ?? 0}`,
    `- **Cyclic groups (SCCs):** ${(summary?.sccs ?? []).filter(g => g.length > 1).length}`,
    '',
    '## Documents',
    '',
    '- [Architecture Overview](./architecture.md)',
    '',
    '## Modules',
    '',
    '| Module | Files | Lines | Symbols | Depends On | Depended On By |',
    '|--------|------:|------:|--------:|------------|----------------|',
  ];

  const sortedModules = [...modules].sort((a, b) => b.lines - a.lines || a.id.localeCompare(b.id));
  for (const mod of sortedModules) {
    const docLink = `[\`${mod.id}\`](./modules/${sanitizeModuleFilename(mod.id)}.md)`;
    const deps = (mod.dependsOn ?? []).length > 0 ? mod.dependsOn.map(d => `\`${d}\``).join(', ') : '—';
    const depBy = (dependentsMap.get(mod.id) ?? []).length > 0
      ? (dependentsMap.get(mod.id) ?? []).map(d => `\`${d}\``).join(', ')
      : '—';
    indexLines.push(`| ${docLink} | ${mod.files.length} | ${mod.lines} | ${mod.symbolCount} | ${deps} | ${depBy} |`);
  }
  indexLines.push('');

  const indexPath = join(knowledgeBaseDir, 'index.md');
  await atomicWrite(indexPath, indexLines.join('\n'));

  const hubs = [...modules]
    .map(m => ({ id: m.id, fanIn: (dependentsMap.get(m.id) ?? []).length, lines: m.lines }))
    .filter(m => m.fanIn > 0)
    .sort((a, b) => b.fanIn - a.fanIn || b.lines - a.lines)
    .slice(0, 15);

  const roots = modules
    .filter(m => (m.dependsOn ?? []).length === 0)
    .map(m => m.id)
    .sort((a, b) => a.localeCompare(b));

  const leaves = modules
    .filter(m => (dependentsMap.get(m.id) ?? []).length === 0)
    .map(m => m.id)
    .sort((a, b) => a.localeCompare(b));

  const archLines: string[] = [
    `# Architecture Overview — ${projectLabel}`,
    '',
    'Derived deterministically from the Lore call and import dependency graph.',
    '',
    '## Connected Components',
    '',
  ];

  const components = summary?.connectedComponents ?? [];
  if (components.length === 0) {
    archLines.push('No connected components recorded.', '');
  } else {
    components.forEach((cc, idx) => {
      archLines.push(`- **cc-${idx}** (${cc.totalLines} lines, ${cc.moduleIds.length} module(s)): ${cc.moduleIds.map(id => `\`${id}\``).join(', ')}`);
    });
    archLines.push('');
  }

  archLines.push('## High Fan-In Hub Modules', '');
  if (hubs.length === 0) {
    archLines.push('None.', '');
  } else {
    for (const hub of hubs) {
      archLines.push(`- \`${hub.id}\` — ${hub.fanIn} dependent module(s), ${hub.lines} lines`);
    }
    archLines.push('');
  }

  archLines.push('## Foundation Modules (No Outgoing Dependencies)', '');
  archLines.push(roots.length > 0 ? roots.map(r => `- \`${r}\``).join('\n') : 'None.');
  archLines.push('');

  archLines.push('## Top-Level / Entry Modules (No Incoming Dependents)', '');
  archLines.push(leaves.length > 0 ? leaves.map(l => `- \`${l}\``).join('\n') : 'None.');
  archLines.push('');

  const multiSccs = (summary?.sccs ?? []).filter(g => g.length > 1);
  const fileCallSccs = (summary?.fileCallSccs ?? []).filter(g => g.length > 1);
  archLines.push('## Strongly Connected Components (Cycles)', '');
  if (multiSccs.length === 0 && fileCallSccs.length === 0) {
    archLines.push('None (module graph is acyclic).', '');
  } else {
    if (multiSccs.length > 0) {
      multiSccs.forEach((group, idx) => {
        archLines.push(`- **SCC ${idx + 1}:** ${group.map(id => `\`${id}\``).join(' ↔ ')}`);
      });
      archLines.push('');
    }
    if (fileCallSccs.length > 0) {
      archLines.push('### File-Level Runtime-Call SCCs', '');
      archLines.push(
        'Each file group below forms a runtime-call cycle and must stay inside a single compilation unit:',
        '',
      );
      fileCallSccs.forEach((group, idx) => {
        const preview = group.slice(0, 12).map(f => `\`${displayFile(f, options.sourceRoot)}\``).join(', ');
        const suffix = group.length > 12 ? ` (+${group.length - 12} more — see \`dependency-summary.json\`)` : '';
        archLines.push(`- **File-Call SCC ${idx + 1}** (${group.length} files): ${preview}${suffix}`);
      });
      archLines.push('');
    }
  }

  const architecturePath = join(knowledgeBaseDir, 'architecture.md');
  await atomicWrite(architecturePath, archLines.join('\n'));

  return { moduleDocs, indexPath, architecturePath };
}
