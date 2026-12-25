import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLore, openDb, walkFiles } from '@jafreck/lore';
import { afterEach, expect, it } from 'vitest';
import { releaseSource, reuseSource, sourceManifest, sourceRetrieval, validatePlan } from '../../../src/knowledge/index.ts';
import { indexerConfiguration } from '../../../src/knowledge/indexers.ts';
import { projectInputs } from '../../../src/knowledge/project.ts';
import { sourcePacks } from '../../../src/languages/index.ts';
import { applicableProfiles, canonical, schema, type Spec } from '../../../src/spec.ts';
import { plan } from '../../shared/knowledge.ts';

const created: string[] = [];
const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

async function tempDir() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'aamf-reuse-')));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  while (created.length) {
    await rm(created.pop()!, { recursive: true, force: true });
  }
});

function countLines(text: string) {
  return text.split('\n').length - Number(text.endsWith('\n'));
}

async function createBoundFixture(options: { withAsset?: boolean; executableAsset?: boolean } = {}) {
  const dir = await tempDir();
  const stateDir = join(dir, 'state');
  const outputPath = join(dir, 'output');
  await mkdir(join(dir, 'lib'), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(outputPath, { recursive: true });

  const fileA = "import { bar } from '../b';\nexport function run() { return bar(); }\n";
  const fileB = 'export function bar() { return 1; }\n';
  const assetBytes = Buffer.from([0, 254, 255]);
  await writeFile(join(dir, 'lib/a.ts'), fileA);
  await writeFile(join(dir, 'b.ts'), fileB);
  await writeFile(join(dir, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n');
  if (options.withAsset) {
    await writeFile(join(dir, 'data.bin'), assetBytes, { mode: options.executableAsset ? 0o755 : 0o644 });
  }

  const spec = schema.parse({
    projectName: 'fixture',
    source: {
      path: dir,
      language: 'ts',
      exclude: ['ignored.ts'],
      entryPoints: ['b.ts'],
      assets: options.withAsset ? [{ path: 'data.bin', kind: 'fixture', role: 'reference' }] : [],
    },
    target: { outputPath, language: 'go' },
    pipeline: { stateDir, maxLinesPerTask: 2 },
  });

  const dbPath = join(stateDir, 'lore.db');
  const recordedRoot = join(stateDir, 'source-original', 'project');
  const digestA = sha256(fileA);
  const digestB = sha256(fileB);
  const loreDb = openDb(dbPath);
  try {
    loreDb.prepare("INSERT INTO baseline_generations(branch, generation) VALUES('main', 1)").run();
    loreDb.prepare(`INSERT INTO index_runs(mode, root_dir, branch, layer, generation, started_at, status, config_json)
      VALUES('full', ?, 'main', 'baseline', 1, 1, 'completed', '{}')`).run(recordedRoot);
    const idA = Number(loreDb.prepare(`INSERT INTO files(path, branch, layer, generation, language, size_bytes, last_hash, source, indexed_at)
      VALUES(?, 'main', 'baseline', 1, 'typescript', ?, ?, 'scip', 1)`).run(join(recordedRoot, 'lib/a.ts'), fileA.length, digestA).lastInsertRowid);
    const idB = Number(loreDb.prepare(`INSERT INTO files(path, branch, layer, generation, language, size_bytes, last_hash, source, indexed_at)
      VALUES(?, 'main', 'baseline', 1, 'typescript', ?, ?, 'scip', 1)`).run(join(recordedRoot, 'b.ts'), fileB.length, digestB).lastInsertRowid);
    const symA = Number(loreDb.prepare(`INSERT INTO symbols(file_id, name, kind, start_line, end_line, layer, generation)
      VALUES(?, 'run', 'function', 1, 1, 'baseline', 1)`).run(idA).lastInsertRowid);
    const symB = Number(loreDb.prepare(`INSERT INTO symbols(file_id, name, kind, start_line, end_line, layer, generation)
      VALUES(?, 'bar', 'function', 0, 0, 'baseline', 1)`).run(idB).lastInsertRowid);
    loreDb.prepare(`INSERT INTO symbol_refs(file_id, caller_id, callee_name, callee_id, call_line, resolution_method, layer, generation)
      VALUES(?, ?, 'bar', ?, 1, 'scip_definition', 'baseline', 1)`).run(idA, symA, symB);
    loreDb.pragma('wal_checkpoint(TRUNCATE)');
    loreDb.pragma('journal_mode = DELETE');
  } finally {
    loreDb.close();
  }

  const packs = sourcePacks(spec);
  const indexer = indexerConfiguration(spec);
  const excludeGlobs = [...spec.source.exclude, 'state/**', 'output/**', ...spec.source.assets.map(a => a.path)];
  const projectExclude = [...spec.source.exclude, 'state/**', 'output/**'];
  const walker = {
    rootDir: dir,
    branch: spec.source.branch,
    includeGlobs: spec.source.include,
    excludeGlobs,
    extensions: [...new Set(packs.flatMap(pack => pack.extensions))],
  };
  const entries = await walkFiles(walker);
  const files = ['b.ts', 'lib/a.ts'];
  const languages = [...new Set(entries.map(entry => entry.language))].sort();
  const commands = [...new Set(languages.map(id => indexer.effective[id].command))];
  const indexerArgs = Object.fromEntries(languages.map(id => [id, indexer.effective[id].args]));
  const selected = {
    walker: { ...walker, rootDir: '.' },
    files,
    languages,
    indexers: commands,
    packs: packs.map(pack => pack.id),
    projectExclude,
    indexerArgs,
    explicitIndexing: false,
  };
  const project = await projectInputs(dir, files, languages, new AbortController().signal, undefined, projectExclude, {
    indexerArgs,
    explicitIndexing: false,
  });
  const lore = createLore({
    dbPath,
    workspace: { ...walker, rootDir: dir, scipScope: { languages } },
    execution: { allowSubprocessExecution: true, allowCustomIndexerCommands: false },
    indexing: {
      lsp: false,
      embeddings: false,
      history: false,
      scip: { enabled: true, indexDir: null, indexers: indexer.overrides },
      validation: { profile: 'migration-grade', thresholds: { minFiles: files.length, minSymbols: 1 } },
    },
  });
  const config = await lore.index.resolveConfiguration();
  await lore.close();

  const structure = createHash('sha256');
  structure.update(JSON.stringify([
    'b.ts',
    [[1, 1, 'function', 'bar', null]],
    [],
    [],
  ]));
  structure.update(JSON.stringify([
    'lib/a.ts',
    [[2, 2, 'function', 'run', null]],
    [{ kind: 'call', line: 2, caller: 'run', name: 'bar', to: 'b.ts' }],
    [],
  ]));

  const inputs: Record<string, string> = {
    'b.ts': digestB,
    ...(options.withAsset ? { 'data.bin': sha256(assetBytes) } : {}),
    'lib/a.ts': digestA,
  };
  const lines = { 'b.ts': countLines(fileB), 'lib/a.ts': countLines(fileA) };
  const executable = options.executableAsset ? ['data.bin'] : [];
  const manifest = canonical({
    selected,
    inputs,
    lines,
    executable,
    entryPoints: spec.source.entryPoints,
    assets: spec.source.assets.map(({ path, kind, role, targetPath }) => ({ path, kind, role, targetPath })),
    buildProfiles: spec.source.buildProfiles.map(({ name, platform, defines }) => ({ name, platform, defines })),
    profiles: applicableProfiles(spec).map(profile => profile.name),
    index: config,
    project,
    structure: structure.digest('hex'),
  });

  return {
    dir,
    stateDir,
    dbPath,
    spec: spec as Spec,
    binding: { fingerprint: sha256(manifest), manifest },
    fileA,
    fileB,
    assetBytes,
  };
}

it('reuses verified lore.db, materializes a read-only snapshot, and preserves lore.db on release', async () => {
  const { spec, stateDir, dbPath, binding, fileA, assetBytes } = await createBoundFixture({ withAsset: true });
  const signal = new AbortController().signal;
  const source = await reuseSource(spec, binding, signal);
  expect(source).not.toBeNull();
  try {
    expect(source!.fingerprint).toBe(binding.fingerprint);
    expect(source!.files).toEqual(['b.ts', 'lib/a.ts']);
    expect(sourceManifest(source!)).toBe(binding.manifest);
    expect(sourceRetrieval(source!)).toMatchObject({
      args: expect.arrayContaining(['--db', dbPath]),
      readable: expect.arrayContaining([dbPath]),
    });
    expect(JSON.parse(source!.overview).seams).toEqual([
      expect.objectContaining({ from: 'lib/a.ts', to: 'b.ts', kind: 'call', name: 'bar', lines: [2] }),
    ]);
    expect((await stat(source!.root)).mode & 0o222).toBe(0);
    expect((await stat(join(source!.root, 'lib/a.ts'))).mode & 0o222).toBe(0);
    expect(await readFile(join(source!.root, 'data.bin'))).toEqual(assetBytes);
    const [context] = JSON.parse(await source!.context(['lib/a.ts']));
    expect(context).toEqual({
      file: 'lib/a.ts',
      lines: 2,
      ranges: [{ path: 'lib/a.ts', start: 1, end: 2 }],
      text: fileA,
    });
    const validated = validatePlan(spec, source!, plan());
    expect(validated.units[0].tasks.map(task => task.id)).toEqual(['a', 'b']);
  } finally {
    await releaseSource(source!);
  }
  await expect(stat(source!.root)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(source!.context(['lib/a.ts'])).rejects.toThrow(/released/);
  expect(await readdir(stateDir)).toEqual(['lore.db']);
});

it('returns null to fall back when lore.db is missing, corrupt, or fails structure checks', async () => {
  const signal = new AbortController().signal;

  const missing = await createBoundFixture();
  await rm(missing.dbPath);
  expect(await reuseSource(missing.spec, missing.binding, signal)).toBeNull();

  const corrupt = await createBoundFixture();
  await writeFile(corrupt.dbPath, 'not a sqlite database');
  expect(await reuseSource(corrupt.spec, corrupt.binding, signal)).toBeNull();

  const tampered = await createBoundFixture();
  const db = openDb(tampered.dbPath);
  try {
    db.prepare("UPDATE files SET last_hash='wrong' WHERE path LIKE '%b.ts'").run();
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.pragma('journal_mode = DELETE');
  } finally {
    db.close();
  }
  expect(await reuseSource(tampered.spec, tampered.binding, signal)).toBeNull();

  const missingRoot = await createBoundFixture();
  const rootDb = openDb(missingRoot.dbPath);
  try {
    rootDb.prepare('DELETE FROM index_runs').run();
    rootDb.pragma('wal_checkpoint(TRUNCATE)');
    rootDb.pragma('journal_mode = DELETE');
  } finally {
    rootDb.close();
  }
  expect(await reuseSource(missingRoot.spec, missingRoot.binding, signal)).toBeNull();
  expect(await readdir(missingRoot.stateDir)).toEqual(['lore.db']);
});

it('returns null when the stored manifest cannot be parsed against the schema', async () => {
  const fixture = await createBoundFixture();
  const badJson = '{not-json';
  expect(await reuseSource(fixture.spec, { fingerprint: sha256(badJson), manifest: badJson }, new AbortController().signal))
    .toBeNull();
  const wrongShape = JSON.stringify({ unexpected: true });
  expect(await reuseSource(fixture.spec, { fingerprint: sha256(wrongShape), manifest: wrongShape }, new AbortController().signal))
    .toBeNull();
});

it('fails immediately without leaving snapshots when bound source, assets, mode, project inputs, or manifest drift', async () => {
  const signal = new AbortController().signal;

  const badDigest = await createBoundFixture();
  await expect(reuseSource(badDigest.spec, { ...badDigest.binding, fingerprint: '0'.repeat(64) }, signal))
    .rejects.toThrow(/Invalid source manifest/);

  const changedFile = await createBoundFixture();
  await writeFile(join(changedFile.dir, 'b.ts'), 'export function bar() { return 2; }\n');
  await expect(reuseSource(changedFile.spec, changedFile.binding, signal)).rejects.toThrow(/Source identity changed/);
  expect(await readdir(changedFile.stateDir)).toEqual(['lore.db']);

  const changedAsset = await createBoundFixture({ withAsset: true });
  await writeFile(join(changedAsset.dir, 'data.bin'), Buffer.from([1, 2, 3]));
  await expect(reuseSource(changedAsset.spec, changedAsset.binding, signal)).rejects.toThrow(/Source identity changed/);
  expect(await readdir(changedAsset.stateDir)).toEqual(['lore.db']);

  const changedMode = await createBoundFixture({ withAsset: true, executableAsset: true });
  await chmod(join(changedMode.dir, 'data.bin'), 0o644);
  await expect(reuseSource(changedMode.spec, changedMode.binding, signal)).rejects.toThrow(/Source identity changed/);
  expect(await readdir(changedMode.stateDir)).toEqual(['lore.db']);

  const changedProject = await createBoundFixture();
  await writeFile(join(changedProject.dir, 'tsconfig.json'), '{"compilerOptions":{"strict":false}}\n');
  await expect(reuseSource(changedProject.spec, changedProject.binding, signal)).rejects.toThrow(/Source identity changed/);
  expect(await readdir(changedProject.stateDir)).toEqual(['lore.db']);

  const changedEntry = await createBoundFixture();
  const updatedSpec = { ...changedEntry.spec, source: { ...changedEntry.spec.source, entryPoints: ['lib/a.ts'] } };
  await expect(reuseSource(updatedSpec, changedEntry.binding, signal)).rejects.toThrow(/Source identity changed/);
  expect(await readdir(changedEntry.stateDir)).toEqual(['lore.db']);
});
