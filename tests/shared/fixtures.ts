import { parseConfig, type Spec } from '../../src/config.ts';
import {
  digest,
  type ArchitecturePlan,
  type CrossFileEdge,
  type FileGraphEdge,
  type Plan,
  type Source,
  type SourceDeclaration,
} from '../../src/contracts.ts';
import { buildClusterGraph, buildUnitGraph } from '../../src/knowledge/graph.ts';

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

function countLines(text: string): number {
  return text.length === 0 ? 0 : text.split('\n').length - Number(text.endsWith('\n'));
}

export function makeSource(
  root: string,
  files: Record<string, string>,
  options: {
    readonly declarations?: Readonly<Record<string, readonly SourceDeclaration[]>>;
    readonly edges?: readonly CrossFileEdge[];
    readonly entryPoints?: readonly string[];
  } = {},
): Source {
  const names = Object.keys(files).sort();
  const lines = new Map<string, number>(names.map(name => [name, countLines(files[name] ?? '')]));
  const declMap = new Map<string, readonly SourceDeclaration[]>(
    names.map(name => [name, options.declarations?.[name] ?? []]),
  );
  const edges = options.edges ?? [];
  const crossEdges = edges.filter(edge => edge.from !== edge.to);
  const fileEdgeCounts = new Map<string, { from: string; to: string; weight: number }>();
  for (const edge of crossEdges) {
    const key = `${edge.from}\0${edge.to}`;
    const existing = fileEdgeCounts.get(key);
    if (existing) existing.weight += 1;
    else fileEdgeCounts.set(key, { from: edge.from, to: edge.to, weight: 1 });
  }
  const fileGraphEdges: FileGraphEdge[] = [...fileEdgeCounts.values()].sort(
    (a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0),
  );
  const entryPoints = options.entryPoints ?? [];

  function incidentCrossEdges(requested: readonly string[]): CrossFileEdge[] {
    const set = new Set(requested);
    return crossEdges.filter(edge => set.has(edge.from) || set.has(edge.to));
  }

  return {
    fingerprint: digest('fake-source', files),
    root: `${root}/source`,
    files: names,
    lines,
    async clusterGraph(query) {
      return buildClusterGraph(lines, declMap, fileGraphEdges, {
        files: query?.files ?? names,
        prefix: query?.prefix,
        entryPoints,
        maxClusters: query?.maxClusters,
        maxInlineFiles: query?.maxInlineFiles,
        maxInlineBytes: query?.maxInlineBytes,
      });
    },
    async unitGraph(unitFiles) {
      const incident = incidentCrossEdges(unitFiles);
      return buildUnitGraph(unitFiles, lines, declMap, incident, entryPoints);
    },
    async declarationsFor(requested) {
      const result = new Map<string, readonly SourceDeclaration[]>();
      for (const file of requested) {
        const decls = declMap.get(file);
        if (decls) result.set(file, decls);
      }
      return result;
    },
    async fileGraph() {
      return fileGraphEdges;
    },
    async incidentEdgesFor(requested) {
      return incidentCrossEdges(requested);
    },
    async context(requested, ranges) {
      if (!ranges?.length) {
        return JSON.stringify(requested.map(file => ({ file, text: files[file] ?? '' })));
      }
      return JSON.stringify(requested.map(file => {
        const text = files[file] ?? '';
        const parts = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
        const fileRanges = ranges.filter(r => r.path === file);
        const sliced = fileRanges.length
          ? fileRanges.map(r => parts.slice(r.start - 1, r.end).join('')).join('')
          : text;
        return { file, ranges: fileRanges, text: sliced };
      }));
    },
  };
}

export function planToArchitecturePlan(plan: Plan): ArchitecturePlan {
  return {
    architecture: plan.architecture,
    units: plan.units.map(unit => {
      const sources = unit.sources?.length
        ? [...unit.sources]
        : [...new Set(unit.tasks.flatMap(t => t.sources))].sort();
      return {
        id: unit.id,
        root: unit.root,
        ...(unit.packageName ? { packageName: unit.packageName } : {}),
        contract: unit.contract,
        dependsOn: [...unit.dependsOn],
        sourceScopes: [{ include: sources, exclude: [] }],
        ...(unit.tasks.length ? { tasks: structuredClone(unit.tasks) } : {}),
      };
    }),
    skippedScopes: plan.skippedSources.map(item => ({ pattern: item.path, reason: item.reason })),
    skippedSymbols: [...plan.skippedSymbols],
    dependencyBreaks: [...plan.dependencyBreaks],
  };
}

export function makeMultiUnitPlan(): Plan {
  return {
    architecture: 'Two independent leaf units (alpha, beta) feeding a top-level app unit.',
    skippedSources: [],
    skippedSymbols: [],
    dependencyBreaks: [],
    units: [
      {
        id: 'alpha',
        root: 'src/alpha',
        contract: 'Provides alpha utilities',
        dependsOn: [],
        sources: ['a.ts', 'b.ts'],
        sourceLines: 2,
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
        sources: ['c.ts'],
        sourceLines: 1,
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
        sources: ['main.ts'],
        sourceLines: 1,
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
