import { CommunityNotFoundError } from '@jafreck/lore';
import { parseConfig, type Spec } from '../../src/config.ts';
import {
  digest,
  type CommunityGraphResult,
  type CommunityResolution,
  type Plan,
  type Source,
  type SourceFileGraphEdge,
  type SourceSymbolEdge,
  type UnitDeclaration,
} from '../../src/contracts.ts';
import { assignedSnippets } from '../../src/knowledge/snippets.ts';

export function makeSpec(root: string, overrides: Record<string, unknown> = {}): Spec {
  return parseConfig({
    name: 'sample',
    stateDir: `${root}/state`,
    source: {
      path: `${root}/source`,
      languages: ['typescript'],
    },
    target: {
      path: `${root}/target`,
      language: 'javascript',
    },
    ...overrides,
  }, root);
}

export interface FakeSourceOptions {
  readonly fileGraph?: readonly SourceFileGraphEdge[];
  readonly symbolEdges?: readonly SourceSymbolEdge[];
  readonly communities?: ReadonlyMap<string, CommunityResolution>;
  readonly communityGraph?: (parentId?: string) => CommunityGraphResult;
  readonly declarationsByFile?: Readonly<Record<string, readonly UnitDeclaration[]>>;
}

export function makeSource(
  root: string,
  files: Record<string, string>,
  options: FakeSourceOptions = {},
): Source {
  const names = Object.keys(files).sort();
  const lines = new Map<string, number>(
    names.map(name => {
      const text = files[name] ?? '';
      return [name, text.length === 0 ? 0 : text.split('\n').length - Number(text.endsWith('\n'))];
    }),
  );
  const totalLines = [...lines.values()].reduce((sum, count) => sum + count, 0);
  const edges = options.fileGraph ?? [];
  const symbolEdges = options.symbolEdges ?? [];

  return {
    fingerprint: digest('fake-source', files),
    root: `${root}/source`,
    files: names,
    lines,
    communityGraph(query) {
      if (options.communityGraph) return options.communityGraph(query?.parentId);
      const nodes = names.map((file, idx) => ({
        id: `c-${String(idx).padStart(12, '0')}`,
        parentId: null,
        label: file,
        kind: 'file' as const,
        level: 0,
        fileCount: 1,
        symbolCount: 0,
        totalLines: lines.get(file) ?? 0,
        hubSymbols: [],
        sampleFiles: [file],
        canDrillDown: false,
      }));
      return {
        parentId: query?.parentId ?? null,
        level: 0,
        scope: [],
        nodes,
        edges: [],
        totals: {
          nodes: nodes.length,
          edges: 0,
          files: names.length,
          symbols: 0,
          lines: totalLines,
        },
        truncatedNodes: false,
        truncatedEdges: false,
      };
    },
    resolveCommunity(communityId, query) {
      const custom = options.communities?.get(communityId);
      if (custom) {
        if (query?.includeSymbols === false) {
          return { ...custom, symbols: [], truncatedSymbols: false };
        }
        return custom;
      }
      const idx = names.findIndex((_, i) => `c-${String(i).padStart(12, '0')}` === communityId);
      if (idx < 0) throw new CommunityNotFoundError(`Unknown community: ${communityId}`);
      const file = names[idx]!;
      return {
        id: communityId,
        parentId: null,
        label: file,
        kind: 'file',
        level: 0,
        fileCount: 1,
        symbolCount: 0,
        totalLines: lines.get(file) ?? 0,
        hubSymbols: [],
        sampleFiles: [file],
        canDrillDown: false,
        wholeFiles: [file],
        partialFiles: [],
        symbols: [],
        truncatedSymbols: false,
      };
    },
    unitGraph(requestedFiles, ranges) {
      const requestedSet = new Set(requestedFiles);
      const rangesByFile = new Map<string, { start: number; end: number }[]>();
      for (const range of ranges ?? []) {
        const list = rangesByFile.get(range.path) ?? [];
        list.push({ start: range.start, end: range.end });
        rangesByFile.set(range.path, list);
      }
      return {
        files: [...requestedSet].sort().map(file => {
          const decls = options.declarationsByFile?.[file];
          const fileRanges = rangesByFile.get(file);
          const filteredDecls = decls && fileRanges
            ? decls.filter(d => fileRanges.some(r => d.startLine <= r.end && d.endLine >= r.start))
            : decls;
          return {
            file,
            lines: lines.get(file) ?? 0,
            ...(fileRanges ? { ranges: fileRanges } : {}),
            ...(filteredDecls ? { declarations: filteredDecls } : {}),
          };
        }),
        internalEdges: edges.filter(edge => requestedSet.has(edge.sourceFile) && requestedSet.has(edge.targetFile)),
        boundaryEdges: edges.filter(edge => requestedSet.has(edge.sourceFile) !== requestedSet.has(edge.targetFile)),
      };
    },
    fileGraph() {
      return edges;
    },
    symbolEdgesFor(requestedFiles) {
      const set = new Set(requestedFiles);
      return symbolEdges.filter(edge => set.has(edge.fromFile) || set.has(edge.toFile));
    },
    async context(requested, ranges) {
      return assignedSnippets(requested, ranges, lines, async file => files[file] ?? '');
    },
  };
}

export function makeMultiUnitPlan(): Plan {
  return {
    architecture: 'Two independent leaf units (alpha, beta) feeding a top-level app unit.',
    skippedSources: [],
    units: [
      {
        id: 'alpha',
        root: 'src/alpha',
        contract: 'Provides alpha utilities',
        dependsOn: [],
        tasks: [
          {
            id: 'alpha-a',
            description: 'Implement alpha part A',
            sources: ['a.ts'],
            paths: ['src/alpha/a.js'],
            dependsOn: [],
          },
          {
            id: 'alpha-b',
            description: 'Implement alpha part B',
            sources: ['b.ts'],
            paths: ['src/alpha/b.js'],
            dependsOn: [],
          },
        ],
      },
      {
        id: 'beta',
        root: 'src/beta',
        contract: 'Provides beta utilities',
        dependsOn: [],
        tasks: [
          {
            id: 'beta-c',
            description: 'Implement beta part C',
            sources: ['c.ts'],
            paths: ['src/beta/c.js'],
            dependsOn: [],
          },
        ],
      },
      {
        id: 'app',
        root: 'src/app',
        contract: 'Wires alpha and beta together',
        dependsOn: ['alpha', 'beta'],
        tasks: [
          {
            id: 'app-main',
            description: 'Implement app entry',
            sources: ['main.ts'],
            paths: ['src/app/main.js'],
            dependsOn: [],
          },
        ],
      },
    ],
  };
}
