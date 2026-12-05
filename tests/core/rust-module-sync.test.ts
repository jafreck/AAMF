import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncRustModuleTree } from '../../src/core/rust-module-sync.js';
import { fileExists } from '../../src/util/fs.js';

describe('syncRustModuleTree', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-rust-mod-sync-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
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
});
