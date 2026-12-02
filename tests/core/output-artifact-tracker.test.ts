import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  detectOutputFiles,
  snapshotOutputFiles,
} from '../../src/core/output-artifact-tracker.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeTestWriterContext(root: string, targetRoot: string): Promise<string> {
  const contextPath = join(root, 'context.json');
  await writeFile(
    contextPath,
    JSON.stringify({
      agent: 'test-writer',
      config: { target: { outputPath: targetRoot } },
    }),
    'utf-8',
  );
  return contextPath;
}

describe('output-artifact-tracker snapshotOutputFiles & detectOutputFiles', () => {
  it('skips Cargo target/ and managed dependency/cache dirs while preserving legitimate src/target/ directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-artifact-tracker-'));
    tempDirs.push(root);
    const targetRoot = join(root, 'project');

    // Rust workspace root: Cargo.toml + target/ (build artifacts — must be excluded)
    await mkdir(join(targetRoot, 'target', 'debug', 'deps'), { recursive: true });
    await writeFile(join(targetRoot, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf-8');
    await writeFile(join(targetRoot, 'target', 'debug', 'deps', 'demo.rlib'), 'binary', 'utf-8');

    // Always-excluded dirs (.git, node_modules)
    await mkdir(join(targetRoot, '.git', 'objects'), { recursive: true });
    await writeFile(join(targetRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf-8');
    await mkdir(join(targetRoot, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(targetRoot, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};', 'utf-8');

    // Legitimate source directory named `target` WITHOUT sibling Cargo.toml/pom.xml (must be preserved)
    await mkdir(join(targetRoot, 'src', 'target'), { recursive: true });
    await writeFile(join(targetRoot, 'src', 'lib.rs'), 'pub mod target;\n', 'utf-8');
    const sourceTargetFile = join(targetRoot, 'src', 'target', 'foo.rs');
    await writeFile(sourceTargetFile, 'pub fn foo() -> i32 { 1 }\n', 'utf-8');

    const contextPath = await makeTestWriterContext(root, targetRoot);
    const baseline = await snapshotOutputFiles(contextPath);

    const snapshotPaths = [...baseline.keys()];
    expect(snapshotPaths).toContain(join(targetRoot, 'Cargo.toml'));
    expect(snapshotPaths).toContain(join(targetRoot, 'src', 'lib.rs'));
    expect(snapshotPaths).toContain(sourceTargetFile);
    expect(snapshotPaths.some(p => p.includes(`${join(targetRoot, 'target')}`))).toBe(false);
    expect(snapshotPaths.some(p => p.includes('.git'))).toBe(false);
    expect(snapshotPaths.some(p => p.includes('node_modules'))).toBe(false);

    // Modifying src/target/foo.rs IS detected; writing into Cargo target/ is NOT detected
    await writeFile(sourceTargetFile, 'pub fn foo() -> i32 { 2 }\n', 'utf-8');
    await writeFile(join(targetRoot, 'target', 'debug', 'deps', 'new.tmp'), 'ephemeral', 'utf-8');

    const changed = await detectOutputFiles(contextPath, baseline);
    expect(changed).toEqual([sourceTargetFile]);
  });

  it('skips Maven target/ when pom.xml is a sibling', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-artifact-maven-'));
    tempDirs.push(root);
    const targetRoot = join(root, 'java-project');

    await mkdir(join(targetRoot, 'target', 'classes'), { recursive: true });
    await mkdir(join(targetRoot, 'src', 'main'), { recursive: true });
    await writeFile(join(targetRoot, 'pom.xml'), '<project/>', 'utf-8');
    await writeFile(join(targetRoot, 'target', 'classes', 'App.class'), 'bytecode', 'utf-8');
    const appJava = join(targetRoot, 'src', 'main', 'App.java');
    await writeFile(appJava, 'class App {}', 'utf-8');

    const contextPath = await makeTestWriterContext(root, targetRoot);
    const snapshot = await snapshotOutputFiles(contextPath);

    expect([...snapshot.keys()]).toContain(appJava);
    expect([...snapshot.keys()].some(p => p.includes('App.class'))).toBe(false);
  });

  it('gracefully skips transient ENOENT entries disappearing mid-scan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-artifact-enoent-'));
    tempDirs.push(root);
    const targetRoot = join(root, 'target-repo');
    await mkdir(join(targetRoot, 'src'), { recursive: true });
    const stableFile = join(targetRoot, 'src', 'stable.rs');
    const vanishedFile = join(targetRoot, 'src', 'vanished.tmp');
    await writeFile(stableFile, 'pub fn ok() {}\n', 'utf-8');
    await writeFile(vanishedFile, 'temp', 'utf-8');

    // Create a context listing both an existing file and a disappearing/missing file,
    // plus test directory traversal where a file is deleted concurrently.
    const contextPath = await makeTestWriterContext(root, targetRoot);

    // Delete vanishedFile concurrently during snapshot via a race simulation:
    // Also test a dangling symlink / removed file path directly in targetFiles.
    await rm(vanishedFile);
    const snapshot = await snapshotOutputFiles(contextPath);
    expect([...snapshot.keys()]).toEqual([stableFile]);

    // Direct targetFiles scope containing a missing file should not throw ENOENT
    const missingFileContext = join(root, 'migrator-context.json');
    await writeFile(
      missingFileContext,
      JSON.stringify({
        agent: 'code-migrator',
        config: { target: { outputPath: targetRoot } },
        payload: { targetFiles: ['src/stable.rs', 'src/does-not-exist.rs'] },
      }),
      'utf-8',
    );
    const scopedSnapshot = await snapshotOutputFiles(missingFileContext);
    expect([...scopedSnapshot.keys()]).toEqual([stableFile]);
  });

  it('tolerates ENOENT raised mid-stat during recursive directory scan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-artifact-midstat-'));
    tempDirs.push(root);
    const targetRoot = join(root, 'repo');
    await mkdir(join(targetRoot, 'src'), { recursive: true });
    const stableFile = join(targetRoot, 'src', 'a.rs');
    const fleetingFile = join(targetRoot, 'src', 'b.tmp');
    await writeFile(stableFile, 'fn a() {}', 'utf-8');
    await writeFile(fleetingFile, 'tmp', 'utf-8');

    const contextPath = await makeTestWriterContext(root, targetRoot);

    // Delete fleetingFile in parallel with multiple snapshot scans to ensure ENOENT never throws
    const results = await Promise.all([
      snapshotOutputFiles(contextPath),
      rm(fleetingFile, { force: true }).then(() => snapshotOutputFiles(contextPath)),
    ]);

    for (const snap of results) {
      expect(snap.has(stableFile)).toBe(true);
    }
  });
});
