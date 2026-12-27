import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import type { SourceOverview } from '../../../src/contracts.ts';
import { serializeSourceOverview } from '../../../src/knowledge/index.ts';

describe('source overview serialization', () => {
  it('includes configured spec.source.assets alongside the validated overview graph', () => {
    const spec = parseConfig({
      name: 'overview-assets',
      source: {
        path: 'source',
        languages: ['typescript'],
        entryPoints: ['index.ts'],
        assets: [
          { path: 'fixtures/data.json', role: 'reference' },
          { path: 'schema.sql', targetPath: 'db/schema.sql', role: 'deliverable', notes: 'preserve schema' },
        ],
      },
      target: { path: 'target', language: 'javascript' },
    }, '/tmp/overview-unit');

    const overview: SourceOverview = {
      files: { 'index.ts': 10 },
      entryPoints: ['index.ts'],
      declarations: { 'index.ts': [] },
      modules: [],
      cycles: [],
      seams: [],
      unresolved: [],
    };

    const parsed = JSON.parse(serializeSourceOverview(overview, spec.source.assets));
    expect(parsed.assets).toEqual(spec.source.assets);
    expect(parsed.files).toEqual({ 'index.ts': 10 });
    expect(parsed.entryPoints).toEqual(['index.ts']);
  });
});
