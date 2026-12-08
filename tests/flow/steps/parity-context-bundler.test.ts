import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  DEFAULT_BARE_FILE_FALLBACK_LINES,
  DEFAULT_EXCERPT_CONTEXT_LINES,
  buildRecheckInlineContextSections,
  buildResolverInlineContextSections,
  extractCitedExcerpts,
  mergeLineWindows,
  parseCitedLocation,
  resolveSafeFilePath,
} from '../../../src/flow/steps/parity-context-bundler.js';
import { NativeGitRun } from '../../../src/core/native-git-run.js';
import { TargetChangeSetManager } from '../../../src/core/target-change-set.js';
import { createSilentLogger } from '../../helpers/mocks.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeNumberedFile(lineCount: number, prefix = 'line'): string {
  return Array.from({ length: lineCount }, (_, idx) => `${prefix}_${idx + 1}();`).join('\n') + '\n';
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('parity-context-bundler — location parsing & window merging', () => {
  it('parses range, single-line, L-prefix, hash-anchor, line:col, parenthetical, Windows drive, and bare paths', () => {
    expect(parseCitedLocation('path/to/file.c:120-145')).toEqual({
      filePath: 'path/to/file.c',
      startLine: 120,
      endLine: 145,
    });
    expect(parseCitedLocation('path/to/file.c:120')).toEqual({
      filePath: 'path/to/file.c',
      startLine: 120,
      endLine: 120,
    });
    expect(parseCitedLocation('path/to/file.c:L120-L145')).toEqual({
      filePath: 'path/to/file.c',
      startLine: 120,
      endLine: 145,
    });
    expect(parseCitedLocation('path/to/file.c#L120-L145')).toEqual({
      filePath: 'path/to/file.c',
      startLine: 120,
      endLine: 145,
    });
    expect(parseCitedLocation('path/to/file.c:120:4-145:10')).toEqual({
      filePath: 'path/to/file.c',
      startLine: 120,
      endLine: 145,
    });
    expect(parseCitedLocation('`path/to/file.c (lines 120-145)`')).toEqual({
      filePath: 'path/to/file.c',
      startLine: 120,
      endLine: 145,
    });
    // Reversed & zero line normalization
    expect(parseCitedLocation('src/a.c:145-120')).toEqual({
      filePath: 'src/a.c',
      startLine: 120,
      endLine: 145,
    });
    expect(parseCitedLocation('src/a.c:0')).toEqual({
      filePath: 'src/a.c',
      startLine: 1,
      endLine: 1,
    });
    // Windows drive prefixes (with and without line range)
    expect(parseCitedLocation('C:\\repo\\src\\file.c:120-145')).toEqual({
      filePath: 'C:\\repo\\src\\file.c',
      startLine: 120,
      endLine: 145,
    });
    expect(parseCitedLocation('C:/repo/src/file.c:L42')).toEqual({
      filePath: 'C:/repo/src/file.c',
      startLine: 42,
      endLine: 42,
    });
    expect(parseCitedLocation('C:\\repo\\src\\file.c')).toEqual({
      filePath: 'C:\\repo\\src\\file.c',
    });
    // Bare file path fallback
    expect(parseCitedLocation('path/to/file.c')).toEqual({
      filePath: 'path/to/file.c',
    });
    // Empty / whitespace / NUL
    expect(parseCitedLocation('   ')).toBeUndefined();
    expect(parseCitedLocation('bad\0path.c:1')).toBeUndefined();
  });

  it('merges overlapping and adjacent line windows deterministically', () => {
    expect(mergeLineWindows([
      { startLine: 50, endLine: 70 },
      { startLine: 10, endLine: 25 },
      { startLine: 26, endLine: 40 }, // adjacent to 10-25
      { startLine: 60, endLine: 85 }, // overlapping with 50-70
      { startLine: 100, endLine: 110 },
    ])).toEqual([
      { startLine: 10, endLine: 40 },
      { startLine: 50, endLine: 85 },
      { startLine: 100, endLine: 110 },
    ]);
  });
});

describe('parity-context-bundler — excerpt extraction, security confinement & budgeting', () => {
  it('extracts ±30-line context windows, merges overlapping/adjacent ranges, deduplicates paths, and prefixes 1-based line numbers', async () => {
    const root = await makeTempDir('aamf-bundler-windows-');
    const srcRoot = join(root, 'src');
    await mkdir(join(srcRoot, 'lib'), { recursive: true });
    const filePath = join(srcRoot, 'lib', 'codec.c');
    await writeFile(filePath, makeNumberedFile(200, 'codec_stmt'), 'utf-8');

    const result = await extractCitedExcerpts(
      [
        'lib/codec.c:50-55',         // window [20, 85]
        './lib/codec.c:L80-L90',     // window [50, 120] -> merges into [20, 120]
        `${filePath}:121-125`,       // window [91, 155] -> merges into [20, 155]
        'lib/codec.c:190',           // window [160, 200] -> disjoint second window
      ],
      srcRoot,
    );

    expect(result.truncated).toBe(false);
    expect(result.fileCount).toBe(1);
    expect(result.content).toContain('#### `lib/codec.c` (L20-L155 of 200)');
    expect(result.content).toContain('#### `lib/codec.c` (L160-L200 of 200)');
    expect(result.content).toContain(' 20 | codec_stmt_20();');
    expect(result.content).toContain('155 | codec_stmt_155();');
    expect(result.content).toContain('160 | codec_stmt_160();');
    expect(result.content).toContain('200 | codec_stmt_200();');
    expect(result.content).not.toContain(' 19 | codec_stmt_19();');
    expect(result.content).not.toContain('158 | codec_stmt_158();');
  });

  it('handles bare file paths with bounded fallback and clamps out-of-bounds line citations gracefully', async () => {
    const root = await makeTempDir('aamf-bundler-bounds-');
    const srcRoot = join(root, 'src');
    await mkdir(srcRoot, { recursive: true });
    await writeFile(join(srcRoot, 'bare.c'), makeNumberedFile(120, 'bare'), 'utf-8');
    await writeFile(join(srcRoot, 'short.c'), makeNumberedFile(25, 'short'), 'utf-8');

    const bareResult = await extractCitedExcerpts(['bare.c'], srcRoot);
    expect(bareResult.truncated).toBe(false);
    expect(bareResult.content).toContain(`#### \`bare.c\` (L1-L${DEFAULT_BARE_FILE_FALLBACK_LINES} of 120)`);
    expect(bareResult.content).not.toContain(`bare_${DEFAULT_BARE_FILE_FALLBACK_LINES + 1}();`);

    // Out-of-bounds line 999 on a 25-line file clamps cleanly to [1, 25]
    const oobResult = await extractCitedExcerpts(['short.c:999-1050'], srcRoot);
    expect(oobResult.truncated).toBe(false);
    expect(oobResult.content).toContain('#### `short.c` (L1-L25 of 25)');
    expect(oobResult.content).toContain('25 | short_25();');
  });

  it('rejects path traversal, absolute out-of-root paths, and symlinks escaping rootDir', async () => {
    const root = await makeTempDir('aamf-bundler-sec-');
    const srcRoot = join(root, 'src');
    await mkdir(srcRoot, { recursive: true });
    const outsideSecret = join(root, 'secret.txt');
    await writeFile(outsideSecret, 'TOP_SECRET_DATA\n', 'utf-8');
    await writeFile(join(srcRoot, 'legit.c'), 'int ok = 1;\n', 'utf-8');
    await symlink(outsideSecret, join(srcRoot, 'escape-link.c'));

    expect(await resolveSafeFilePath('../secret.txt', srcRoot)).toBeUndefined();
    expect(await resolveSafeFilePath(outsideSecret, srcRoot)).toBeUndefined();
    expect(await resolveSafeFilePath('escape-link.c', srcRoot)).toBeUndefined();

    const excerpts = await extractCitedExcerpts(
      [
        '../secret.txt:1',
        `${outsideSecret}:1`,
        'escape-link.c:1',
        'legit.c:1',
      ],
      srcRoot,
    );
    expect(excerpts.fileCount).toBe(1);
    expect(excerpts.content).toContain('int ok = 1;');
    expect(excerpts.content).not.toContain('TOP_SECRET_DATA');
  });

  it('caps output strictly within maxBytes with an explicit truncation notice', async () => {
    const root = await makeTempDir('aamf-bundler-cap-');
    const srcRoot = join(root, 'src');
    await mkdir(srcRoot, { recursive: true });
    await writeFile(
      join(srcRoot, 'big.c'),
      Array.from({ length: 200 }, (_, i) => `const char *msg_${i + 1} = "${'x'.repeat(60)}";`).join('\n') + '\n',
      'utf-8',
    );

    const budget = 1024;
    const result = await extractCitedExcerpts(['big.c:1-200'], srcRoot, {
      contextLines: DEFAULT_EXCERPT_CONTEXT_LINES,
      maxBytes: budget,
    });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content, 'utf-8')).toBeLessThanOrEqual(budget);
    expect(result.content).toContain('excerpts truncated at 1024 bytes');
  });

  it('builds resolver sections for blocking issues only and gracefully omits empty/non-blocking sets', async () => {
    const root = await makeTempDir('aamf-bundler-resolver-');
    const srcRoot = join(root, 'source');
    const targetRoot = join(root, 'target');
    await mkdir(join(srcRoot, 'lib'), { recursive: true });
    await mkdir(join(targetRoot, 'src'), { recursive: true });
    await writeFile(join(srcRoot, 'lib', 'hash.c'), makeNumberedFile(50, 'c_hash'), 'utf-8');
    await writeFile(join(targetRoot, 'src', 'hash.rs'), makeNumberedFile(50, 'rs_hash'), 'utf-8');

    // Minor-only issues produce no bundled sections
    const minorOnly = await buildResolverInlineContextSections({
      parityIssues: [{ severity: 'minor', sourceLocation: 'lib/hash.c:10', targetLocation: 'src/hash.rs:10' }],
      sourceRoot: srcRoot,
      targetRoot,
    });
    expect(minorOnly).toEqual([]);

    // Missing/non-existent files produce no bundled sections
    const missing = await buildResolverInlineContextSections({
      parityIssues: [{ severity: 'major', sourceLocation: 'lib/missing.c:10', targetLocation: 'src/missing.rs:10' }],
      sourceRoot: srcRoot,
      targetRoot,
    });
    expect(missing).toEqual([]);

    // Blocking issue bundles both cited source and target excerpts within budget
    const sections = await buildResolverInlineContextSections({
      parityIssues: [
        { severity: 'major', sourceLocation: 'lib/hash.c:20-25', targetLocation: 'src/hash.rs:15-18' },
        { severity: 'minor', sourceLocation: 'lib/hash.c:45', targetLocation: 'src/hash.rs:45' },
      ],
      sourceRoot: srcRoot,
      targetRoot,
      contextLines: 2,
    });
    expect(sections.map(s => s.title)).toEqual([
      'Cited Source Excerpts (Blocking Parity Issues)',
      'Cited Target Excerpts (Blocking Parity Issues)',
    ]);
    expect(sections[0]!.content).toContain('c_hash_20();');
    expect(sections[0]!.content).not.toContain('c_hash_45();');
    expect(sections[1]!.content).toContain('rs_hash_15();');
    expect(sections[1]!.content).not.toContain('rs_hash_45();');
  });

  it('builds recheck sections with unified Git diff + cited source excerpts and handles empty or huge diffs', async () => {
    const root = await makeTempDir('aamf-bundler-recheck-');
    const srcRoot = join(root, 'source');
    const repoRoot = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(srcRoot, 'lib'), { recursive: true });
    await writeFile(join(srcRoot, 'lib', 'enc.c'), makeNumberedFile(40, 'c_enc'), 'utf-8');

    const nativeGit = await NativeGitRun.open({
      targetRoot: repoRoot,
      stateDir,
      projectName: 'bundler-recheck',
      authorName: 'Test',
      authorEmail: 'test@local.invalid',
      autoInit: true,
    }, false);
    const targetRoot = nativeGit.controlDir;
    const targetChanges = new TargetChangeSetManager(targetRoot, stateDir, createSilentLogger(root), undefined, nativeGit);
    const verified = await nativeGit.verified();
    await targetChanges.materializeTreeToDirectory(verified.tree, targetRoot, verified.commit);
    await mkdir(join(targetRoot, 'src'), { recursive: true });
    await writeFile(join(targetRoot, 'src', 'enc.rs'), 'pub fn encode(x: u32) -> u32 {\n    x\n}\n', 'utf-8');

    const preTree = await targetChanges.captureSnapshotTree();

    // Empty diff (identical tree) omits diff section while keeping cited source excerpts
    const noEditSections = await buildRecheckInlineContextSections({
      priorIssues: [{ severity: 'major', sourceLocation: 'lib/enc.c:10-12', targetLocation: 'src/enc.rs:1-3' }],
      sourceRoot: srcRoot,
      targetRoot,
      targetChanges,
      preResolveTree: preTree,
      postResolveTree: preTree,
      diffPaths: ['src/enc.rs'],
      contextLines: 2,
    });
    expect(noEditSections.map(s => s.title)).toEqual(['Cited Source Excerpts (Prior Parity Issues)']);

    // Mutate target file and capture post-resolver tree
    await writeFile(join(targetRoot, 'src', 'enc.rs'), 'pub fn encode(x: u32) -> u32 {\n    x.wrapping_mul(31)\n}\n', 'utf-8');
    const postTree = await targetChanges.captureSnapshotTree();

    const sections = await buildRecheckInlineContextSections({
      priorIssues: [{ severity: 'critical', sourceLocation: 'lib/enc.c:10-12', targetLocation: 'src/enc.rs:1-3' }],
      sourceRoot: srcRoot,
      targetRoot,
      targetChanges,
      preResolveTree: preTree,
      postResolveTree: postTree,
      diffPaths: ['src/enc.rs'],
      contextLines: 2,
    });
    expect(sections.map(s => s.title)).toEqual([
      'Pre-to-Post Resolver Unified Diff',
      'Cited Source Excerpts (Prior Parity Issues)',
    ]);
    expect(sections[0]!.content).toContain('-    x');
    expect(sections[0]!.content).toContain('+    x.wrapping_mul(31)');
    expect(sections[1]!.content).toContain('c_enc_10();');

    // Huge diff stays strictly within maxBytes budget alongside source excerpts
    await writeFile(
      join(targetRoot, 'src', 'enc.rs'),
      Array.from({ length: 300 }, (_, i) => `pub const LINE_${i}: &str = "${'y'.repeat(50)}";`).join('\n') + '\n',
      'utf-8',
    );
    const hugeTree = await targetChanges.captureSnapshotTree();
    const tightBudget = 1500;
    const cappedSections = await buildRecheckInlineContextSections({
      priorIssues: [{ severity: 'critical', sourceLocation: 'lib/enc.c:10-12', targetLocation: 'src/enc.rs:1-3' }],
      sourceRoot: srcRoot,
      targetRoot,
      targetChanges,
      preResolveTree: preTree,
      postResolveTree: hugeTree,
      diffPaths: ['src/enc.rs'],
      contextLines: 2,
      maxBytes: tightBudget,
    });
    const combinedBytes = cappedSections.reduce((sum, s) => sum + Buffer.byteLength(s.content, 'utf-8'), 0);
    expect(combinedBytes).toBeLessThanOrEqual(tightBudget);
    expect(cappedSections[0]!.content).toContain('diff truncated');
  });

  it('resolves symlink-aliased cited paths against a canonicalized rootDir while rejecting escapes outside rootDir', async () => {
    const root = await makeTempDir('aamf-bundler-symlink-alias-');
    const realProject = join(root, 'real-project');
    const aliasProject = join(root, 'alias-project');
    const realTarget = join(realProject, 'target');
    await mkdir(join(realTarget, 'src'), { recursive: true });
    await writeFile(join(realTarget, 'src', 'hash.rs'), 'pub fn hash() -> u32 { 7 }\n', 'utf-8');
    await writeFile(join(root, 'outside.rs'), 'pub fn secret() -> u32 { 0 }\n', 'utf-8');
    await symlink(realProject, aliasProject);
    await symlink(join(root, 'outside.rs'), join(realTarget, 'src', 'escape.rs'));

    const canonicalTargetRoot = await realpath(realTarget);
    const aliasedFile = join(aliasProject, 'target', 'src', 'hash.rs');

    // Direct symlink-aliased absolute path resolves cleanly against canonicalized rootDir
    const resolvedDirect = await resolveSafeFilePath(aliasedFile, canonicalTargetRoot);
    expect(resolvedDirect?.displayPath).toBe('src/hash.rs');

    // projectRoot-relative path through symlink-aliased projectRoot also resolves cleanly
    const resolvedViaProject = await resolveSafeFilePath('target/src/hash.rs', canonicalTargetRoot, aliasProject);
    expect(resolvedViaProject?.displayPath).toBe('src/hash.rs');

    // Symlink escape pointing outside rootDir remains rejected
    expect(await resolveSafeFilePath('src/escape.rs', canonicalTargetRoot)).toBeUndefined();
    expect(await resolveSafeFilePath(join(aliasProject, 'target', 'src', 'escape.rs'), canonicalTargetRoot)).toBeUndefined();

    const excerpts = await extractCitedExcerpts([`${aliasedFile}:1`, 'src/escape.rs:1'], canonicalTargetRoot);
    expect(excerpts.fileCount).toBe(1);
    expect(excerpts.content).toContain('pub fn hash() -> u32 { 7 }');
    expect(excerpts.content).not.toContain('secret');
  });

  it('normalizes projectRoot-relative explicit diffPaths and does not suppress unscoped diffs on malformed targetLocation', async () => {
    const projectRoot = await makeTempDir('aamf-bundler-diffpaths-');
    const srcRoot = join(projectRoot, 'source');
    const repoRoot = join(projectRoot, 'target-sub');
    const stateDir = join(projectRoot, 'state');
    await mkdir(join(srcRoot, 'lib'), { recursive: true });
    await writeFile(join(srcRoot, 'lib', 'a.c'), 'int a(void) { return 1; }\n', 'utf-8');

    const nativeGit = await NativeGitRun.open({
      targetRoot: repoRoot,
      stateDir,
      projectName: 'bundler-diffpaths',
      authorName: 'Test',
      authorEmail: 'test@local.invalid',
      autoInit: true,
    }, false);
    const targetRoot = nativeGit.controlDir;
    const targetChanges = new TargetChangeSetManager(targetRoot, stateDir, createSilentLogger(projectRoot), undefined, nativeGit);
    const verified = await nativeGit.verified();
    await targetChanges.materializeTreeToDirectory(verified.tree, targetRoot, verified.commit);
    await mkdir(join(targetRoot, 'src'), { recursive: true });
    await writeFile(join(targetRoot, 'src', 'a.rs'), 'pub fn a() -> i32 { 0 }\n', 'utf-8');
    await writeFile(join(targetRoot, 'src', 'lib.rs'), 'pub mod a;\n', 'utf-8');

    const preTree = await targetChanges.captureSnapshotTree();

    await writeFile(join(targetRoot, 'src', 'a.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf-8');
    await writeFile(join(targetRoot, 'src', 'lib.rs'), 'pub mod a;\npub use a::a;\n', 'utf-8');
    const postTree = await targetChanges.captureSnapshotTree();

    // 1. Explicit projectRoot-relative diffPath inside subdirectory targetRoot resolves and scopes cleanly
    const relTargetSub = targetRoot.slice(projectRoot.length + 1);
    const scoped = await buildRecheckInlineContextSections({
      priorIssues: [{ severity: 'major', sourceLocation: 'lib/a.c:1' }],
      sourceRoot: srcRoot,
      targetRoot,
      projectRoot,
      targetChanges,
      preResolveTree: preTree,
      postResolveTree: postTree,
      diffPaths: [`${relTargetSub}/src/a.rs`],
    });
    expect(scoped[0]?.title).toBe('Pre-to-Post Resolver Unified Diff');
    expect(scoped[0]?.content).toContain('+pub fn a() -> i32 { 1 }');
    expect(scoped[0]?.content).not.toContain('pub use a::a;');

    // 2. Omitting diffPaths captures all modified files (including barrel lib.rs) even when priorIssues has malformed/out-of-root targetLocation
    const unscoped = await buildRecheckInlineContextSections({
      priorIssues: [{
        severity: 'major',
        sourceLocation: 'lib/a.c:1',
        targetLocation: '../../../nonexistent/outside.rs:99',
      }],
      sourceRoot: srcRoot,
      targetRoot,
      projectRoot,
      targetChanges,
      preResolveTree: preTree,
      postResolveTree: postTree,
    });
    expect(unscoped[0]?.title).toBe('Pre-to-Post Resolver Unified Diff');
    expect(unscoped[0]?.content).toContain('+pub fn a() -> i32 { 1 }');
    expect(unscoped[0]?.content).toContain('+pub use a::a;');
  });
});
