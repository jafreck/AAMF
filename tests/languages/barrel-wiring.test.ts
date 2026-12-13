import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILT_IN_BARREL_WIRING_MERGERS,
  mergePythonBarrelWiring,
  mergeRustBarrelWiring,
  mergeTypeScriptBarrelWiring,
  normalizeRustTopLevelModuleIdent,
  resolveTargetLanguagePack,
} from '../../src/languages/index.js';
import { applyDeclarativeWiring } from '../../src/pipeline/types.js';
import { Logger } from '../../src/logging/logger.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const base = join(process.cwd(), '.test-tmp-barrel-wiring');
  mkdirSync(base, { recursive: true });
  const dir = await mkdtemp(join(base, `${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  await rm(join(process.cwd(), '.test-tmp-barrel-wiring'), { recursive: true, force: true }).catch(() => undefined);
});

describe('LanguagePack.mergeBarrelWiring registry wiring', () => {
  it('registers built-in barrel mergers for rust, typescript, javascript, and python', () => {
    expect(resolveTargetLanguagePack('rust').mergeBarrelWiring).toBe(mergeRustBarrelWiring);
    expect(resolveTargetLanguagePack('typescript').mergeBarrelWiring).toBe(mergeTypeScriptBarrelWiring);
    expect(resolveTargetLanguagePack('javascript').mergeBarrelWiring).toBe(mergeTypeScriptBarrelWiring);
    expect(resolveTargetLanguagePack('python').mergeBarrelWiring).toBe(mergePythonBarrelWiring);
    expect(resolveTargetLanguagePack('go').mergeBarrelWiring).toBeUndefined();
    expect(Object.keys(BUILT_IN_BARREL_WIRING_MERGERS).sort()).toEqual([
      'javascript',
      'python',
      'rust',
      'typescript',
    ]);
  });
});

describe('mergeRustBarrelWiring', () => {
  it('reproduces and deduplicates the fts5 varint overlapping export storm', () => {
    const existing = [
      'pub mod varint;',
      'pub use varint::{fts5_get_varint_len, fts5_put_varint};',
      '',
    ].join('\n');

    const res = mergeRustBarrelWiring({
      existingContent: existing,
      barrelRelPath: 'src/lib.rs',
      modules: ['varint'],
      exports: [
        'varint::fts5_get_varint_len',
        'pub use varint::{fts5_get_varint, fts5_get_varint_len};',
      ],
    });

    expect(res.changed).toBe(true);
    expect(res.content).toContain('pub use varint::fts5_get_varint;');
    expect(res.content.match(/fts5_get_varint_len/g)?.length).toBe(1);
    expect(res.content.match(/fts5_put_varint/g)?.length).toBe(1);
    expect(res.content.match(/fts5_get_varint(?!_len)/g)?.length).toBe(1);
    expect(res.content.match(/pub mod varint;/g)?.length).toBe(1);
    expect(res.warnings.length).toBe(2);

    // Re-running with same inputs is a strict no-op
    const rerun = mergeRustBarrelWiring({
      existingContent: res.content,
      barrelRelPath: 'src/lib.rs',
      modules: ['varint'],
      exports: ['varint::fts5_get_varint', 'varint::fts5_get_varint_len'],
    });
    expect(rerun.changed).toBe(false);
    expect(rerun.content).toBe(res.content);
  });

  it('treats crate:: and self:: prefixes as equivalent while preserving super:: and leading ::', () => {
    const existing = [
      'pub use crate::varint::fts5_get_varint_len;',
      'pub use crate::varint::*;',
      'pub use self::codec::Decoder as BaseDecoder;',
      '',
    ].join('\n');

    const res = mergeRustBarrelWiring({
      existingContent: existing,
      barrelRelPath: 'src/lib.rs',
      modules: [],
      exports: [
        'self::varint::fts5_get_varint_len',
        'self::varint::*',
        'crate::codec::Decoder as BaseDecoder',
        'super::common::SharedType',
        '::ext_crate::ExternalApi',
        'crate::varint::fts5_put_varint',
      ],
    });

    expect(res.changed).toBe(true);
    expect(res.content).toContain('pub use super::common::SharedType;');
    expect(res.content).toContain('pub use ::ext_crate::ExternalApi;');
    expect(res.content).toContain('pub use varint::fts5_put_varint;');
    expect(res.content).not.toContain('self::varint::*');
    expect(res.content.match(/fts5_get_varint_len/g)?.length).toBe(1);
    expect(res.content.match(/BaseDecoder/g)?.length).toBe(1);
  });

  it('parses multiline existing pub use, nested braces, aliases, raw idents, anonymous as _, and self collisions', () => {
    const existing = [
      'pub mod a;',
      'pub mod r#type;',
      'pub use a::{',
      '    b::{',
      '        X,',
      '        Y as Z,',
      '    },',
      '};',
      'pub use traits::Marker as _;',
      '',
    ].join('\n');

    const res = mergeRustBarrelWiring({
      existingContent: existing,
      barrelRelPath: 'src/lib.rs',
      modules: ['r#type', 'pub mod c;'],
      exports: [
        'a::{b::{X, Y as Z, W}, self}',
        'pub use traits::Marker as _;',
        'pub use traits::Other as _;',
        'pub use r#type::r#match as r#fn;',
        'pub use c::{self as c_alias};',
        'pub use c::{self as _};',
        'a',
      ],
    });

    expect(res.changed).toBe(true);
    expect(res.content).toContain('pub mod c;');
    expect(res.content).toContain('pub use a::b::W;');
    expect(res.content).toContain('pub use traits::Other as _;');
    expect(res.content).toContain('pub use r#type::r#match as r#fn;');
    expect(res.content).toContain('pub use c as c_alias;');
    expect(res.content).toContain('pub use c as _;');
    // Self-import `a::self` and bare `a` collide with `pub mod a;` -> skipped with warnings
    expect(res.content).not.toContain('pub use a;');
    expect(res.content.match(/traits::Marker as _;/g)?.length).toBe(1);
    expect(res.warnings.some((w) => w.includes('self-import'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('"X"'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('"Z"'))).toBe(true);
  });

  it('ignores nested #[cfg(test)] mod tests { use ...; } and function bodies when scanning top-level bindings', () => {
    const existing = [
      'pub mod varint;',
      'pub struct LocalError { pub code: i32 }',
      'pub const fn helper<\'a>(s: &\'a str) -> &\'static str { let _ = s; "ok" }',
      '#[cfg(test)]',
      'mod tests {',
      '    use crate::varint::fts5_get_varint_len;',
      '    use crate::varint::fts5_put_varint;',
      '    #[test]',
      '    fn check() { let _ = fts5_get_varint_len(1); }',
      '}',
      '',
    ].join('\n');

    const res = mergeRustBarrelWiring({
      existingContent: existing,
      barrelRelPath: 'src/lib.rs',
      modules: [],
      exports: [
        'varint::fts5_get_varint_len',
        'varint::fts5_put_varint',
        'varint::LocalError',
        'varint::helper',
      ],
    });

    expect(res.changed).toBe(true);
    // Root exports MUST NOT be blocked by `use` inside `mod tests { ... }`
    expect(res.content).toContain('pub use varint::fts5_get_varint_len;');
    expect(res.content).toContain('pub use varint::fts5_put_varint;');
    // Top-level struct `LocalError` and const fn `helper` DO block colliding exports
    expect(res.content).not.toContain('pub use varint::LocalError;');
    expect(res.content).not.toContain('pub use varint::helper;');
    expect(res.warnings.some((w) => w.includes('"LocalError"'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('"helper"'))).toBe(true);
  });

  it('prevents cross-module bound-name collisions while allowing explicit export alongside glob', () => {
    const existing = [
      'pub mod a;',
      'pub mod b;',
      'pub use a::*;',
      'pub use a::Error;',
      '',
    ].join('\n');

    const res = mergeRustBarrelWiring({
      existingContent: existing,
      barrelRelPath: 'src/lib.rs',
      modules: [],
      exports: [
        'b::Error',
        'a::ExplicitSymbol',
        'b::*',
      ],
    });

    expect(res.changed).toBe(true);
    expect(res.content).not.toContain('pub use b::Error;');
    expect(res.content).toContain('pub use a::ExplicitSymbol;');
    expect(res.content).toContain('pub use b::*;');
    expect(res.warnings.some((w) => w.includes('"Error"'))).toBe(true);
  });

  it('handles raw strings, char literals, lifetimes, nested block comments, and pub mod passed in exports', () => {
    const existing = [
      '//! Crate doc with /* outer /* inner */ pub use fake::Commented; */',
      '// pub use fake::LineCommented;',
      'pub const QUOTE: char = \'"\';',
      'pub const LBRACE: char = \'{\';',
      'pub const ESCAPED: char = \'\\\'\';',
      'pub const UNICODE: char = \'\\u{1F600}\';',
      'pub const RAW: &str = r#"pub use fake::RawStr; { pub mod fake_mod; }"#;',
      'pub const RAW2: &[u8] = br##"pub use fake::ByteRaw;"##;',
      'pub type Ref<\'a> = &\'a str;',
      '',
    ].join('\n');

    const res = mergeRustBarrelWiring({
      existingContent: existing,
      barrelRelPath: 'src/lib.rs',
      modules: [],
      exports: [
        'pub mod foo; pub use foo::Commented; pub(crate) use foo::RawStr;',
        'use foo::ByteRaw;',
        'pub use fake::Ref;',
      ],
    });

    expect(res.changed).toBe(true);
    expect(res.content).toContain('pub mod foo;');
    expect(res.content).not.toContain('pub use pub mod');
    expect(res.content).toContain('pub use foo::Commented;');
    expect(res.content).toContain('pub(crate) use foo::RawStr;');
    expect(res.content).toContain('use foo::ByteRaw;');
    // `Ref` was declared as a top-level type alias (despite lifetime `'a`)
    expect(res.content).not.toContain('pub use fake::Ref;');
    expect(res.warnings.some((w) => w.includes('"Ref"'))).toBe(true);
  });

  it('safely skips malformed Rust use trees and normalizes module idents', () => {
    expect(normalizeRustTopLevelModuleIdent('parse::part_01')).toBe('parse');
    expect(normalizeRustTopLevelModuleIdent('src/alpha.rs')).toBe('alpha');
    expect(normalizeRustTopLevelModuleIdent('lib')).toBeUndefined();
    expect(normalizeRustTopLevelModuleIdent('main')).toBeUndefined();
    expect(normalizeRustTopLevelModuleIdent('mod')).toBeUndefined();
    expect(normalizeRustTopLevelModuleIdent('123bad')).toBeUndefined();

    const res = mergeRustBarrelWiring({
      existingContent: '',
      barrelRelPath: 'src/lib.rs',
      modules: ['lib', 'main', 'mod', 'bad name'],
      exports: ['*', 'self', 'a::* as bad', 'a::{unclosed', 'a::{b} trailing', 'bad path::X'],
    });
    expect(res.changed).toBe(false);
    expect(res.warnings.length).toBeGreaterThanOrEqual(5);
  });
});

describe('mergeTypeScriptBarrelWiring', () => {
  it('deduplicates overlapping named re-exports, aliases, export type, and cross-module TS2300 collisions', () => {
    const existing = [
      "export { a, b } from './x.js';",
      "export { Foo } from './a.js';",
      "export * from './m.js';",
      'export const VERSION = 1;',
      'function internal() { const c = 42; return `${c} { export { c }; }`; }',
      '',
    ].join('\n');

    const res = mergeTypeScriptBarrelWiring({
      existingContent: existing,
      barrelRelPath: 'src/index.ts',
      modules: ['./m.ts', 'src/m.ts', 'src/n.ts', "export { extra } from './extra.ts'"],
      exports: [
        "export { a, c } from './x.ts';",
        "export { Foo } from './b.js';",
        "export { Foo as B_Foo } from './b.ts';",
        "export type { Bar, Baz as Qux } from './types.ts';",
        "export * as ns from './ns.ts';",
        "export * as ns from './other.ts';",
        "export { specificFn } from './m.ts';",
        'add',
        'add',
        'export const VERSION = 1;',
        "export { z } from 'zod';",
      ],
    });

    expect(res.changed).toBe(true);
    expect(res.content).toContain("export * from './n.js';");
    expect(res.content.match(/export \* from '\.\/m\.js';/g)?.length).toBe(1);
    expect(res.content).toContain("export { extra } from './extra.js';");
    expect(res.content).toContain("export { c } from './x.js';");
    expect(res.content).not.toContain("export { Foo } from './b.js';");
    expect(res.content).toContain("export { Foo as B_Foo } from './b.js';");
    expect(res.content).toContain("export type { Bar, Baz as Qux } from './types.js';");
    expect(res.content).toContain("export * as ns from './ns.js';");
    expect(res.content).not.toContain("export * as ns from './other.js';");
    expect(res.content).toContain("export { specificFn } from './m.js';");
    expect(res.content.match(/export \{ add \};/g)?.length).toBe(1);
    expect(res.content.match(/export const VERSION = 1;/g)?.length).toBe(1);
    expect(res.content).toContain("export { z } from 'zod';");
    expect(res.warnings.some((w) => w.includes('"a"'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('"Foo"'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('"ns"'))).toBe(true);
  });

  it('handles ASI newlines, multiline exports, local exports, and comments', () => {
    const existing = [
      '// export { fake } from "./fake.js"',
      '/* export { fake2 } from "./fake2.js" */',
      'export {',
      '  alpha,',
      '  beta,',
      "} from './mod.js'",
      'export { localOne }',
      '',
    ].join('\n');

    const res = mergeTypeScriptBarrelWiring({
      existingContent: existing,
      barrelRelPath: 'src/index.ts',
      modules: [],
      exports: [
        "export { alpha, gamma } from './mod.ts'",
        'export { localOne, localTwo };',
        'export function run() { return 1; }',
        'export default 123;',
      ],
    });

    expect(res.changed).toBe(true);
    expect(res.content).toContain("export { gamma } from './mod.js';");
    expect(res.content).toContain('export { localTwo };');
    expect(res.content).toContain('export function run() { return 1; }');
    expect(res.content).toContain('export default 123;');

    const rerun = mergeTypeScriptBarrelWiring({
      existingContent: res.content,
      barrelRelPath: 'src/index.ts',
      modules: [],
      exports: ['export default 123;', 'export function run() { return 1; }'],
    });
    expect(rerun.changed).toBe(false);
  });
});

describe('mergePythonBarrelWiring', () => {
  it('emits valid Python relative imports for modules, deduplicates imports, and merges __all__', () => {
    const existing = [
      '"""Package docstring with # not a comment."""',
      '# from .a import fake',
      'from .a import (',
      '    x,',
      '    y as y_alias,',
      ')',
      '__all__ = ["x", "y_alias"]',
      '',
    ].join('\n');

    const res = mergePythonBarrelWiring({
      existingContent: existing,
      barrelRelPath: '__init__.py',
      modules: ['utils', 'utils.py', '__init__', '123bad'],
      exports: [
        'from .a import x, z',
        'from .b import (w, y_alias)',
        'from .c import *',
        'from .c import *',
        'import json, math as m',
        'import json',
        '__all__ = ["y_alias", "z", "w"]',
      ],
    });

    expect(res.changed).toBe(true);
    expect(res.content).not.toContain('// module:');
    expect(res.content).toContain('from . import utils');
    expect(res.content.match(/from \. import utils/g)?.length).toBe(1);
    expect(res.content).toContain('from .a import z');
    expect(res.content).toContain('from .b import w');
    expect(res.content.match(/from \.c import \*/g)?.length).toBe(1);
    expect(res.content).toContain('import json, math as m');
    expect(res.content).toContain('__all__ = ["x", "y_alias", "z", "w"]');
    expect(res.content.match(/__all__\s*=/g)?.length).toBe(1);
    expect(res.warnings.some((w) => w.includes('123bad'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('"x"'))).toBe(true);

    // Re-applying same __all__ items is a no-op
    const rerun = mergePythonBarrelWiring({
      existingContent: res.content,
      barrelRelPath: '__init__.py',
      modules: ['utils'],
      exports: ['from .a import z', '__all__ = ["x", "z"]'],
    });
    expect(rerun.changed).toBe(false);
  });

  it('creates __all__ when absent and preserves tuple/single-quote __all__ when present', () => {
    const fresh = mergePythonBarrelWiring({
      existingContent: '',
      barrelRelPath: '__init__.py',
      modules: ['core'],
      exports: ['__all__ = ["core", "helper"]'],
    });
    expect(fresh.changed).toBe(true);
    expect(fresh.content).toContain('from . import core');
    expect(fresh.content).toContain('__all__ = ["core", "helper"]');

    const tupleAll = mergePythonBarrelWiring({
      existingContent: "__all__ = ('a',)\n",
      barrelRelPath: '__init__.py',
      modules: [],
      exports: ["__all__ = ['a', 'b']"],
    });
    expect(tupleAll.changed).toBe(true);
    expect(tupleAll.content).toBe("__all__ = ('a', 'b')\n");
  });
});

describe('applyDeclarativeWiring generic fallback', () => {
  it('deduplicates exports by normalized line and never injects // module: comments for packs without mergeBarrelWiring', async () => {
    const dir = await makeTempDir('generic-barrel');
    const customPack = resolveTargetLanguagePack('zig', {
      zig: {
        sourceExtension: '.zig',
        usesSrcSubdir: true,
        unitRootBarrels: ['src/root.zig'],
      },
    });
    expect(customPack.mergeBarrelWiring).toBeUndefined();

    const unitDir = join(dir, 'pkg');
    mkdirSync(join(unitDir, 'src'), { recursive: true });
    await writeFile(join(unitDir, 'src/root.zig'), 'pub const   foo = @import("foo.zig");\n', 'utf-8');

    const logger = new Logger({ logDir: dir, level: 'debug', console: false });
    await applyDeclarativeWiring(
      dir,
      {
        modules: ['bar'],
        exports: [
          'pub const foo = @import("foo.zig");',
          'pub const bar = @import("bar.zig");',
          'pub const bar = @import("bar.zig");',
        ],
      },
      { added: [], modified: [], deleted: [] },
      customPack,
      'pkg',
      logger,
    );

    const content = await readFile(join(unitDir, 'src/root.zig'), 'utf-8');
    expect(content).not.toContain('// module:');
    expect(content.match(/@import\("foo\.zig"\)/g)?.length).toBe(1);
    expect(content.match(/@import\("bar\.zig"\)/g)?.length).toBe(1);
  });
});
