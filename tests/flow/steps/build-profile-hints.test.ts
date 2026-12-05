import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, presentationLineToStorage, type Database } from '@jafreck/lore';
import {
  MAX_BUILD_PROFILE_HINTS_BYTES,
  MAX_BUILD_PROFILE_HINT_ENTRIES,
  collectBuildProfileHints,
  extractBuildProfileIdentifiers,
  normalizeDefineIdentifier,
} from '../../../src/flow/steps/build-profile-hints.js';
import { taskScopePayload } from '../../../src/flow/steps/parity-helpers.js';
import { TaskScopeSchema } from '../../../src/agents/scenarios/common.js';
import { AGENT_CONTEXT_SCHEMAS } from '../../../src/agents/registry.js';
import { ContextBuilder } from '../../../src/agents/context-builder.js';
import { createMockLauncher, setupFlowTest, makeTask, type FlowTestEnv } from '../../helpers/flow-mocks.js';

function createTestLoreDb(dbPath: string): Database.Database {
  const db = openDb(dbPath);
  db.prepare(
    `INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('', 0)`,
  ).run();
  return db;
}

function insertFile(db: Database.Database, path: string, language = 'generic'): number {
  return Number(
    db.prepare('INSERT INTO files (path, language) VALUES (?, ?)').run(path, language).lastInsertRowid,
  );
}

function insertSymbol(
  db: Database.Database,
  fileId: number,
  name: string,
  kind: string,
  startLine: number,
  endLine: number,
): number {
  return Number(
    db.prepare(
      'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
    ).run(
      fileId,
      name,
      kind,
      presentationLineToStorage(startLine),
      presentationLineToStorage(endLine),
    ).lastInsertRowid,
  );
}

describe('build-profile-hints', () => {
  let tempDir: string;
  let env: FlowTestEnv | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-bph-'));
  });

  afterEach(async () => {
    if (env) {
      await env.cleanup();
      env = undefined;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  it('normalizes define assignments and deduplicates non-generic profile identifiers', () => {
    expect(normalizeDefineIdentifier('FOO=1')).toBe('FOO');
    expect(normalizeDefineIdentifier('  BAR_FLAG = "enabled" ')).toBe('BAR_FLAG');
    expect(normalizeDefineIdentifier('FUNC_FLAG(x)=x')).toBe('FUNC_FLAG');
    expect(normalizeDefineIdentifier('   ')).toBeUndefined();

    const extracted = extractBuildProfileIdentifiers([
      { name: 'release', defines: ['ENABLE_MT=1', 'LEGACY_LEVEL=5'] },
      { name: 'default-release', defines: ['ENABLE_MT=0'] },
      { name: 'streaming-codec', defines: [] },
    ]);

    // Generic profile names ('release', 'default-release') are skipped; defines and non-generic profile names are kept
    expect(extracted.map(e => e.identifier)).toEqual([
      'ENABLE_MT',
      'LEGACY_LEVEL',
      'streaming-codec',
    ]);
    const mt = extracted.find(e => e.identifier === 'ENABLE_MT')!;
    expect(mt.fromDefine).toBe(true);
    expect(mt.profiles).toEqual(['default-release', 'release']);
    expect(mt.defines).toEqual(['ENABLE_MT=0', 'ENABLE_MT=1']);

    const streaming = extracted.find(e => e.identifier === 'streaming-codec')!;
    expect(streaming.fromDefine).toBe(false);
    expect(streaming.profiles).toEqual(['streaming-codec']);
    expect(streaming.defines).toEqual([]);
  });

  it('deterministically queries Lore SQLite for matching symbols scoped strictly to task.sourceFiles', () => {
    const dbPath = join(tempDir, 'kb.db');
    const sourceRoot = join(tempDir, 'repo');
    const db = createTestLoreDb(dbPath);

    const fInScope = insertFile(db, 'lib/engine.src');
    const fOutOfScope = insertFile(db, 'lib/other.src');

    // In-scope matching symbols (exact + identifier token match + camelCase token match)
    insertSymbol(db, fInScope, 'FEATURE_MT', 'constant', 12, 12);
    insertSymbol(db, fInScope, 'USE_FEATURE_MT_POOL', 'function', 30, 55);
    insertSymbol(db, fInScope, 'fastPathDispatch', 'function', 60, 80);
    // In-scope non-matching symbols (substring 'breakfast' must NOT match 'FAST', unrelated symbol must NOT match)
    insertSymbol(db, fInScope, 'breakfast_timer', 'function', 90, 95);
    insertSymbol(db, fInScope, 'compute_checksum', 'function', 100, 120);
    // Out-of-scope matching symbol in another file MUST be excluded
    insertSymbol(db, fOutOfScope, 'FEATURE_MT', 'constant', 5, 5);
    insertSymbol(db, fOutOfScope, 'FAST_PATH', 'constant', 8, 8);
    db.close();

    const hints = collectBuildProfileHints({
      buildProfiles: [
        { name: 'scalar-default', defines: ['FEATURE_MT=1', 'FAST_PATH=0'] },
        { name: 'parallel', defines: ['FEATURE_MT=2'] },
      ],
      kbDbPath: dbPath,
      sourceFiles: [join(sourceRoot, 'lib/engine.src')],
      sourceRoot,
    });

    expect(hints).toBeDefined();
    expect(hints!.truncated).toBe(false);
    expect(hints!.totalMatches).toBe(3);
    expect(hints!.matches).toEqual([
      {
        name: 'FEATURE_MT',
        kind: 'constant',
        file: 'lib/engine.src',
        startLine: 12,
        endLine: 12,
        profiles: ['parallel', 'scalar-default'],
        defines: ['FEATURE_MT=1', 'FEATURE_MT=2'],
      },
      {
        name: 'USE_FEATURE_MT_POOL',
        kind: 'function',
        file: 'lib/engine.src',
        startLine: 30,
        endLine: 55,
        profiles: ['parallel', 'scalar-default'],
        defines: ['FEATURE_MT=1', 'FEATURE_MT=2'],
      },
      {
        name: 'fastPathDispatch',
        kind: 'function',
        file: 'lib/engine.src',
        startLine: 60,
        endLine: 80,
        profiles: ['scalar-default'],
        defines: ['FAST_PATH=0'],
      },
    ]);
  });

  it('gracefully omits hints when buildProfiles is empty/absent, DB is missing/corrupt, or zero symbols match', async () => {
    const dbPath = join(tempDir, 'kb.db');
    const db = createTestLoreDb(dbPath);
    const f1 = insertFile(db, 'src/service.src');
    insertSymbol(db, f1, 'process_order', 'function', 1, 25);
    insertSymbol(db, f1, 'validate_payload', 'function', 27, 40);
    db.close();

    // Absent buildProfiles
    expect(collectBuildProfileHints({
      buildProfiles: undefined,
      kbDbPath: dbPath,
      sourceFiles: ['src/service.src'],
    })).toBeUndefined();

    // Empty buildProfiles
    expect(collectBuildProfileHints({
      buildProfiles: [],
      kbDbPath: dbPath,
      sourceFiles: ['src/service.src'],
    })).toBeUndefined();

    // Missing SQLite DB
    expect(collectBuildProfileHints({
      buildProfiles: [{ name: 'release', defines: ['ENABLE_CACHE=1'] }],
      kbDbPath: join(tempDir, 'does-not-exist.db'),
      sourceFiles: ['src/service.src'],
    })).toBeUndefined();

    // Corrupt / non-SQLite DB file
    const corruptPath = join(tempDir, 'corrupt.db');
    await writeFile(corruptPath, 'not a valid sqlite database');
    expect(collectBuildProfileHints({
      buildProfiles: [{ name: 'release', defines: ['ENABLE_CACHE=1'] }],
      kbDbPath: corruptPath,
      sourceFiles: ['src/service.src'],
    })).toBeUndefined();

    // Zero matching symbols (e.g., language without compile-time directive symbols)
    expect(collectBuildProfileHints({
      buildProfiles: [{ name: 'release', defines: ['ENABLE_CACHE=1', 'STRICT_MODE=1'] }],
      kbDbPath: dbPath,
      sourceFiles: ['src/service.src'],
    })).toBeUndefined();
  });

  it('enforces strict maxEntries and maxBytes truncation bounds deterministically', () => {
    const dbPath = join(tempDir, 'bounded.db');
    const db = createTestLoreDb(dbPath);
    const f1 = insertFile(db, 'src/flags.src');
    for (let i = 1; i <= 40; i++) {
      insertSymbol(db, f1, `FEATURE_ALPHA_HANDLER_${String(i).padStart(2, '0')}`, 'function', i * 10, i * 10 + 5);
    }
    db.close();

    const profiles = [{ name: 'custom-profile', defines: ['FEATURE_ALPHA=1'] }];

    // Default caps apply (<= MAX_BUILD_PROFILE_HINT_ENTRIES and <= MAX_BUILD_PROFILE_HINTS_BYTES)
    const defaultBounded = collectBuildProfileHints({
      buildProfiles: profiles,
      kbDbPath: dbPath,
      sourceFiles: ['src/flags.src'],
    });
    expect(defaultBounded).toBeDefined();
    expect(defaultBounded!.totalMatches).toBe(40);
    expect(defaultBounded!.truncated).toBe(true);
    expect(defaultBounded!.matches.length).toBeLessThanOrEqual(MAX_BUILD_PROFILE_HINT_ENTRIES);
    expect(Buffer.byteLength(JSON.stringify(defaultBounded), 'utf-8')).toBeLessThanOrEqual(MAX_BUILD_PROFILE_HINTS_BYTES);

    // Explicit maxEntries bound
    const entryBounded = collectBuildProfileHints({
      buildProfiles: profiles,
      kbDbPath: dbPath,
      sourceFiles: ['src/flags.src'],
      maxEntries: 3,
      maxBytes: 10_000,
    });
    expect(entryBounded).toBeDefined();
    expect(entryBounded!.matches).toHaveLength(3);
    expect(entryBounded!.totalMatches).toBe(40);
    expect(entryBounded!.truncated).toBe(true);
    expect(entryBounded!.matches.map(m => m.name)).toEqual([
      'FEATURE_ALPHA_HANDLER_01',
      'FEATURE_ALPHA_HANDLER_02',
      'FEATURE_ALPHA_HANDLER_03',
    ]);

    // Explicit tight maxBytes bound
    const tightMaxBytes = 420;
    const byteBounded = collectBuildProfileHints({
      buildProfiles: profiles,
      kbDbPath: dbPath,
      sourceFiles: ['src/flags.src'],
      maxEntries: 40,
      maxBytes: tightMaxBytes,
    });
    expect(byteBounded).toBeDefined();
    expect(byteBounded!.truncated).toBe(true);
    expect(byteBounded!.totalMatches).toBe(40);
    expect(byteBounded!.matches.length).toBeGreaterThan(0);
    expect(byteBounded!.matches.length).toBeLessThan(40);
    expect(Buffer.byteLength(JSON.stringify(byteBounded), 'utf-8')).toBeLessThanOrEqual(tightMaxBytes);
  });

  it('wires buildProfileHints into taskScopePayload for both code-migrator and parity-verifier contexts', async () => {
    env = await setupFlowTest(createMockLauncher(), {
      source: {
        buildProfiles: [
          { name: 'default-profile', defines: ['ENABLE_LEGACY=1'] },
        ],
      },
    });

    const db = createTestLoreDb(env.ctx.paths.kbDbFile);
    const f1 = insertFile(db, 'src/codec.src');
    insertSymbol(db, f1, 'ENABLE_LEGACY', 'constant', 7, 7);
    insertSymbol(db, f1, 'decode_frame', 'function', 15, 50);
    db.close();

    const task = {
      ...makeTask('task-codec'),
      sourceFiles: [join(env.ctx.config.source.path, 'src/codec.src')],
      targetFiles: ['src/codec.target'],
    };

    const payload = taskScopePayload(task, env.ctx.config.source.path, env.ctx);
    const taskScope = payload.taskScope as Record<string, unknown>;
    expect(TaskScopeSchema.safeParse(taskScope).success).toBe(true);
    expect(taskScope.buildProfileHints).toEqual({
      matches: [
        {
          name: 'ENABLE_LEGACY',
          kind: 'constant',
          file: 'src/codec.src',
          startLine: 7,
          endLine: 7,
          profiles: ['default-profile'],
          defines: ['ENABLE_LEGACY=1'],
        },
      ],
      totalMatches: 1,
      truncated: false,
    });

    // Both code-migrator and parity-verifier contexts accept taskScope.buildProfileHints cleanly
    const builder = new ContextBuilder(env.ctx.config, env.ctx.paths.root, env.ctx.paths);
    for (const agent of ['code-migrator', 'parity-verifier'] as const) {
      const built = await builder.buildContext(agent, 4, task.id, {
        sourceFiles: task.sourceFiles,
        targetFiles: task.targetFiles,
        ...payload,
      });
      const builtContext = JSON.parse(await readFile(built.contextPath, 'utf-8')) as {
        payload?: { taskScope?: { buildProfileHints?: unknown } };
      };
      expect(AGENT_CONTEXT_SCHEMAS[agent].safeParse(builtContext).success).toBe(true);
      expect(builtContext.payload?.taskScope?.buildProfileHints).toEqual(taskScope.buildProfileHints);
    }

    // Unmatched source file omits buildProfileHints completely
    const unmatchedTask = {
      ...makeTask('task-plain'),
      sourceFiles: [join(env.ctx.config.source.path, 'src/unrelated.src')],
      targetFiles: ['src/unrelated.target'],
    };
    const unmatchedScope = taskScopePayload(unmatchedTask, env.ctx.config.source.path, env.ctx).taskScope as Record<string, unknown>;
    expect(unmatchedScope.buildProfileHints).toBeUndefined();
    expect(Object.hasOwn(unmatchedScope, 'buildProfileHints')).toBe(false);
  });
});
