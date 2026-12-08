import { describe, it, expect, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  proveLanguageUnwitnessedStubPreserved,
  type LanguageStubTreeReader,
} from '../../src/languages/stub-contract.js';
import { proveUnwitnessedStubPreserved } from '../../src/core/stub-contract.js';
import { TargetChangeSetManager } from '../../src/core/target-change-set.js';
import { Logger } from '../../src/logging/logger.js';
import { EpochContractScope } from '../../src/core/epoch-history.js';
import type { MigrationTask } from '../../src/agents/types.js';

interface VirtualTree {
  files: Record<string, string | { mode: string; content: string }>;
}

function createVirtualTreeReader(trees: Record<string, VirtualTree>): LanguageStubTreeReader {
  const blobs = new Map<string, string>();
  const parsed = new Map<string, Map<string, { mode: string; sha: string }>>();
  let seq = 0;

  for (const [treeOid, tree] of Object.entries(trees)) {
    const entries = new Map<string, { mode: string; sha: string }>();
    for (const [path, val] of Object.entries(tree.files)) {
      const mode = typeof val === 'string' ? '100644' : val.mode;
      const content = typeof val === 'string' ? val : val.content;
      const sha = `blob-${++seq}`;
      blobs.set(sha, content);
      entries.set(path, { mode, sha });
    }
    parsed.set(treeOid, entries);
  }

  return {
    getTreeEntries: async (treeOid: string) => parsed.get(treeOid) ?? new Map(),
    readBlobUtf8: async (blobSha: string) => blobs.get(blobSha),
  };
}

/** Realistic sqlite-to-rust multi-crate workspace fixture. */
function makeSqliteRustOriginFiles(): Record<string, string> {
  return {
    'Cargo.toml': [
      '[workspace]',
      'members = ["crates/core", "crates/engine", "crates/sqlite-capi"]',
      '',
    ].join('\n'),
    'crates/core/Cargo.toml': [
      '[package]',
      'name = "core"',
      'version = "0.1.0"',
      '',
      '[lib]',
      'name = "sqlite_core"',
      '',
    ].join('\n'),
    'crates/core/src/lib.rs': [
      'macro_rules! numeric_enum {',
      '    (',
      '        $(#[$meta:meta])*',
      '        $vis:vis enum $name:ident {',
      '            $($variant:ident = $val:expr),* $(,)?',
      '        }',
      '    ) => {',
      '        $(#[$meta])*',
      '        $vis enum $name {',
      '            $($variant = $val),*',
      '        }',
      '    };',
      '}',
      '',
      'pub mod codes;',
      'pub use codes::{DbError, ErrorCode};',
      '',
    ].join('\n'),
    'crates/core/src/codes.rs': [
      'numeric_enum! {',
      '    #[derive(Debug, Clone, Copy, PartialEq, Eq)]',
      '    pub enum ErrorCode {',
      '        Ok = 0,',
      '        Error = 1,',
      '    }',
      '}',
      '',
      '#[derive(Debug, Clone, PartialEq, Eq)]',
      'pub struct DbError {',
      '    pub code: ErrorCode,',
      '    pub message: String,',
      '}',
      '',
    ].join('\n'),
    'crates/engine/Cargo.toml': [
      '[package]',
      'name = "engine"',
      'version = "0.1.0"',
      '',
      '[dependencies]',
      'core = { path = "../core", default-features = false }',
      '',
    ].join('\n'),
    'crates/engine/src/lib.rs': [
      'macro_rules! pending {',
      '    ($name:expr) => {',
      '        unimplemented!("pending stub: {}", $name)',
      '    };',
      '}',
      '',
      'pub mod connection;',
      'pub use sqlite_core::{DbError, ErrorCode};',
      'pub type Result<T> = std::result::Result<T, DbError>;',
      '',
    ].join('\n'),
    'crates/engine/src/connection/mod.rs': [
      'pub mod init_entry;',
      '',
    ].join('\n'),
    'crates/engine/src/connection/init_entry.rs': [
      'use crate::Result;',
      '',
      'pub fn sqlite3_initialize() -> Result<()> {',
      '    pending!("sqlite3Initialize")',
      '}',
      '',
    ].join('\n'),
    'crates/sqlite-capi/Cargo.toml': [
      '[package]',
      'name = "sqlite-capi"',
      'version = "0.1.0"',
      '',
      '[dependencies]',
      'engine = { path = "../engine" }',
      '',
    ].join('\n'),
    'crates/sqlite-capi/src/lib.rs': [
      'pub fn capi_ready() -> i32 { 0 }',
      '',
    ].join('\n'),
  };
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('proveLanguageUnwitnessedStubPreserved (Rust compile-input closure)', () => {
  it('proves disjoint sibling and downstream C-ABI consumer edits (including #[no_mangle] and additive mod declarations) preserve the stub contract', async () => {
    const origin = makeSqliteRustOriginFiles();
    const candidate: Record<string, string> = {
      ...origin,
      'crates/engine/src/connection/mod.rs': [
        'pub mod init_entry;',
        'pub(crate) mod identity;',
        '',
      ].join('\n'),
      'crates/engine/src/connection/identity.rs': [
        'pub fn connection_id() -> u64 { 42 }',
        '',
      ].join('\n'),
      'crates/engine/src/lib.rs': [
        ...origin['crates/engine/src/lib.rs']!.trimEnd().split('\n'),
        'pub mod btree;',
        '',
      ].join('\n'),
      'crates/engine/src/btree.rs': 'pub struct BTree;\n',
      'crates/sqlite-capi/src/lib.rs': [
        '#[no_mangle]',
        'pub extern "C" fn sqlite3_initialize() -> i32 {',
        '    if engine::connection::init_entry::sqlite3_initialize().is_ok() { 0 } else { 1 }',
        '}',
        '',
        '#[export_name = "sqlite3_libversion_number"]',
        'pub extern "C" fn libversion_number() -> i32 { 3045000 }',
        '',
      ].join('\n'),
    };

    const res = await proveLanguageUnwitnessedStubPreserved({
      targetLanguage: 'rust',
      stubTargetFiles: ['crates/engine/src/connection/init_entry.rs'],
      stubFacadeFiles: ['crates/engine/src/connection/mod.rs'],
      originTreeOid: 'origin',
      candidateTreeOid: 'cand',
      semanticProductionChanged: [
        'crates/engine/src/connection/mod.rs',
        'crates/engine/src/connection/identity.rs',
        'crates/engine/src/lib.rs',
        'crates/engine/src/btree.rs',
        'crates/sqlite-capi/src/lib.rs',
      ],
      treeReader: createVirtualTreeReader({ origin: { files: origin }, cand: { files: candidate } }),
    });

    expect(res).toEqual({ preserved: true, reason: 'rust-compile-input-disjoint' });
  });

  it('supports workspace-inherited dependencies and renamed path dependencies', async () => {
    const origin: Record<string, string> = {
      'Cargo.toml': [
        '[workspace]',
        'members = ["crates/core", "crates/engine"]',
        '[workspace.dependencies]',
        'my_core = { package = "core", path = "crates/core" }',
        'libc = "0.2"',
        '',
      ].join('\n'),
      'crates/core/Cargo.toml': '[package]\nname = "core"\n[lib]\nname = "sqlite_core"\n',
      'crates/core/src/lib.rs': 'pub struct Token(pub u32);\n',
      'crates/engine/Cargo.toml': [
        '[package]',
        'name = "engine"',
        '[dependencies]',
        'my_core = { workspace = true }',
        'libc = { workspace = true }',
        '',
      ].join('\n'),
      'crates/engine/src/lib.rs': 'pub mod stub;\npub mod other;\n',
      'crates/engine/src/stub.rs': [
        'use my_core::Token;',
        'use libc::c_int;',
        'pub fn parse(_x: c_int) -> Token { unimplemented!() }',
        '',
      ].join('\n'),
      'crates/engine/src/other.rs': 'pub fn unrelated() -> i32 { 1 }\n',
    };

    // Disjoint edit in other.rs succeeds
    const okCand = { ...origin, 'crates/engine/src/other.rs': 'pub fn unrelated() -> i32 { 2 }\n' };
    expect((await proveLanguageUnwitnessedStubPreserved({
      targetLanguage: 'rust',
      stubTargetFiles: ['crates/engine/src/stub.rs'],
      originTreeOid: 'origin',
      candidateTreeOid: 'ok',
      semanticProductionChanged: ['crates/engine/src/other.rs'],
      treeReader: createVirtualTreeReader({ origin: { files: origin }, ok: { files: okCand } }),
    })).preserved).toBe(true);

    // Edit to crates/core/src/lib.rs (defining Token imported via renamed my_core) fails closed
    const badCand = { ...origin, 'crates/core/src/lib.rs': 'pub struct Token(pub u64);\n' };
    expect((await proveLanguageUnwitnessedStubPreserved({
      targetLanguage: 'rust',
      stubTargetFiles: ['crates/engine/src/stub.rs'],
      originTreeOid: 'origin',
      candidateTreeOid: 'bad',
      semanticProductionChanged: ['crates/core/src/lib.rs'],
      treeReader: createVirtualTreeReader({ origin: { files: origin }, bad: { files: badCand } }),
    })).preserved).toBe(false);
  });

  it('rejects edits to the stub file itself or any transitive compile input (codes.rs, engine/lib.rs Result or pending!, core/lib.rs numeric_enum!)', async () => {
    const origin = makeSqliteRustOriginFiles();

    const cases: Array<{ name: string; file: string; nextContent: string }> = [
      {
        name: 'modifying stub init_entry.rs',
        file: 'crates/engine/src/connection/init_entry.rs',
        nextContent: 'use crate::Result;\npub fn sqlite3_initialize() -> Result<i32> { pending!("x") }\n',
      },
      {
        name: 'modifying transitive type crates/core/src/codes.rs (DbError)',
        file: 'crates/core/src/codes.rs',
        nextContent: origin['crates/core/src/codes.rs']!.replace('pub message: String,', 'pub message: &' + "'static str,"),
      },
      {
        name: 'modifying crates/engine/src/lib.rs Result alias',
        file: 'crates/engine/src/lib.rs',
        nextContent: origin['crates/engine/src/lib.rs']!.replace('Result<T, DbError>', 'Result<T, ErrorCode>'),
      },
      {
        name: 'modifying crates/engine/src/lib.rs pending! macro',
        file: 'crates/engine/src/lib.rs',
        nextContent: origin['crates/engine/src/lib.rs']!.replace('pending stub:', 'stub:'),
      },
      {
        name: 'modifying crates/core/src/lib.rs numeric_enum! macro',
        file: 'crates/core/src/lib.rs',
        nextContent: origin['crates/core/src/lib.rs']!.replace('$($variant = $val),*', '$($variant = $val as isize),*'),
      },
    ];

    for (const tc of cases) {
      const cand = { ...origin, [tc.file]: tc.nextContent };
      const res = await proveLanguageUnwitnessedStubPreserved({
        targetLanguage: 'rust',
        stubTargetFiles: ['crates/engine/src/connection/init_entry.rs'],
        stubFacadeFiles: ['crates/engine/src/connection/mod.rs'],
        originTreeOid: 'origin',
        candidateTreeOid: 'cand',
        semanticProductionChanged: [tc.file],
        treeReader: createVirtualTreeReader({ origin: { files: origin }, cand: { files: cand } }),
      });
      expect(res.preserved, tc.name).toBe(false);
    }
  });

  it('rejects Cargo.toml, build.rs, non-Rust assets, proc-macro crates, and forbidden global attributes', async () => {
    const origin: Record<string, string> = {
      ...makeSqliteRustOriginFiles(),
      'crates/macros/Cargo.toml': '[package]\nname = "macros"\n[lib]\nproc-macro = true\n',
      'crates/macros/src/lib.rs': 'pub fn helper() {}\n',
    };

    const cases: Array<{ name: string; file: string; content: string }> = [
      {
        name: 'Cargo.toml edit',
        file: 'crates/engine/Cargo.toml',
        content: origin['crates/engine/Cargo.toml']! + '# comment\n',
      },
      {
        name: 'build.rs edit',
        file: 'crates/engine/build.rs',
        content: 'fn main() {}\n',
      },
      {
        name: 'non-Rust asset edit',
        file: 'crates/engine/src/schema.sql',
        content: 'CREATE TABLE t(x INT);\n',
      },
      {
        name: 'proc-macro crate edit',
        file: 'crates/macros/src/lib.rs',
        content: 'pub fn helper() { let _ = 1; }\n',
      },
      {
        name: '#[macro_export] added in sibling file',
        file: 'crates/engine/src/connection/sibling.rs',
        content: '#[macro_export]\nmacro_rules! hijack { () => {}; }\n',
      },
      {
        name: '#[macro_use] added in sibling file',
        file: 'crates/engine/src/connection/sibling.rs',
        content: '#[macro_use]\nmod inner;\n',
      },
      {
        name: '#[path = ...] added in sibling file',
        file: 'crates/engine/src/connection/sibling.rs',
        content: '#[path = "init_entry.rs"]\nmod alias;\n',
      },
      {
        name: '#[proc_macro] added in sibling file',
        file: 'crates/engine/src/connection/sibling.rs',
        content: '#[proc_macro]\npub fn derive_x() {}\n',
      },
      {
        name: '#[cfg_attr(..., macro_export)] hidden in sibling file',
        file: 'crates/engine/src/connection/sibling.rs',
        content: '#[cfg_attr(all(), macro_export)]\nmacro_rules! m { () => {}; }\n',
      },
    ];

    for (const tc of cases) {
      const cand = { ...origin, [tc.file]: tc.content };
      const res = await proveLanguageUnwitnessedStubPreserved({
        targetLanguage: 'rust',
        stubTargetFiles: ['crates/engine/src/connection/init_entry.rs'],
        stubFacadeFiles: ['crates/engine/src/connection/mod.rs'],
        originTreeOid: 'origin',
        candidateTreeOid: 'cand',
        semanticProductionChanged: [tc.file],
        treeReader: createVirtualTreeReader({ origin: { files: origin }, cand: { files: cand } }),
      });
      expect(res.preserved, tc.name).toBe(false);
    }
  });

  it('rejects non-additive barrel edits, visibility changes, identifier shadowing, and associated-type impl injection', async () => {
    const origin = makeSqliteRustOriginFiles();

    const cases: Array<{ name: string; file: string; content: string }> = [
      {
        name: 'changing mod init_entry visibility in ancestor mod.rs',
        file: 'crates/engine/src/connection/mod.rs',
        content: 'pub(crate) mod init_entry;\n',
      },
      {
        name: 'adding pub use in ancestor mod.rs',
        file: 'crates/engine/src/connection/mod.rs',
        content: 'pub mod init_entry;\npub use crate::DbError;\n',
      },
      {
        name: 'adding #[cfg(...)] mod extra; in ancestor mod.rs',
        file: 'crates/engine/src/connection/mod.rs',
        content: 'pub mod init_entry;\n#[cfg(feature = "x")]\npub mod extra;\n',
      },
      {
        name: 'shadowing referenced identifier Result in ancestor mod.rs',
        file: 'crates/engine/src/connection/mod.rs',
        content: 'pub mod init_entry;\npub mod Result;\n',
      },
      {
        name: 'adding associated-type impl for referenced DbError in unrelated file',
        file: 'crates/engine/src/unrelated.rs',
        content: 'pub trait Marker { type Output; }\nimpl Marker for crate::DbError { type Output = u32; }\n',
      },
    ];

    for (const tc of cases) {
      const cand = { ...origin, [tc.file]: tc.content };
      const res = await proveLanguageUnwitnessedStubPreserved({
        targetLanguage: 'rust',
        stubTargetFiles: ['crates/engine/src/connection/init_entry.rs'],
        stubFacadeFiles: ['crates/engine/src/connection/mod.rs'],
        originTreeOid: 'origin',
        candidateTreeOid: 'cand',
        semanticProductionChanged: [tc.file],
        treeReader: createVirtualTreeReader({ origin: { files: origin }, cand: { files: cand } }),
      });
      expect(res.preserved, tc.name).toBe(false);
    }
  });

  it('fails closed on glob imports, unresolved macros, include! macros, associated-type projections in stub, and unsupported languages', async () => {
    const base = makeSqliteRustOriginFiles();

    // 1. Glob import in stub
    const withGlob = {
      ...base,
      'crates/engine/src/connection/init_entry.rs': 'use crate::*;\npub fn sqlite3_initialize() -> Result<()> { unimplemented!() }\n',
    };
    expect((await proveLanguageUnwitnessedStubPreserved({
      targetLanguage: 'rust',
      stubTargetFiles: ['crates/engine/src/connection/init_entry.rs'],
      originTreeOid: 'origin',
      candidateTreeOid: 'cand',
      semanticProductionChanged: ['crates/sqlite-capi/src/lib.rs'],
      treeReader: createVirtualTreeReader({
        origin: { files: withGlob },
        cand: { files: { ...withGlob, 'crates/sqlite-capi/src/lib.rs': 'pub fn x() -> i32 { 1 }\n' } },
      }),
    })).preserved).toBe(false);

    // 2. Unresolved macro in stub
    const withUnknownMacro = {
      ...base,
      'crates/engine/src/connection/init_entry.rs': 'use crate::Result;\npub fn sqlite3_initialize() -> Result<()> { mystery_macro!() }\n',
    };
    expect((await proveLanguageUnwitnessedStubPreserved({
      targetLanguage: 'rust',
      stubTargetFiles: ['crates/engine/src/connection/init_entry.rs'],
      originTreeOid: 'origin',
      candidateTreeOid: 'cand',
      semanticProductionChanged: ['crates/sqlite-capi/src/lib.rs'],
      treeReader: createVirtualTreeReader({
        origin: { files: withUnknownMacro },
        cand: { files: { ...withUnknownMacro, 'crates/sqlite-capi/src/lib.rs': 'pub fn x() -> i32 { 1 }\n' } },
      }),
    })).preserved).toBe(false);

    // 3. include_str! in stub
    const withInclude = {
      ...base,
      'crates/engine/src/connection/init_entry.rs': 'pub const S: &str = include_str!("data.txt");\n',
    };
    expect((await proveLanguageUnwitnessedStubPreserved({
      targetLanguage: 'rust',
      stubTargetFiles: ['crates/engine/src/connection/init_entry.rs'],
      originTreeOid: 'origin',
      candidateTreeOid: 'cand',
      semanticProductionChanged: ['crates/sqlite-capi/src/lib.rs'],
      treeReader: createVirtualTreeReader({
        origin: { files: withInclude },
        cand: { files: { ...withInclude, 'crates/sqlite-capi/src/lib.rs': 'pub fn x() -> i32 { 1 }\n' } },
      }),
    })).preserved).toBe(false);

    // 4. Associated-type projection `<T as Trait>::Item` in stub target file
    const withProjection = {
      ...base,
      'crates/engine/src/connection/init_entry.rs': 'pub fn f<T: Iterator>() -> <T as Iterator>::Item { unimplemented!() }\n',
    };
    expect((await proveLanguageUnwitnessedStubPreserved({
      targetLanguage: 'rust',
      stubTargetFiles: ['crates/engine/src/connection/init_entry.rs'],
      originTreeOid: 'origin',
      candidateTreeOid: 'cand',
      semanticProductionChanged: ['crates/sqlite-capi/src/lib.rs'],
      treeReader: createVirtualTreeReader({
        origin: { files: withProjection },
        cand: { files: { ...withProjection, 'crates/sqlite-capi/src/lib.rs': 'pub fn x() -> i32 { 1 }\n' } },
      }),
    })).preserved).toBe(false);

    // 5. Unsupported language (TypeScript)
    const tsRes = await proveLanguageUnwitnessedStubPreserved({
      targetLanguage: 'typescript',
      stubTargetFiles: ['src/api.ts'],
      originTreeOid: 'origin',
      candidateTreeOid: 'cand',
      semanticProductionChanged: ['src/types.ts'],
      treeReader: createVirtualTreeReader({
        origin: { files: { 'src/api.ts': 'export const a = 1;\n', 'src/types.ts': 'export type T = string;\n' } },
        cand: { files: { 'src/api.ts': 'export const a = 1;\n', 'src/types.ts': 'export type T = number;\n' } },
      }),
    });
    expect(tsRes).toEqual({ preserved: false, reason: 'unsupported-language' });
  });
});

describe('proveUnwitnessedStubPreserved (core wrapper with TargetChangeSetManager)', () => {
  async function createShadowFixture(initialFiles: Record<string, string>) {
    const base = join(process.cwd(), '.vitest-fixtures');
    await mkdir(base, { recursive: true });
    const dir = await mkdtemp(join(base, 'stub-contract-'));
    tempDirs.push(dir);
    const targetDir = join(dir, 'target');
    const stateDir = join(dir, 'state');
    await mkdir(targetDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    for (const [rel, content] of Object.entries(initialFiles)) {
      const full = join(targetDir, rel);
      await mkdir(join(full, '..'), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
    const logger = new Logger({ logDir: join(stateDir, 'logs'), level: 'error', console: false });
    const targetChanges = new TargetChangeSetManager(targetDir, stateDir, logger);
    const originTreeOid = await targetChanges.captureSnapshotTree();
    return { targetDir, targetChanges, originTreeOid };
  }

  it('returns non-semantic-only for benign #[allow(dead_code)], #[cfg(test)], whitespace, and unowned dedicated test files even without buildCommand', async () => {
    const origin = makeSqliteRustOriginFiles();
    const { targetDir, targetChanges, originTreeOid } = await createShadowFixture(origin);

    // Add benign #[allow(dead_code)], #[cfg(test)], whitespace, and an unowned Cargo integration test
    await writeFile(
      join(targetDir, 'crates/engine/src/connection/init_entry.rs'),
      [
        'use crate::Result;',
        '',
        '#[allow(dead_code, reason = "wired in epoch 2")]',
        'pub fn sqlite3_initialize() -> Result<()> {',
        '    pending!("sqlite3Initialize")',
        '}',
        '',
        '#[cfg(test)]',
        'mod tests {',
        '    #[test]',
        '    fn smoke() {}',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    await mkdir(join(targetDir, 'crates/engine/tests'), { recursive: true });
    await writeFile(join(targetDir, 'crates/engine/tests/token_contract.rs'), '#[test]\nfn ok() {}\n', 'utf8');

    const candidateTreeOid = await targetChanges.captureSnapshotTree();
    const task: MigrationTask = {
      id: 'task-4-0',
      name: '[stubs] sqlite3Initialize',
      sourceFiles: ['src/main.c'],
      targetFiles: ['crates/engine/src/connection/init_entry.rs'],
      facadeFiles: ['crates/engine/src/connection/mod.rs'],
      knowledgeBaseRef: 'kb/ref.md',
      dependencies: [],
      complexity: 'simple',
      description: 'stub',
      acceptanceCriteria: [],
      parityChecks: [],
    };
    const scope = new EpochContractScope([task], targetDir);

    const res = await proveUnwitnessedStubPreserved({
      task,
      originTreeOid,
      candidateTreeOid,
      targetRoot: targetDir,
      targetLanguage: 'rust',
      hasBuildCommand: false,
      requireBuildCommand: true,
      targetChanges,
      scope,
    });
    expect(res).toEqual({ preserved: true, reason: 'non-semantic-only' });
  });

  it('requires buildCommand when semantic production changes exist and proves compile-input-disjoint when configured', async () => {
    const origin = makeSqliteRustOriginFiles();
    const { targetDir, targetChanges, originTreeOid } = await createShadowFixture(origin);

    await writeFile(join(targetDir, 'crates/engine/src/connection/mod.rs'), 'pub mod init_entry;\npub mod identity;\n', 'utf8');
    await writeFile(join(targetDir, 'crates/engine/src/connection/identity.rs'), 'pub fn id() -> u32 { 1 }\n', 'utf8');
    const candidateTreeOid = await targetChanges.captureSnapshotTree();

    const task: MigrationTask = {
      id: 'task-4-0',
      name: '[stubs] sqlite3Initialize',
      sourceFiles: ['src/main.c'],
      targetFiles: ['crates/engine/src/connection/init_entry.rs'],
      facadeFiles: ['crates/engine/src/connection/mod.rs'],
      knowledgeBaseRef: 'kb/ref.md',
      dependencies: [],
      complexity: 'simple',
      description: 'stub',
      acceptanceCriteria: [],
      parityChecks: [],
    };

    // Without buildCommand -> fails closed
    expect(await proveUnwitnessedStubPreserved({
      task,
      originTreeOid,
      candidateTreeOid,
      targetRoot: targetDir,
      targetLanguage: 'rust',
      hasBuildCommand: false,
      requireBuildCommand: true,
      targetChanges,
    })).toEqual({ preserved: false, reason: 'unproven' });

    // With buildCommand -> proven compile-input-disjoint
    expect(await proveUnwitnessedStubPreserved({
      task,
      originTreeOid,
      candidateTreeOid,
      targetRoot: targetDir,
      targetLanguage: 'rust',
      hasBuildCommand: true,
      requireBuildCommand: true,
      targetChanges,
    })).toEqual({ preserved: true, reason: 'compile-input-disjoint' });

    // Escaping targetFiles path -> fails closed
    expect(await proveUnwitnessedStubPreserved({
      task: { ...task, targetFiles: ['../outside.rs'] },
      originTreeOid,
      candidateTreeOid,
      targetRoot: targetDir,
      targetLanguage: 'rust',
      hasBuildCommand: true,
      requireBuildCommand: true,
      targetChanges,
    })).toEqual({ preserved: false, reason: 'unproven' });
  });
});
