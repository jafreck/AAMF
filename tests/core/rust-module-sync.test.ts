import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { link, mkdtemp, rm, mkdir, symlink, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncRustModuleTree, syncTransactionAddedTargetModules } from '../../src/core/rust-module-sync.js';
import { fileExists } from '../../src/util/fs.js';

describe('syncRustModuleTree', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-rust-mod-sync-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('does not wire declarations into an aliased file outside the selected crate', async () => {
    const crate = join(tempDir, 'crate'), src = join(crate, 'src'), other = join(tempDir, 'notes'), root = join(src, 'lib.rs');
    await mkdir(src, { recursive: true });
    await writeFile(join(crate, 'Cargo.toml'), '');
    await writeFile(join(src, 'module.rs'), '');
    await writeFile(other, 'keep');
    for (const alias of [symlink, link]) {
      await alias(other, root);
      await expect(syncRustModuleTree(crate)).rejects.toThrow(/outside|Unsafe/);
      expect(await readFile(other, 'utf8')).toBe('keep');
      await rm(root);
    }
  });

  it('wires nested modules across a multi-crate workspace and is idempotent', async () => {
    const commonCrate = join(tempDir, 'crates', 'zstd-common');
    await mkdir(join(commonCrate, 'src', 'lib', 'common'), { recursive: true });
    await writeFile(join(tempDir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/zstd-common"]\n');
    await writeFile(join(commonCrate, 'Cargo.toml'), '[package]\nname = "zstd-common"\nversion = "0.1.0"\nedition = "2021"\n');
    await writeFile(join(commonCrate, 'src', 'lib.rs'), '//! Common crate\n');
    await writeFile(join(commonCrate, 'src', 'lib', 'common', 'bits.rs'), 'pub fn clz(x: u32) -> u32 { x.leading_zeros() }\n');
    await writeFile(join(commonCrate, 'src', 'lib', 'common', 'mem.rs'), 'pub fn read_u32(b: &[u8]) -> u32 { u32::from_le_bytes([b[0], b[1], b[2], b[3]]) }\n');

    const first = await syncRustModuleTree(tempDir);
    expect(first.cratesScanned).toBe(1);
    expect(first.declarationsAdded).toBe(4); // lib, common, bits, mem

    expect(await readFile(join(commonCrate, 'src', 'lib.rs'), 'utf-8')).toBe(
      '//! Common crate\n#[path = "lib/mod.rs"]\npub mod lib;\n',
    );
    expect(await readFile(join(commonCrate, 'src', 'lib', 'mod.rs'), 'utf-8')).toBe('pub mod common;\n');
    expect(await readFile(join(commonCrate, 'src', 'lib', 'common', 'mod.rs'), 'utf-8')).toBe('pub mod bits;\npub mod mem;\n');

    // Second run is a no-op
    const second = await syncRustModuleTree(tempDir);
    expect(second.declarationsAdded).toBe(0);
    expect(second.filesUpdated).toEqual([]);
  });

  it('preserves existing module declarations, ignores comments, and avoids Rust 2018 E0761 conflicts', async () => {
    await mkdir(join(tempDir, 'src', 'codec'), { recursive: true });
    await writeFile(join(tempDir, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n');
    await writeFile(
      join(tempDir, 'src', 'lib.rs'),
      '// pub mod bits;\npub(crate) mod codec;\n',
    );
    await writeFile(join(tempDir, 'src', 'bits.rs'), 'pub const W: usize = 32;\n');
    // Rust 2018 style: src/codec.rs already exists alongside src/codec/fse.rs
    await writeFile(join(tempDir, 'src', 'codec.rs'), 'pub const CODEC_VER: u32 = 1;\n');
    await writeFile(join(tempDir, 'src', 'codec', 'fse.rs'), 'pub fn decode() {}\n');

    const result = await syncRustModuleTree(tempDir);
    expect(result.declarationsAdded).toBe(2); // bits in lib.rs, fse in codec.rs

    const libRs = await readFile(join(tempDir, 'src', 'lib.rs'), 'utf-8');
    expect(libRs).toBe('// pub mod bits;\npub(crate) mod codec;\npub mod bits;\n');
    // Must append to src/codec.rs instead of creating conflicting src/codec/mod.rs
    expect(await fileExists(join(tempDir, 'src', 'codec', 'mod.rs'))).toBe(false);
    expect(await readFile(join(tempDir, 'src', 'codec.rs'), 'utf-8')).toBe('pub const CODEC_VER: u32 = 1;\npub mod fse;\n');
  });

  it('skips src/bin binaries, target/ build artifacts, and escapes keyword modules with r#', async () => {
    await mkdir(join(tempDir, 'src', 'bin'), { recursive: true });
    await mkdir(join(tempDir, 'target', 'debug', 'src'), { recursive: true });
    await writeFile(join(tempDir, 'Cargo.toml'), '[package]\nname = "cli"\nversion = "0.1.0"\nedition = "2021"\n');
    await writeFile(join(tempDir, 'src', 'lib.rs'), '');
    await writeFile(join(tempDir, 'src', 'bin', 'zstd.rs'), 'fn main() {}\n');
    await writeFile(join(tempDir, 'src', 'type.rs'), 'pub struct Info;\n');
    await writeFile(join(tempDir, 'src', 'invalid-name.rs'), 'pub fn ignored() {}\n');
    await writeFile(join(tempDir, 'target', 'debug', 'Cargo.toml'), '[package]\nname = "gen"\n');
    await writeFile(join(tempDir, 'target', 'debug', 'src', 'lib.rs'), '');
    await writeFile(join(tempDir, 'target', 'debug', 'src', 'foo.rs'), '');

    const result = await syncRustModuleTree(tempDir);
    expect(result.cratesScanned).toBe(1);
    expect(result.declarationsAdded).toBe(1);
    expect(await readFile(join(tempDir, 'src', 'lib.rs'), 'utf-8')).toBe('pub mod r#type;\n');
  });

  it('respects onlyFiles so intentionally removed declarations for pre-existing modules are never re-added', async () => {
    await mkdir(join(tempDir, 'src'), { recursive: true });
    await writeFile(join(tempDir, 'Cargo.toml'), '[package]\nname = "legacy"\nversion = "0.1.0"\nedition = "2021"\n');
    await writeFile(join(tempDir, 'src', 'lib.rs'), 'pub mod v05;\n');
    await writeFile(join(tempDir, 'src', 'v01.rs'), 'pub fn decode_v01() {}\n');
    await writeFile(join(tempDir, 'src', 'v05.rs'), 'pub fn decode_v05() {}\n');
    await writeFile(join(tempDir, 'src', 'v06.rs'), 'pub fn decode_v06() {}\n');

    // Empty onlyFiles -> no-op, v01.rs stays excluded
    const emptyRes = await syncRustModuleTree(tempDir, undefined, { onlyFiles: [] });
    expect(emptyRes.declarationsAdded).toBe(0);
    expect(await readFile(join(tempDir, 'src', 'lib.rs'), 'utf-8')).toBe('pub mod v05;\n');

    // Only newly added v06.rs is declared; pre-existing undeclared v01.rs stays excluded
    const filteredRes = await syncRustModuleTree(tempDir, undefined, {
      onlyFiles: [join(tempDir, 'src', 'v06.rs')],
    });
    expect(filteredRes.declarationsAdded).toBe(1);
    expect(await readFile(join(tempDir, 'src', 'lib.rs'), 'utf-8')).toBe('pub mod v05;\npub mod v06;\n');
  });

  it('does not re-declare a pre-existing undeclared ancestor directory when a new file is added inside it, while still declaring brand-new nested directories', async () => {
    await mkdir(join(tempDir, 'src', 'excluded_legacy'), { recursive: true });
    await mkdir(join(tempDir, 'src', 'excluded_2018'), { recursive: true });
    await mkdir(join(tempDir, 'src', 'brand_new', 'inner'), { recursive: true });
    await writeFile(join(tempDir, 'Cargo.toml'), '[package]\nname = "nested"\nversion = "0.1.0"\nedition = "2021"\n');
    // Neither excluded_legacy nor excluded_2018 is declared in lib.rs
    await writeFile(join(tempDir, 'src', 'lib.rs'), 'pub mod active;\n');
    await writeFile(join(tempDir, 'src', 'active.rs'), 'pub fn active() {}\n');
    // Pre-existing undeclared files in excluded subtrees
    await writeFile(join(tempDir, 'src', 'excluded_legacy', 'v01.rs'), 'pub fn old() {}\n');
    await writeFile(join(tempDir, 'src', 'excluded_2018.rs'), 'pub fn old_2018() {}\n');
    // Newly added files in the active transaction
    const addedInExcludedDir = join(tempDir, 'src', 'excluded_legacy', 'helper.rs');
    const addedInExcluded2018 = join(tempDir, 'src', 'excluded_2018', 'helper.rs');
    const addedInBrandNew = join(tempDir, 'src', 'brand_new', 'inner', 'fresh.rs');
    await writeFile(addedInExcludedDir, 'pub fn h() {}\n');
    await writeFile(addedInExcluded2018, 'pub fn h2() {}\n');
    await writeFile(addedInBrandNew, 'pub fn fresh() {}\n');

    const warn = vi.fn();
    const res = await syncRustModuleTree(
      tempDir,
      { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() } as any,
      { onlyFiles: [addedInExcludedDir, addedInExcluded2018, addedInBrandNew] },
    );

    expect(res.declarationsAdded).toBe(3); // brand_new, inner, fresh
    const libRs = await readFile(join(tempDir, 'src', 'lib.rs'), 'utf-8');
    expect(libRs).toBe('pub mod active;\npub mod brand_new;\n');
    expect(libRs).not.toContain('excluded_legacy');
    expect(libRs).not.toContain('excluded_2018');
    expect(await fileExists(join(tempDir, 'src', 'excluded_legacy', 'mod.rs'))).toBe(false);
    expect(await readFile(join(tempDir, 'src', 'excluded_2018.rs'), 'utf-8')).toBe('pub fn old_2018() {}\n');
    expect(await readFile(join(tempDir, 'src', 'brand_new', 'mod.rs'), 'utf-8')).toBe('pub mod inner;\n');
    expect(await readFile(join(tempDir, 'src', 'brand_new', 'inner', 'mod.rs'), 'utf-8')).toBe('pub mod fresh;\n');
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('syncTransactionAddedTargetModules', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-rust-tx-sync-'));
    await mkdir(join(tempDir, 'src'), { recursive: true });
    await writeFile(join(tempDir, 'Cargo.toml'), '[package]\nname = "tx"\nversion = "0.1.0"\nedition = "2021"\n');
    await writeFile(join(tempDir, 'src', 'lib.rs'), 'pub mod kept;\n');
    await writeFile(join(tempDir, 'src', 'kept.rs'), 'pub fn kept() {}\n');
    await writeFile(join(tempDir, 'src', 'excluded.rs'), 'pub fn excluded() {}\n');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('fails closed (no-op with warning) when targetChanges is absent or has no active transaction', async () => {
    const warn = vi.fn();
    const logger = { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() } as any;

    const noManager = await syncTransactionAddedTargetModules('rust', tempDir, undefined, logger);
    expect(noManager).toEqual({ cratesScanned: 0, filesUpdated: [], declarationsAdded: 0 });

    const noActiveTx = await syncTransactionAddedTargetModules(
      'rust',
      tempDir,
      { listAddedFilesInActiveTransaction: async () => undefined },
      logger,
    );
    expect(noActiveTx).toEqual({ cratesScanned: 0, filesUpdated: [], declarationsAdded: 0 });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(await readFile(join(tempDir, 'src', 'lib.rs'), 'utf-8')).toBe('pub mod kept;\n');
  });
});
