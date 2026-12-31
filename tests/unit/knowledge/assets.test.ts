import { describe, expect, it } from 'vitest';
import { deliverables } from '../../../src/knowledge/assets.ts';
import { makeSpec } from '../../shared/fixtures.ts';

describe('deliverable assets', () => {
  it('expands flat, recursive, root, and brace globs relative to their static prefix', () => {
    const spec = makeSpec('/tmp/assets-unit', {
      source: {
        path: '/tmp/assets-unit/src',
        languages: ['c'],
        assets: [
          { path: 'src/include/catalog/pg_*.dat', targetPath: 'assets/catalog', role: 'deliverable' },
          { path: 'stopwords/**/*.stop', targetPath: 'assets/stopwords', role: 'deliverable' },
          { path: '*.sql', targetPath: 'assets/root-sql', role: 'deliverable' },
          { path: 'src/{a,b}/*.dat', targetPath: 'assets/braced', role: 'deliverable' },
          { path: 'src/conf/postgresql.conf.sample', targetPath: 'assets/conf/postgresql.conf.sample', role: 'deliverable' },
          { path: 'src/libpq/pg_*.conf.sample', targetPath: 'assets/conf', role: 'deliverable' },
          { path: 'docs/*.md', role: 'reference' },
        ],
      },
    });

    const assetFiles = [
      'docs/guide.md',
      'root.sql',
      'src/a/one.dat',
      'src/b/one.dat',
      'src/conf/postgresql.conf.sample',
      'src/include/catalog/pg_class.dat',
      'src/include/catalog/pg_proc.dat',
      'src/libpq/pg_hba.conf.sample',
      'src/libpq/pg_ident.conf.sample',
      'stopwords/en.stop',
      'stopwords/extra/fr.stop',
    ];

    expect(deliverables(spec, assetFiles)).toEqual([
      { source: 'src/include/catalog/pg_class.dat', target: 'assets/catalog/pg_class.dat' },
      { source: 'src/include/catalog/pg_proc.dat', target: 'assets/catalog/pg_proc.dat' },
      { source: 'stopwords/en.stop', target: 'assets/stopwords/en.stop' },
      { source: 'stopwords/extra/fr.stop', target: 'assets/stopwords/extra/fr.stop' },
      { source: 'root.sql', target: 'assets/root-sql/root.sql' },
      { source: 'src/a/one.dat', target: 'assets/braced/a/one.dat' },
      { source: 'src/b/one.dat', target: 'assets/braced/b/one.dat' },
      { source: 'src/conf/postgresql.conf.sample', target: 'assets/conf/postgresql.conf.sample' },
      { source: 'src/libpq/pg_hba.conf.sample', target: 'assets/conf/pg_hba.conf.sample' },
      { source: 'src/libpq/pg_ident.conf.sample', target: 'assets/conf/pg_ident.conf.sample' },
    ]);
  });

  it('rejects colliding expanded targets and unresolved or unmatched deliverable globs', () => {
    const colliding = makeSpec('/tmp/assets-collide', {
      source: {
        path: '/tmp/assets-collide/src',
        languages: ['c'],
        assets: [
          { path: 'a/dup.dat', targetPath: 'assets/data/dup.dat', role: 'deliverable' },
          { path: 'b/*.dat', targetPath: 'assets/data', role: 'deliverable' },
        ],
      },
    });

    expect(() => deliverables(colliding)).toThrow(/requires resolved source files/);
    expect(() => deliverables(colliding, ['a/dup.dat'])).toThrow(/Asset glob matched no files: b\/\*\.dat/);
    expect(() => deliverables(colliding, ['a/dup.dat', 'b/dup.dat'])).toThrow(
      /Asset conflicts with generated path: assets\/data\/dup\.dat/,
    );
  });

  it('rejects overlapping deliverable paths interleaved with hyphen or dot siblings', () => {
    const withHyphen = makeSpec('/tmp/assets-hyphen', {
      source: {
        path: '/tmp/assets-hyphen/src',
        languages: ['c'],
        assets: [
          { path: 'a.dat', targetPath: 'pkg', role: 'deliverable' },
          { path: 'b.dat', targetPath: 'pkg-core', role: 'deliverable' },
          { path: 'c.dat', targetPath: 'pkg/sub', role: 'deliverable' },
        ],
      },
    });
    expect(() => deliverables(withHyphen)).toThrow(/Asset conflicts with generated path: pkg\/sub/);

    const withDot = makeSpec('/tmp/assets-dot', {
      source: {
        path: '/tmp/assets-dot/src',
        languages: ['c'],
        assets: [
          { path: 'a.dat', targetPath: 'pkg', role: 'deliverable' },
          { path: 'b.dat', targetPath: 'pkg.ts', role: 'deliverable' },
          { path: 'c.dat', targetPath: 'pkg/sub', role: 'deliverable' },
        ],
      },
    });
    expect(() => deliverables(withDot)).toThrow(/Asset conflicts with generated path: pkg\/sub/);

    const disjoint = makeSpec('/tmp/assets-disjoint', {
      source: {
        path: '/tmp/assets-disjoint/src',
        languages: ['c'],
        assets: [
          { path: 'a.dat', targetPath: 'pkg', role: 'deliverable' },
          { path: 'b.dat', targetPath: 'pkg-core', role: 'deliverable' },
          { path: 'c.dat', targetPath: 'pkg.ts', role: 'deliverable' },
        ],
      },
    });
    expect(deliverables(disjoint)).toHaveLength(3);
  });
});
