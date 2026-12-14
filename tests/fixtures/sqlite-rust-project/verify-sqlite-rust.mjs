#!/usr/bin/env node
/**
 * Executable policy, reference-baseline capture, and C<->Rust differential
 * oracle harness for the SQLite-to-Rust migration.
 *
 * Architecture:
 *   - Core SQLite engine crates MUST be idiomatic safe Rust (zero `unsafe`,
 *     zero raw pointers, zero `extern "C"`, zero SQLite/FFI wrapper crates).
 *   - One strictly isolated boundary crate (`crates/sqlite-capi`, built as
 *     `cdylib` / `staticlib`) exports the standard `sqlite3_*` C ABI (`sqlite3.h`).
 *   - The oracle builds TWO identical public-C-API test runners from upstream
 *     SQLite (`src/tclsqlite.c` + public-API `sqlite3.h` shim + `sqllogictest`
 *     runner): once linked against the C reference `libsqlite3`, and once linked
 *     against the Rust target `libsqlite3_capi` / `libsqlite3` bindings.
 *   - The exact same upstream `test/*.test` scripts and `sqllogictest` suites
 *     must pass on BOTH the C reference and the Rust target.
 *
 * Modes:
 *   --policy        Deterministically enforce safe-Rust core & isolated C-ABI policy
 *   --capture       Build reference C runners, execute the upstream public-API
 *                   Tcl test suite + sqllogictest on the C reference, and write
 *                   `reference-baseline.json` into AAMF_ORACLE_DIR
 *   --differential  Build target Rust C-ABI bindings, link the exact same Tcl and
 *                   sqllogictest runners against the Rust library, and require
 *                   100% pass parity against the C reference baseline
 *
 * Options / Environment:
 *   AAMF_SOURCE_PATH     Path to upstream sqlite/sqlite checkout
 *   AAMF_TARGET_PATH     Path to Rust Cargo workspace (defaults to cwd)
 *   AAMF_ORACLE_DIR      Directory for oracle baseline & scratch artifacts
 *   SQLITE_ORACLE_SUITE  "full" (default), "core", or "smoke"
 *   SQLLOGICTEST_DIR     Optional directory of external sqllogictest .test files
 *   SQLITE_ORACLE_JOBS   Parallel worker count (defaults to min(cpus, 8))
 */

import { access, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { constants as fsConstants, existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpus } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

const PROHIBITED_CRATES = new Set([
  'rusqlite',
  'libsqlite3-sys',
  'sqlite',
  'sqlite3-sys',
  'sqlite3-src',
  'sqlx',
  'sqlx-sqlite',
  'diesel',
  'bindgen',
  'cc',
  'cmake',
  'pkg-config',
]);

const SKIP_DIRS = new Set([
  'target',
  '.git',
  'node_modules',
  '.sqlite-oracle-work',
]);

// Meta-drivers, long soak/fuzz/oom/crash suites, or pure C-internal white-box
// test scripts that require test1.c/sqlite3Int.h fault-injection internals.
const EXCLUDED_TCL_PATTERNS = [
  /^(?:all|full|quick|veryquick|soak|extraquick|release|releasetest|permutations|testrunner|tester|malloc_common|thread_common|lock_common|fts3_common|fts5_common|wal_common|rtree_common|session_common|rbu_common|shell_common|fuzz_common|ossfuzz)\.test$/,
  /^(?:malloc|ioerr|crash|fuzz|ossfuzz|memdb|memsubsys|mem5|oom|fault|corrupt|syscall|mutex|thread|async|multiplex|quota|superlock|atomic|snapshot|capi3|tkt|sqllimits)/,
  /^(?:shell|sqldiff|dbdump|recover|intck|expert|vec|icu|tclsqlite|loadext|win32|oserror|symlink|vdbecov|wsd|devsym|demovfs|pcache|backup_malloc)/,
  /(?:malloc|ioerr|fault|crash|oom|corrupt|fuzz|thread|async|lock[0-9]|busy|shared)\.test$/,
];

// Fast representative smoke subset (used with --suite smoke).
const SMOKE_TCL_TESTS = [
  'select1.test',
  'select2.test',
  'select3.test',
  'insert.test',
  'insert2.test',
  'update.test',
  'delete.test',
  'join.test',
  'join2.test',
  'where.test',
  'orderby1.test',
  'groupby1.test',
  'subquery.test',
  'with1.test',
  'window1.test',
  'trigger1.test',
  'view.test',
  'index.test',
  'fkey1.test',
  'trans.test',
  'upsert1.test',
  'returning1.test',
  'json101.test',
  'fts5simple.test',
];

function parseArgs(argv) {
  const opts = {
    policy: false,
    capture: false,
    differential: false,
    verifyReference: false,
    targetDir: process.env.AAMF_TARGET_PATH || process.cwd(),
    sourceDir: process.env.AAMF_SOURCE_PATH || resolve(SCRIPT_DIR, 'sqlite-src', 'sqlite'),
    oracleDir: process.env.AAMF_ORACLE_DIR || resolve(SCRIPT_DIR, '.aamf', 'oracle'),
    suite: process.env.SQLITE_ORACLE_SUITE || 'full',
    sqllogictestDir: process.env.SQLLOGICTEST_DIR || '',
    explicitTests: [],
    jobs: Math.max(1, Math.min(Number(process.env.SQLITE_ORACLE_JOBS || cpus().length) || 4, 8)),
    testTimeoutMs: Number(process.env.SQLITE_ORACLE_TEST_TIMEOUT_MS || 20_000),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--policy') {
      opts.policy = true;
    } else if (arg === '--capture') {
      opts.capture = true;
    } else if (arg === '--differential') {
      opts.differential = true;
    } else if (arg === '--verify-reference') {
      opts.verifyReference = true;
    } else if (arg === '--target' && i + 1 < argv.length) {
      opts.targetDir = argv[++i];
    } else if (arg === '--source' && i + 1 < argv.length) {
      opts.sourceDir = argv[++i];
    } else if (arg === '--oracle-dir' && i + 1 < argv.length) {
      opts.oracleDir = argv[++i];
    } else if (arg === '--suite' && i + 1 < argv.length) {
      opts.suite = argv[++i];
    } else if (arg === '--sqllogictest-dir' && i + 1 < argv.length) {
      opts.sqllogictestDir = argv[++i];
    } else if (arg === '--tests' && i + 1 < argv.length) {
      opts.explicitTests = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    } else if (arg === '--jobs' && i + 1 < argv.length) {
      opts.jobs = Math.max(1, Number(argv[++i]) || 4);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: verify-sqlite-rust.mjs [--policy] [--capture] [--differential] ' +
        '[--suite full|smoke] [--tests a.test,b.test] [--sqllogictest-dir <dir>] ' +
        '[--target <dir>] [--source <dir>] [--oracle-dir <dir>] [--jobs N]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.policy && !opts.capture && !opts.differential) {
    throw new Error('Specify at least one mode: --policy, --capture, and/or --differential');
  }

  opts.targetDir = resolve(opts.targetDir);
  opts.sourceDir = resolve(opts.sourceDir);
  opts.oracleDir = resolve(opts.oracleDir);
  if (opts.sqllogictestDir) opts.sqllogictestDir = resolve(opts.sqllogictestDir);
  return opts;
}

// ─── Policy Scanner ──────────────────────────────────────────────────────────

function isCapiBoundaryPath(relPath) {
  const norm = relPath.replace(/\\/g, '/');
  return norm.startsWith('crates/sqlite-capi/') || norm.startsWith('sqlite-capi/');
}

async function collectRustWorkspaceFiles(rootDir) {
  const rsFiles = [];
  const cargoTomls = [];

  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(join(dir, entry.name));
      } else if (entry.isFile()) {
        const fullPath = join(dir, entry.name);
        if (entry.name.endsWith('.rs')) {
          rsFiles.push(fullPath);
        } else if (entry.name === 'Cargo.toml') {
          cargoTomls.push(fullPath);
        }
      }
    }
  }

  await walk(rootDir);
  return { rsFiles, cargoTomls };
}

function stripRustSource(source) {
  const out = [];
  const externCViolations = [];
  let line = 1;
  let i = 0;
  const len = source.length;
  let lastIdent = '';

  const isIdentStart = (ch) => /[A-Za-z_]/.test(ch);
  const isIdentChar = (ch) => /[A-Za-z0-9_]/.test(ch);

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      let depth = 1;
      out.push(' ', ' ');
      i += 2;
      while (i < len && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth++;
          out.push(' ', ' ');
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth--;
          out.push(' ', ' ');
          i += 2;
        } else if (source[i] === '\n') {
          line++;
          out.push('\n');
          i++;
        } else {
          out.push(' ');
          i++;
        }
      }
      continue;
    }

    if (
      (ch === 'r' && (next === '"' || next === '#')) ||
      ((ch === 'b' || ch === 'c') && next === 'r' && i + 2 < len && (source[i + 2] === '"' || source[i + 2] === '#'))
    ) {
      let j = ch === 'r' ? i + 1 : i + 2;
      let hashes = 0;
      while (j < len && source[j] === '#') {
        hashes++;
        j++;
      }
      if (j < len && source[j] === '"') {
        const closing = '"' + '#'.repeat(hashes);
        const start = i;
        j++;
        while (j < len) {
          if (source.startsWith(closing, j)) {
            j += closing.length;
            break;
          }
          if (source[j] === '\n') line++;
          j++;
        }
        for (let k = start; k < j; k++) {
          out.push(source[k] === '\n' ? '\n' : ' ');
        }
        i = j;
        lastIdent = '';
        continue;
      }
    }

    if (ch === '"' || ((ch === 'b' || ch === 'c') && next === '"')) {
      const startLine = line;
      const isPlainString = ch === '"';
      if (!isPlainString) {
        out.push(' ');
        i++;
      }
      out.push(' ');
      i++;
      let literalContent = '';
      while (i < len && source[i] !== '"') {
        if (source[i] === '\\' && i + 1 < len) {
          literalContent += source[i] + source[i + 1];
          out.push(' ', source[i + 1] === '\n' ? '\n' : ' ');
          if (source[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (source[i] === '\n') {
          line++;
          out.push('\n');
        } else {
          out.push(' ');
        }
        literalContent += source[i];
        i++;
      }
      if (i < len && source[i] === '"') {
        out.push(' ');
        i++;
      }
      if (isPlainString && lastIdent === 'extern' && (literalContent === 'C' || literalContent === 'C-unwind')) {
        externCViolations.push({
          line: startLine,
          message: `prohibited extern "${literalContent}" ABI declaration outside crates/sqlite-capi`,
        });
      }
      lastIdent = '';
      continue;
    }

    if (ch === '\'' || (ch === 'b' && next === '\'')) {
      const quotePos = ch === '\'' ? i : i + 1;
      const afterQuote = quotePos + 1;
      let endPos = -1;
      if (afterQuote < len && source[afterQuote] === '\\') {
        let j = afterQuote + 2;
        while (j < len && j - afterQuote <= 12 && source[j] !== '\n') {
          if (source[j] === '\'') {
            endPos = j + 1;
            break;
          }
          j++;
        }
      } else if (afterQuote + 1 < len && source[afterQuote] !== '\'' && source[afterQuote] !== '\n' && source[afterQuote + 1] === '\'') {
        endPos = afterQuote + 2;
      }
      if (endPos !== -1) {
        for (let k = i; k < endPos; k++) out.push(' ');
        i = endPos;
        lastIdent = '';
        continue;
      }
    }

    if (ch === '\n') {
      line++;
      out.push('\n');
      i++;
      continue;
    }

    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < len && isIdentChar(source[j])) j++;
      const ident = source.slice(i, j);
      lastIdent = ident;
      out.push(ident);
      i = j;
      continue;
    }

    if (!/\s/.test(ch)) {
      lastIdent = '';
    }
    out.push(ch);
    i++;
  }

  return { cleaned: out.join(''), externCViolations };
}

function lineNumberAtOffset(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

function checkRustFile(relPath, source) {
  const violations = [];
  const inCapiBoundary = isCapiBoundaryPath(relPath);

  // Even inside crates/sqlite-capi, linking against C libsqlite3 is strictly forbidden.
  const linkSqliteRe = /#\[\s*link\s*\([^)]*\bsqlite3?\b[^)]*\)\s*\]/g;
  let linkMatch;
  while ((linkMatch = linkSqliteRe.exec(source)) !== null) {
    violations.push({
      file: relPath,
      line: lineNumberAtOffset(source, linkMatch.index),
      message: 'prohibited #[link] against C sqlite3 library',
    });
  }

  if (inCapiBoundary) {
    return violations;
  }

  const { cleaned, externCViolations } = stripRustSource(source);
  for (const v of externCViolations) {
    violations.push({ file: relPath, line: v.line, message: v.message });
  }

  const patterns = [
    {
      re: /\bunsafe\s*(?:\{|fn\b|impl\b|trait\b|extern\b|static\b|mod\b)/g,
      message: 'prohibited `unsafe` Rust construct outside crates/sqlite-capi',
    },
    {
      re: /#!?\[\s*allow\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/g,
      message: 'prohibited `allow(unsafe_code)` attribute outside crates/sqlite-capi',
    },
    {
      re: /\*\s*(?:const|mut)\b/g,
      message: 'prohibited raw pointer type (`*const` / `*mut`) outside crates/sqlite-capi',
    },
    {
      re: /\bcore\s*::\s*ffi\b/g,
      message: 'prohibited `core::ffi` usage outside crates/sqlite-capi',
    },
    {
      re: /\bcore\s*::\s*\{[^}]*\bffi\b[^}]*\}/g,
      message: 'prohibited `core::ffi` usage outside crates/sqlite-capi',
    },
  ];

  for (const { re, message } of patterns) {
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      violations.push({
        file: relPath,
        line: lineNumberAtOffset(cleaned, match.index),
        message,
      });
    }
  }

  const SAFE_STD_FFI_ITEM_RE = /^(?:OsStr|OsString)(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?$/;
  const isSafeStdFfiSuffix = (afterFfi) => {
    const single = afterFfi.match(/^\s*::\s*([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (single) return single[1] === 'OsStr' || single[1] === 'OsString';
    const group = afterFfi.match(/^\s*::\s*\{([^}]*)\}/);
    if (group) {
      const items = group[1].split(',').map(s => s.trim()).filter(Boolean);
      return items.length > 0 && items.every(item => SAFE_STD_FFI_ITEM_RE.test(item));
    }
    return false;
  };

  const stdFfiRe = /\bstd\s*::\s*ffi\b/g;
  let stdFfiMatch;
  while ((stdFfiMatch = stdFfiRe.exec(cleaned)) !== null) {
    const afterFfi = cleaned.slice(stdFfiMatch.index + stdFfiMatch[0].length);
    if (!isSafeStdFfiSuffix(afterFfi)) {
      violations.push({
        file: relPath,
        line: lineNumberAtOffset(cleaned, stdFfiMatch.index),
        message: 'prohibited C FFI usage (`std::ffi`) outside crates/sqlite-capi',
      });
    }
  }

  return violations;
}

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && inDouble) { escaped = true; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (ch === '\'' && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

function unquoteTomlKey(raw) {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('\'') && trimmed.endsWith('\''))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function classifyCargoSection(header) {
  const trimmed = header.trim();
  const depTableRe = /^(?:(?:workspace|target\.[^.\]]+(?:\.[^.\]]+)*)\.)?(?:dev-|build-)?dependencies(?:\.(.+))?$/;
  const match = depTableRe.exec(trimmed);
  if (!match) return { isDepSection: false, subCrate: undefined };
  const subCrate = match[1] ? unquoteTomlKey(match[1].split('.')[0]) : undefined;
  return { isDepSection: true, subCrate };
}

function checkCargoToml(relPath, content) {
  const violations = [];
  const lines = content.split(/\r?\n/);
  let inDepSection = false;
  let hasCapiCrateType = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const stripped = stripTomlComment(lines[idx]).trim();
    if (!stripped) continue;

    if (stripped.startsWith('[')) {
      const endBracket = stripped.indexOf(']');
      if (endBracket > 1) {
        const header = stripped.slice(1, endBracket);
        const { isDepSection, subCrate } = classifyCargoSection(header);
        inDepSection = isDepSection;
        if (subCrate && PROHIBITED_CRATES.has(subCrate)) {
          violations.push({
            file: relPath,
            line: idx + 1,
            message: `prohibited dependency crate "${subCrate}"`,
          });
        }
      }
      continue;
    }

    if (isCapiBoundaryPath(relPath) && /crate-type\s*=.*(?:cdylib|staticlib)/.test(stripped)) {
      hasCapiCrateType = true;
    }

    if (!inDepSection) continue;
    const eqIdx = stripped.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = unquoteTomlKey(stripped.slice(0, eqIdx));
    if (PROHIBITED_CRATES.has(key)) {
      violations.push({
        file: relPath,
        line: idx + 1,
        message: `prohibited dependency crate "${key}"`,
      });
    }
    const pkgMatch = /\bpackage\s*=\s*["']([^"']+)["']/.exec(stripped.slice(eqIdx + 1));
    if (pkgMatch && PROHIBITED_CRATES.has(pkgMatch[1])) {
      violations.push({
        file: relPath,
        line: idx + 1,
        message: `prohibited aliased dependency package "${pkgMatch[1]}"`,
      });
    }
  }

  return { violations, hasCapiCrateType };
}

async function runPolicyCheck(targetDir) {
  const { rsFiles, cargoTomls } = await collectRustWorkspaceFiles(targetDir);
  if (rsFiles.length === 0) {
    throw new Error(`Policy check found no .rs files under ${targetDir}`);
  }

  const violations = [];
  let foundCapiCargo = false;
  let foundCapiCdylibOrStaticlib = false;

  for (const file of rsFiles) {
    const rel = relative(targetDir, file).replace(/\\/g, '/');
    const source = await readFile(file, 'utf8');
    violations.push(...checkRustFile(rel, source));
  }

  for (const toml of cargoTomls) {
    const rel = relative(targetDir, toml).replace(/\\/g, '/');
    const content = await readFile(toml, 'utf8');
    const res = checkCargoToml(rel, content);
    violations.push(...res.violations);
    if (isCapiBoundaryPath(rel)) {
      foundCapiCargo = true;
      if (res.hasCapiCrateType) foundCapiCdylibOrStaticlib = true;
    }
  }

  if (!foundCapiCargo || !foundCapiCdylibOrStaticlib) {
    violations.push({
      file: 'crates/sqlite-capi/Cargo.toml',
      line: 1,
      message: 'missing dedicated C-ABI binding crate (`crates/sqlite-capi`) with `crate-type` containing `cdylib` or `staticlib`',
    });
  }

  if (violations.length > 0) {
    console.error(`Policy check FAILED (${violations.length} violation(s)):`);
    for (const v of violations.slice(0, 50)) {
      console.error(`  ${v.file}:${v.line}: ${v.message}`);
    }
    if (violations.length > 50) {
      console.error(`  ... (${violations.length - 50} more violation(s))`);
    }
    return false;
  }

  console.log(
    `Policy check PASSED: scanned ${rsFiles.length} Rust file(s) and ${cargoTomls.length} Cargo.toml file(s); ` +
    'core engine crates are pure safe Rust and C-ABI exports are isolated to crates/sqlite-capi.',
  );
  return true;
}

// ─── Embedded Public-C-API Test Harnesses (Shared by C Reference & Rust Target) ──

const ORACLE_TCL_MAIN_C = String.raw`
/*
 * Public-C-API Tcl test runner for SQLite differential verification.
 * Includes ONLY public sqlite3.h and tcl.h (zero sqlite3Int.h internals).
 * Linked identically against reference C libsqlite3 and target Rust libsqlite3.
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <tcl.h>
#include "sqlite3.h"

extern int Sqlite3_Init(Tcl_Interp *interp);

static const char *sqlite_errcode_name(int rc) {
  switch (rc) {
    case SQLITE_OK: return "SQLITE_OK";
    case SQLITE_ERROR: return "SQLITE_ERROR";
    case SQLITE_INTERNAL: return "SQLITE_INTERNAL";
    case SQLITE_PERM: return "SQLITE_PERM";
    case SQLITE_ABORT: return "SQLITE_ABORT";
    case SQLITE_BUSY: return "SQLITE_BUSY";
    case SQLITE_LOCKED: return "SQLITE_LOCKED";
    case SQLITE_NOMEM: return "SQLITE_NOMEM";
    case SQLITE_READONLY: return "SQLITE_READONLY";
    case SQLITE_INTERRUPT: return "SQLITE_INTERRUPT";
    case SQLITE_IOERR: return "SQLITE_IOERR";
    case SQLITE_CORRUPT: return "SQLITE_CORRUPT";
    case SQLITE_NOTFOUND: return "SQLITE_NOTFOUND";
    case SQLITE_FULL: return "SQLITE_FULL";
    case SQLITE_CANTOPEN: return "SQLITE_CANTOPEN";
    case SQLITE_PROTOCOL: return "SQLITE_PROTOCOL";
    case SQLITE_EMPTY: return "SQLITE_EMPTY";
    case SQLITE_SCHEMA: return "SQLITE_SCHEMA";
    case SQLITE_TOOBIG: return "SQLITE_TOOBIG";
    case SQLITE_CONSTRAINT: return "SQLITE_CONSTRAINT";
    case SQLITE_MISMATCH: return "SQLITE_MISMATCH";
    case SQLITE_MISUSE: return "SQLITE_MISUSE";
    case SQLITE_NOLFS: return "SQLITE_NOLFS";
    case SQLITE_AUTH: return "SQLITE_AUTH";
    case SQLITE_FORMAT: return "SQLITE_FORMAT";
    case SQLITE_RANGE: return "SQLITE_RANGE";
    case SQLITE_NOTADB: return "SQLITE_NOTADB";
    case SQLITE_NOTICE: return "SQLITE_NOTICE";
    case SQLITE_WARNING: return "SQLITE_WARNING";
    case SQLITE_ROW: return "SQLITE_ROW";
    case SQLITE_DONE: return "SQLITE_DONE";
    case SQLITE_CONSTRAINT_CHECK: return "SQLITE_CONSTRAINT_CHECK";
    case SQLITE_CONSTRAINT_COMMITHOOK: return "SQLITE_CONSTRAINT_COMMITHOOK";
    case SQLITE_CONSTRAINT_FOREIGNKEY: return "SQLITE_CONSTRAINT_FOREIGNKEY";
    case SQLITE_CONSTRAINT_FUNCTION: return "SQLITE_CONSTRAINT_FUNCTION";
    case SQLITE_CONSTRAINT_NOTNULL: return "SQLITE_CONSTRAINT_NOTNULL";
    case SQLITE_CONSTRAINT_PRIMARYKEY: return "SQLITE_CONSTRAINT_PRIMARYKEY";
    case SQLITE_CONSTRAINT_TRIGGER: return "SQLITE_CONSTRAINT_TRIGGER";
    case SQLITE_CONSTRAINT_UNIQUE: return "SQLITE_CONSTRAINT_UNIQUE";
    case SQLITE_CONSTRAINT_VTAB: return "SQLITE_CONSTRAINT_VTAB";
    case SQLITE_CONSTRAINT_ROWID: return "SQLITE_CONSTRAINT_ROWID";
    case SQLITE_CONSTRAINT_PINNED: return "SQLITE_CONSTRAINT_PINNED";
    case SQLITE_CONSTRAINT_DATATYPE: return "SQLITE_CONSTRAINT_DATATYPE";
    case SQLITE_ABORT_ROLLBACK: return "SQLITE_ABORT_ROLLBACK";
    case SQLITE_BUSY_RECOVERY: return "SQLITE_BUSY_RECOVERY";
    case SQLITE_BUSY_SNAPSHOT: return "SQLITE_BUSY_SNAPSHOT";
    case SQLITE_LOCKED_SHAREDCACHE: return "SQLITE_LOCKED_SHAREDCACHE";
    case SQLITE_LOCKED_VTAB: return "SQLITE_LOCKED_VTAB";
    case SQLITE_READONLY_RECOVERY: return "SQLITE_READONLY_RECOVERY";
    case SQLITE_READONLY_CANTLOCK: return "SQLITE_READONLY_CANTLOCK";
    case SQLITE_READONLY_ROLLBACK: return "SQLITE_READONLY_ROLLBACK";
    case SQLITE_READONLY_DBMOVED: return "SQLITE_READONLY_DBMOVED";
    case SQLITE_READONLY_CANTINIT: return "SQLITE_READONLY_CANTINIT";
    case SQLITE_READONLY_DIRECTORY: return "SQLITE_READONLY_DIRECTORY";
    case SQLITE_ERROR_MISSING_COLLSEQ: return "SQLITE_ERROR_MISSING_COLLSEQ";
    case SQLITE_ERROR_RETRY: return "SQLITE_ERROR_RETRY";
    case SQLITE_ERROR_SNAPSHOT: return "SQLITE_ERROR_SNAPSHOT";
    case SQLITE_CORRUPT_VTAB: return "SQLITE_CORRUPT_VTAB";
    case SQLITE_CORRUPT_SEQUENCE: return "SQLITE_CORRUPT_SEQUENCE";
    case SQLITE_CORRUPT_INDEX: return "SQLITE_CORRUPT_INDEX";
    case SQLITE_CANTOPEN_NOTEMPDIR: return "SQLITE_CANTOPEN_NOTEMPDIR";
    case SQLITE_CANTOPEN_ISDIR: return "SQLITE_CANTOPEN_ISDIR";
    case SQLITE_CANTOPEN_FULLPATH: return "SQLITE_CANTOPEN_FULLPATH";
    case SQLITE_CANTOPEN_CONVPATH: return "SQLITE_CANTOPEN_CONVPATH";
    case SQLITE_CANTOPEN_SYMLINK: return "SQLITE_CANTOPEN_SYMLINK";
    default: return NULL;
  }
}

static int cmd_errcode_name(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd;
  int rc = 0;
  if (objc >= 2 && Tcl_GetIntFromObj(interp, objv[1], &rc) != TCL_OK) return TCL_ERROR;
  const char *name = sqlite_errcode_name(rc);
  if (name) {
    Tcl_SetObjResult(interp, Tcl_NewStringObj(name, -1));
  } else {
    char buf[64];
    snprintf(buf, sizeof(buf), "SQLITE_ERR_%d", rc);
    Tcl_SetObjResult(interp, Tcl_NewStringObj(buf, -1));
  }
  return TCL_OK;
}

static int cmd_fpnum_compare(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd;
  if (objc != 3) {
    Tcl_WrongNumArgs(interp, 1, objv, "A B");
    return TCL_ERROR;
  }
  const char *a = Tcl_GetString(objv[1]);
  const char *b = Tcl_GetString(objv[2]);
  if (strcmp(a, b) == 0) {
    Tcl_SetObjResult(interp, Tcl_NewIntObj(1));
    return TCL_OK;
  }
  char *ea = NULL, *eb = NULL;
  double da = strtod(a, &ea);
  double db = strtod(b, &eb);
  int eq = 0;
  if (ea && *ea == '\0' && eb && *eb == '\0' && a[0] != '\0' && b[0] != '\0') {
    if (isnan(da) && isnan(db)) eq = 1;
    else if (isinf(da) && isinf(db) && ((da > 0) == (db > 0))) eq = 1;
    else if (da == db) eq = 1;
    else {
      double diff = fabs(da - db);
      double scale = fmax(fabs(da), fabs(db));
      if (scale > 0.0 && diff / scale <= 1e-12) eq = 1;
    }
  }
  Tcl_SetObjResult(interp, Tcl_NewIntObj(eq));
  return TCL_OK;
}

static int cmd_libversion_number(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd; (void)objc; (void)objv;
  Tcl_SetObjResult(interp, Tcl_NewIntObj(sqlite3_libversion_number()));
  return TCL_OK;
}

static int cmd_soft_heap_limit64(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd;
  Tcl_WideInt n = -1;
  if (objc >= 2 && Tcl_GetWideIntFromObj(interp, objv[1], &n) != TCL_OK) return TCL_ERROR;
  sqlite3_int64 prev = sqlite3_soft_heap_limit64((sqlite3_int64)n);
  Tcl_SetObjResult(interp, Tcl_NewWideIntObj((Tcl_WideInt)prev));
  return TCL_OK;
}

static int cmd_hard_heap_limit64(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd;
  Tcl_WideInt n = -1;
  if (objc >= 2 && Tcl_GetWideIntFromObj(interp, objv[1], &n) != TCL_OK) return TCL_ERROR;
  sqlite3_int64 prev = sqlite3_hard_heap_limit64((sqlite3_int64)n);
  Tcl_SetObjResult(interp, Tcl_NewWideIntObj((Tcl_WideInt)prev));
  return TCL_OK;
}

static int cmd_memory_used(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd; (void)objc; (void)objv;
  Tcl_SetObjResult(interp, Tcl_NewWideIntObj((Tcl_WideInt)sqlite3_memory_used()));
  return TCL_OK;
}

static int cmd_memory_highwater(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd;
  int reset = 0;
  if (objc >= 2 && Tcl_GetBooleanFromObj(interp, objv[1], &reset) != TCL_OK) return TCL_ERROR;
  Tcl_SetObjResult(interp, Tcl_NewWideIntObj((Tcl_WideInt)sqlite3_memory_highwater(reset)));
  return TCL_OK;
}

static int cmd_release_memory(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd;
  int n = 0;
  if (objc >= 2 && Tcl_GetIntFromObj(interp, objv[1], &n) != TCL_OK) return TCL_ERROR;
  Tcl_SetObjResult(interp, Tcl_NewIntObj(sqlite3_release_memory(n)));
  return TCL_OK;
}

static int cmd_enable_shared_cache(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd;
  int enable = 0;
  if (objc >= 2 && Tcl_GetBooleanFromObj(interp, objv[1], &enable) != TCL_OK) return TCL_ERROR;
  int rc = sqlite3_enable_shared_cache(enable);
  Tcl_SetObjResult(interp, Tcl_NewIntObj(rc));
  return TCL_OK;
}

static int cmd_reset_auto_extension(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd; (void)interp; (void)objc; (void)objv;
  sqlite3_reset_auto_extension();
  return TCL_OK;
}

static int cmd_initialize(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd; (void)objc; (void)objv;
  Tcl_SetObjResult(interp, Tcl_NewIntObj(sqlite3_initialize()));
  return TCL_OK;
}

static int cmd_shutdown(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd; (void)objc; (void)objv;
  Tcl_SetObjResult(interp, Tcl_NewIntObj(sqlite3_shutdown()));
  return TCL_OK;
}

static int cmd_test_control_pending_byte(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd;
  int val = 0x0010000;
  if (objc >= 2 && Tcl_GetIntFromObj(interp, objv[1], &val) != TCL_OK) return TCL_ERROR;
  int rc = sqlite3_test_control(SQLITE_TESTCTRL_PENDING_BYTE, val);
  Tcl_SetObjResult(interp, Tcl_NewIntObj(rc));
  return TCL_OK;
}

static int cmd_status(ClientData cd, Tcl_Interp *interp, int objc, Tcl_Obj *const objv[]) {
  (void)cd;
  int op = SQLITE_STATUS_MEMORY_USED;
  int reset = 0;
  if (objc >= 2) {
    const char *name = Tcl_GetString(objv[1]);
    if (strcmp(name, "SQLITE_STATUS_MEMORY_USED") == 0) op = SQLITE_STATUS_MEMORY_USED;
    else if (strcmp(name, "SQLITE_STATUS_PAGECACHE_USED") == 0) op = SQLITE_STATUS_PAGECACHE_USED;
    else if (strcmp(name, "SQLITE_STATUS_PAGECACHE_OVERFLOW") == 0) op = SQLITE_STATUS_PAGECACHE_OVERFLOW;
    else if (strcmp(name, "SQLITE_STATUS_MALLOC_SIZE") == 0) op = SQLITE_STATUS_MALLOC_SIZE;
    else if (strcmp(name, "SQLITE_STATUS_PARSER_STACK") == 0) op = SQLITE_STATUS_PARSER_STACK;
    else if (strcmp(name, "SQLITE_STATUS_PAGECACHE_SIZE") == 0) op = SQLITE_STATUS_PAGECACHE_SIZE;
    else if (strcmp(name, "SQLITE_STATUS_MALLOC_COUNT") == 0) op = SQLITE_STATUS_MALLOC_COUNT;
    else Tcl_GetIntFromObj(interp, objv[1], &op);
  }
  if (objc >= 3) Tcl_GetBooleanFromObj(interp, objv[2], &reset);
  int cur = 0, hi = 0;
  int rc = sqlite3_status(op, &cur, &hi, reset);
  Tcl_Obj *res = Tcl_NewListObj(0, NULL);
  Tcl_ListObjAppendElement(interp, res, Tcl_NewIntObj(rc));
  Tcl_ListObjAppendElement(interp, res, Tcl_NewIntObj(cur));
  Tcl_ListObjAppendElement(interp, res, Tcl_NewIntObj(hi));
  Tcl_SetObjResult(interp, res);
  return TCL_OK;
}

static int Oracle_AppInit(Tcl_Interp *interp) {
  if (Tcl_Init(interp) == TCL_ERROR) return TCL_ERROR;
  if (Sqlite3_Init(interp) == TCL_ERROR) return TCL_ERROR;

  Tcl_CreateObjCommand(interp, "sqlite3_libversion_number", cmd_libversion_number, NULL, NULL);
  Tcl_CreateObjCommand(interp, "oracle_errcode_name", cmd_errcode_name, NULL, NULL);
  Tcl_CreateObjCommand(interp, "fpnum_compare", cmd_fpnum_compare, NULL, NULL);
  Tcl_CreateObjCommand(interp, "sqlite3_soft_heap_limit64", cmd_soft_heap_limit64, NULL, NULL);
  Tcl_CreateObjCommand(interp, "sqlite3_hard_heap_limit64", cmd_hard_heap_limit64, NULL, NULL);
  Tcl_CreateObjCommand(interp, "sqlite3_memory_used", cmd_memory_used, NULL, NULL);
  Tcl_CreateObjCommand(interp, "sqlite3_memory_highwater", cmd_memory_highwater, NULL, NULL);
  Tcl_CreateObjCommand(interp, "sqlite3_release_memory", cmd_release_memory, NULL, NULL);
  Tcl_CreateObjCommand(interp, "sqlite3_enable_shared_cache", cmd_enable_shared_cache, NULL, NULL);
  Tcl_CreateObjCommand(interp, "sqlite3_reset_auto_extension", cmd_reset_auto_extension, NULL, NULL);
  Tcl_CreateObjCommand(interp, "sqlite3_initialize", cmd_initialize, NULL, NULL);
  Tcl_CreateObjCommand(interp, "sqlite3_shutdown", cmd_shutdown, NULL, NULL);
  Tcl_CreateObjCommand(interp, "sqlite3_test_control_pending_byte", cmd_test_control_pending_byte, NULL, NULL);
  Tcl_CreateObjCommand(interp, "sqlite3_status", cmd_status, NULL, NULL);
  return TCL_OK;
}

int main(int argc, char **argv) {
  Tcl_Main(argc, argv, Oracle_AppInit);
  return 0;
}
`;

const ORACLE_TCL_PRELUDE = String.raw`
# Public-C-API prelude for running upstream SQLite test/*.test scripts through
# tclsqlite.c + public sqlite3.h (shared verbatim between C reference and Rust target).

proc breakpoint {args} {}
proc working_64bit_int {} { return 1 }
proc install_malloc_faultsim {args} { return 0 }
proc autoinstall_test_functions {args} {}
proc database_never_corrupt {args} {}
proc database_can_be_corrupt {args} {}
proc extra_schema_checks {args} {}
proc vfs_unlink_test {args} {}
proc test_set_debug_malloc {args} {}
proc test_restore_config_pagecache {args} {}
proc test_set_config_pagecache {args} {}
proc sqlite3_config_memstatus {args} { return 0 }
proc sqlite3_config_pagecache {args} { return 0 }
proc sqlite3_clear_tsd_memdebug {args} {}
proc sqlite3_memdebug_dump {args} {}
proc sqlite3_memdebug_fail {args} { return 0 }
proc sqlite3_memdebug_pending {args} { return 0 }
proc sqlite3_memdebug_settitle {args} { return 0 }
proc sqlite3_memdebug_backtrace {args} { return 0 }
proc sqlite3_memdebug_log {args} { return 0 }
proc sqlite3_memdebug_malloc_count {} { return 0 }
proc sqlite3_memdebug_vfs_oom_test {args} { return 0 }
proc sqlite3_crash_enable {args} { return 0 }
proc sqlite3_crash_on_write {args} {}
proc sqlite3_crashparams {args} { return 0 }
proc sqlite3_register_cksumvfs {args} { return 0 }
proc sqlite3_unregister_cksumvfs {args} { return 0 }
proc sqlite3_db_config_lookaside {args} { return 0 }
proc sqlite3_config {args} { return SQLITE_OK }
proc sqlite3_db_config {args} { return 0 }
proc sqlite3_db_status {args} { return {0 0 0} }
proc sqlite3_db_filename {args} { return "" }
proc sqlite3_next_stmt {args} { return "" }
proc sqlite3_expanded_sql {args} { return "" }
proc sqlite3_connection_pointer {db} { return $db }
proc sqlite3_errcode {db} {
  if {[catch {set rc [$db errorcode]}]} { return "SQLITE_OK" }
  return [oracle_errcode_name [expr {$rc & 0xff}]]
}
proc sqlite3_extended_errcode {db} {
  if {[catch {set rc [$db errorcode]}]} { return "SQLITE_OK" }
  return [oracle_errcode_name $rc]
}
proc sqlite3_errmsg {db} { return [$db error_message] }
proc sqlite3_changes {db} { return [$db changes] }
proc sqlite3_total_changes {db} { return [$db total_changes] }
proc sqlite3_last_insert_rowid {db} { return [$db last_insert_rowid] }
proc sqlite3_get_autocommit {db} { return [expr {[$db transaction] ? 0 : 1}] }
proc sqlite3_extended_result_codes {db {onoff 1}} {
  catch {$db enable_load_extension 0}
  return 0
}
proc sqlite3_enable_load_extension {db {onoff 1}} {
  catch {$db enable_load_extension $onoff}
  return 0
}
proc sqlite3_limit {args} { return 1000000000 }
proc sqlite3_test_control {args} { return 0 }
proc optimization_control {args} { return 1 }
proc sqlite3_delete_database {file} {
  foreach suffix {"" "-journal" "-wal" "-shm"} {
    catch {file delete -force "$file$suffix"}
  }
}

# Standard SQLite compile-time limit variables referenced by upstream test/*.test
set ::SQLITE_MAX_LENGTH 1000000000
set ::SQLITE_MAX_COLUMN 2000
set ::SQLITE_MAX_SQL_LENGTH 1000000000
set ::SQLITE_MAX_EXPR_DEPTH 1000
set ::SQLITE_MAX_COMPOUND_SELECT 500
set ::SQLITE_MAX_VDBE_OP 250000000
set ::SQLITE_MAX_FUNCTION_ARG 127
set ::SQLITE_MAX_ATTACHED 10
set ::SQLITE_MAX_LIKE_PATTERN_LENGTH 50000
set ::SQLITE_MAX_VARIABLE_NUMBER 32766
set ::SQLITE_MAX_PAGE_SIZE 65536
set ::SQLITE_MAX_DEFAULT_PAGE_SIZE 8192
set ::SQLITE_MAX_PAGE_COUNT 0xfffffffe
set ::SQLITE_MAX_TRIGGER_DEPTH 1000
set ::SQLITE_MAX_WORKER_THREADS 0
set ::SQLITE_DEFAULT_PAGE_SIZE 4096
set ::SQLITE_DEFAULT_CACHE_SIZE -2000
set ::SQLITE_DEFAULT_LOCKING_MODE 0
set ::SQLITE_TEMP_STORE 1
set ::SQLITE_MAX_SCHEMA_RETRY 50

set ::sqlite_search_count 0
set ::sqlite_sort_count 0
set ::sqlite_fullscan_steps 0
set ::sqlite_vm_steps 0
set ::sqlite_open_file_count 0
set ::sqlite_io_error_pending 0
set ::sqlite_io_error_persist 0
set ::sqlite_io_error_hit 0
set ::sqlite_io_error_hardhit 0
set ::sqlite_diskfull_pending 0
set ::sqlite_diskfull 0
set ::sqlite_current_time 0
set ::sqlite_sync_count 0
set ::sqlite_max_blobsize 0
set ::sqlite_pending_byte 0x0010000

# Canonical sqlite_options capability table with C-internal test hooks disabled
# (builtin_test=0, memdebug=0, debug=0, crashtest=0) and public SQL features enabled.
array set ::sqlite_options {
  8_3_names 0 altertable 1 analyze 1 api_armor 0 atomicwrite 0 attach 1 auth 1
  autoinc 1 autoindex 1 autoreset 1 autovacuum 1 batchatomicwrite 0 between_opt 1
  bloblit 1 builtin_test 0 cast 1 check 1 columnmetadata 0 compileoption_diags 1
  complete 1 compound 1 conflict 1 crashtest 0 cte 1 curdir 1 cursorhints 0
  datetime 1 debug 0 decltype 1 default_autovacuum 0 default_ckptfullfsync 0
  deprecated 1 deserialize 1 direct_read 0 dirsync 1 diskio 1 explain 1
  fast_secure_delete 0 floatingpoint 1 foreignkey 1 fts3 1 fts3_parenthesis 0
  fts3_unicode 1 fts4 1 fts4_deferred 0 fts5 1 generated_columns 1 geopoly 0
  gettable 1 has_codec 0 hiddencolumns 0 icu 0 icu_collations 0 incrblob 1
  index_on_expr 1 integrityck 1 json1 1 legacyformat 0 lfs 1 like_match_blobs 0
  like_opt 1 load_ext 1 localtime 1 lookaside 1 malloc_usable_size 0 mathlib 1
  mem3 0 mem5 0 memdebug 0 memorydb 1 memorymanage 0 mergesort 1 merged_views 1
  mmap 1 multiplex_ext_overwrite 0 mutex 1 mutex_noop 0 normalize 0 null_trim 0
  offset_sql_func 0 or_opt 1 ordered_set_funcs 0 oversize_cell_check 0
  pagecache_overflow_stats 0 pager_pragmas 1 pragma 1 preupdate 1 progress 1
  rbu 0 reindex 1 returning 1 rowid32 0 rtree 1 rtree_int_only 0 sandbox 0
  scanstatus 0 schema_pragmas 1 schema_version 1 secure_delete 0 session 1
  setlk_timeout 0 shared_cache 1 snapshot 0 sqllog 0 stat4 0 stmtvtab 0
  subquery 1 tclvar 0 tempdb 1 thread_misuse_warnings 0 threadsafe 1
  threadsafe1 1 threadsafe2 0 trace 1 trigger 1 truncate_opt 1 unlock_notify 0
  update_delete_limit 0 uri_00_error 0 upsert 1 utf16 1 vacuum 1 view 1 vtab 1
  wal 1 win32malloc 0 windowfunc 1 worker_threads 0 wsd 1 yytrackmaxstackdepth 0
}

# Dynamically refine capabilities from PRAGMA compile_options on the active library.
if {[catch {
  sqlite3 _oracle_probe_db :memory:
  foreach _opt [_oracle_probe_db eval {PRAGMA compile_options}] {
    set _lo [string tolower $_opt]
    if {[string match "enable_*" $_lo]} {
      set ::sqlite_options([string range $_lo 7 end]) 1
    } elseif {[string match "omit_*" $_lo]} {
      set ::sqlite_options([string range $_lo 5 end]) 0
    }
  }
  _oracle_probe_db close
} _probe_err]} {
  puts stderr "ORACLE_PROBE_ERROR: $_probe_err"
  exit 2
}

set _oracle_testfile [lindex $argv 0]
set argv0 $_oracle_testfile
set argv [lrange $argv 1 end]

if {[catch {source $_oracle_testfile} _run_err]} {
  puts stderr "ORACLE_SCRIPT_ERROR: $_run_err"
  puts stderr $::errorInfo
  exit 2
}

set _errs 0
if {[info exists ::nErr]} {
  set _errs $::nErr
}
if {$_errs > 0} {
  exit 1
}
exit 0
`;

// Self-contained sqllogictest C runner linked identically against C reference or Rust target.
const ORACLE_SLT_MAIN_C = String.raw`
/*
 * Public-C-API sqllogictest runner for SQLite differential verification.
 * Includes ONLY public sqlite3.h (zero sqlite3Int.h internals).
 * Supports standard sqllogictest directives: statement ok, statement error,
 * query <types> [nosort|rowsort|valuesort], ----, hash-threshold, skipif, onlyif.
 */
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "sqlite3.h"

/* Minimal RFC 1321 MD5 for sqllogictest value hashing */
typedef struct {
  unsigned int state[4];
  unsigned int count[2];
  unsigned char buffer[64];
} Md5Ctx;

static void md5_transform(unsigned int state[4], const unsigned char block[64]) {
  static const unsigned int k[64] = {
    0xd76aa478,0xe8c7b756,0x242070db,0xc1bdceee,0xf57c0faf,0x4787c62a,0xa8304613,0xfd469501,
    0x698098d8,0x8b44f7af,0xffff5bb1,0x895cd7be,0x6b901122,0xfd987193,0xa679438e,0x49b40821,
    0xf61e2562,0xc040b340,0x265e5a51,0xe9b6c7aa,0xd62f105d,0x02441453,0xd8a1e681,0xe7d3fbc8,
    0x21e1cde6,0xc33707d6,0xf4d50d87,0x455a14ed,0xa9e3e905,0xfcefa3f8,0x676f02d9,0x8d2a4c8a,
    0xfffa3942,0x8771f681,0x6d9d6122,0xfde5380c,0xa4beea44,0x4bdecfa9,0xf6bb4b60,0xbebfbc70,
    0x289b7ec6,0xeaa127fa,0xd4ef3085,0x04881d05,0xd9d4d039,0xe6db99e5,0x1fa27cf8,0xc4ac5665,
    0xf4292244,0x432aff97,0xab9423a7,0xfc93a039,0x655b59c3,0x8f0ccc92,0xffeff47d,0x85845dd1,
    0x6fa87e4f,0xfe2ce6e0,0xa3014314,0x4e0811a1,0xf7537e82,0xbd3af235,0x2ad7d2bb,0xeb86d391
  };
  static const unsigned int s[64] = {
    7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
    5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
    4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
    6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21
  };
  unsigned int m[16];
  for (int i = 0; i < 16; i++) {
    m[i] = ((unsigned int)block[i*4]) | ((unsigned int)block[i*4+1] << 8) |
           ((unsigned int)block[i*4+2] << 16) | ((unsigned int)block[i*4+3] << 24);
  }
  unsigned int a = state[0], b = state[1], c = state[2], d = state[3];
  for (int i = 0; i < 64; i++) {
    unsigned int f, g;
    if (i < 16) { f = (b & c) | ((~b) & d); g = (unsigned int)i; }
    else if (i < 32) { f = (d & b) | ((~d) & c); g = (unsigned int)((5*i + 1) % 16); }
    else if (i < 48) { f = b ^ c ^ d; g = (unsigned int)((3*i + 5) % 16); }
    else { f = c ^ (b | (~d)); g = (unsigned int)((7*i) % 16); }
    unsigned int tmp = d;
    d = c; c = b;
    unsigned int x = a + f + k[i] + m[g];
    b = b + ((x << s[i]) | (x >> (32 - s[i])));
    a = tmp;
  }
  state[0] += a; state[1] += b; state[2] += c; state[3] += d;
}

static void md5_init(Md5Ctx *ctx) {
  ctx->count[0] = ctx->count[1] = 0;
  ctx->state[0] = 0x67452301; ctx->state[1] = 0xefcdab89;
  ctx->state[2] = 0x98badcfe; ctx->state[3] = 0x10325476;
}

static void md5_update(Md5Ctx *ctx, const unsigned char *data, size_t len) {
  size_t idx = (ctx->count[0] >> 3) & 63;
  unsigned int bits = (unsigned int)(len << 3);
  if ((ctx->count[0] += bits) < bits) ctx->count[1]++;
  ctx->count[1] += (unsigned int)(len >> 29);
  size_t part = 64 - idx, i = 0;
  if (len >= part) {
    memcpy(&ctx->buffer[idx], data, part);
    md5_transform(ctx->state, ctx->buffer);
    for (i = part; i + 63 < len; i += 64) md5_transform(ctx->state, &data[i]);
    idx = 0;
  }
  memcpy(&ctx->buffer[idx], &data[i], len - i);
}

static void md5_final_hex(Md5Ctx *ctx, char out[33]) {
  unsigned char pad[64];
  memset(pad, 0, sizeof(pad));
  pad[0] = 0x80;
  unsigned char bits[8];
  for (int i = 0; i < 4; i++) {
    bits[i] = (unsigned char)((ctx->count[0] >> (i*8)) & 0xff);
    bits[i+4] = (unsigned char)((ctx->count[1] >> (i*8)) & 0xff);
  }
  size_t idx = (ctx->count[0] >> 3) & 63;
  size_t padLen = (idx < 56) ? (56 - idx) : (120 - idx);
  md5_update(ctx, pad, padLen);
  md5_update(ctx, bits, 8);
  unsigned char digest[16];
  for (int i = 0; i < 4; i++) {
    digest[i*4]   = (unsigned char)(ctx->state[i] & 0xff);
    digest[i*4+1] = (unsigned char)((ctx->state[i] >> 8) & 0xff);
    digest[i*4+2] = (unsigned char)((ctx->state[i] >> 16) & 0xff);
    digest[i*4+3] = (unsigned char)((ctx->state[i] >> 24) & 0xff);
  }
  static const char hex[] = "0123456789abcdef";
  for (int i = 0; i < 16; i++) {
    out[i*2] = hex[(digest[i] >> 4) & 0xf];
    out[i*2+1] = hex[digest[i] & 0xf];
  }
  out[32] = '\0';
}

typedef struct {
  char **items;
  size_t len;
  size_t cap;
} StrVec;

static void strvec_push(StrVec *v, char *s) {
  if (v->len == v->cap) {
    v->cap = v->cap ? v->cap * 2 : 32;
    v->items = (char **)realloc(v->items, v->cap * sizeof(char *));
  }
  v->items[v->len++] = s;
}

static void strvec_free(StrVec *v) {
  for (size_t i = 0; i < v->len; i++) free(v->items[i]);
  free(v->items);
  v->items = NULL; v->len = v->cap = 0;
}

static int cmp_str(const void *a, const void *b) {
  const char *sa = *(const char *const *)a;
  const char *sb = *(const char *const *)b;
  return strcmp(sa, sb);
}

static size_t g_sort_cols = 1;
static int cmp_row(const void *a, const void *b) {
  const char *const *ra = (const char *const *)a;
  const char *const *rb = (const char *const *)b;
  for (size_t i = 0; i < g_sort_cols; i++) {
    int c = strcmp(ra[i], rb[i]);
    if (c != 0) return c;
  }
  return 0;
}

static char *dup_str(const char *s) {
  size_t n = strlen(s);
  char *p = (char *)malloc(n + 1);
  memcpy(p, s, n + 1);
  return p;
}

static char *format_slt_value(sqlite3_stmt *stmt, int col, char type_code) {
  int t = sqlite3_column_type(stmt, col);
  if (t == SQLITE_NULL) return dup_str("NULL");
  if (type_code == 'I') {
    char buf[64];
    snprintf(buf, sizeof(buf), "%lld", (long long)sqlite3_column_int64(stmt, col));
    return dup_str(buf);
  }
  if (type_code == 'R') {
    char buf[64];
    snprintf(buf, sizeof(buf), "%.3f", sqlite3_column_double(stmt, col));
    return dup_str(buf);
  }
  const unsigned char *txt = sqlite3_column_text(stmt, col);
  if (!txt || txt[0] == '\0') return dup_str("(empty)");
  size_t n = strlen((const char *)txt);
  char *out = (char *)malloc(n + 1);
  for (size_t i = 0; i < n; i++) {
    unsigned char c = txt[i];
    out[i] = (c < 0x20 || c >= 0x7f) ? '@' : (char)c;
  }
  out[n] = '\0';
  return out;
}

static void trim_crlf(char *s) {
  size_t n = strlen(s);
  while (n > 0 && (s[n-1] == '\n' || s[n-1] == '\r')) s[--n] = '\0';
}

static int run_slt_file(const char *path, int *total_checks, int *total_failures) {
  FILE *fp = fopen(path, "rb");
  if (!fp) {
    fprintf(stderr, "SLT_ERROR: cannot open %s\n", path);
    (*total_failures)++;
    return 1;
  }

  sqlite3 *db = NULL;
  if (sqlite3_open(":memory:", &db) != SQLITE_OK) {
    fprintf(stderr, "SLT_ERROR: sqlite3_open failed: %s\n", db ? sqlite3_errmsg(db) : "oom");
    if (db) sqlite3_close(db);
    fclose(fp);
    (*total_failures)++;
    return 1;
  }

  char line[16384];
  int line_no = 0;
  int hash_threshold = 8;
  int skip_record = 0;

  while (fgets(line, sizeof(line), fp)) {
    line_no++;
    trim_crlf(line);
    if (line[0] == '\0' || line[0] == '#') {
      if (line[0] == '\0') skip_record = 0;
      continue;
    }

    if (strncmp(line, "hash-threshold ", 15) == 0) {
      hash_threshold = atoi(line + 15);
      continue;
    }
    if (strncmp(line, "skipif ", 7) == 0) {
      if (strcmp(line + 7, "sqlite") == 0) skip_record = 1;
      continue;
    }
    if (strncmp(line, "onlyif ", 7) == 0) {
      if (strcmp(line + 7, "sqlite") != 0) skip_record = 1;
      continue;
    }
    if (strncmp(line, "halt", 4) == 0 && (line[4] == '\0' || isspace((unsigned char)line[4]))) {
      break;
    }

    int is_stmt = strncmp(line, "statement ", 10) == 0;
    int is_query = strncmp(line, "query ", 6) == 0;
    if (!is_stmt && !is_query) continue;

    int start_line = line_no;
    int expect_ok = 1;
    char col_types[128] = {0};
    int sort_mode = 0; /* 0=nosort, 1=rowsort, 2=valuesort */

    if (is_stmt) {
      expect_ok = (strncmp(line + 10, "ok", 2) == 0);
    } else {
      char mode[64] = {0};
      sscanf(line + 6, "%127s %63s", col_types, mode);
      if (strcmp(mode, "rowsort") == 0) sort_mode = 1;
      else if (strcmp(mode, "valuesort") == 0) sort_mode = 2;
    }

    /* Read SQL lines until blank line or ---- */
    size_t sql_cap = 4096, sql_len = 0;
    char *sql = (char *)malloc(sql_cap);
    sql[0] = '\0';
    int has_expected = 0;
    while (fgets(line, sizeof(line), fp)) {
      line_no++;
      trim_crlf(line);
      if (line[0] == '\0') break;
      if (strcmp(line, "----") == 0) { has_expected = 1; break; }
      size_t ln = strlen(line);
      if (sql_len + ln + 2 >= sql_cap) {
        sql_cap = (sql_cap + ln + 2) * 2;
        sql = (char *)realloc(sql, sql_cap);
      }
      memcpy(sql + sql_len, line, ln);
      sql_len += ln;
      sql[sql_len++] = '\n';
      sql[sql_len] = '\0';
    }

    StrVec expected = {0};
    if (has_expected) {
      while (fgets(line, sizeof(line), fp)) {
        line_no++;
        trim_crlf(line);
        if (line[0] == '\0') break;
        strvec_push(&expected, dup_str(line));
      }
    }

    if (skip_record) {
      skip_record = 0;
      free(sql);
      strvec_free(&expected);
      continue;
    }

    (*total_checks)++;
    if (is_stmt) {
      char *errmsg = NULL;
      int rc = sqlite3_exec(db, sql, NULL, NULL, &errmsg);
      if (expect_ok && rc != SQLITE_OK) {
        fprintf(stderr, "SLT_FAIL %s:%d: expected statement ok, got rc=%d (%s)\nSQL: %s\n",
                path, start_line, rc, errmsg ? errmsg : "", sql);
        (*total_failures)++;
      } else if (!expect_ok && rc == SQLITE_OK) {
        fprintf(stderr, "SLT_FAIL %s:%d: expected statement error, but succeeded\nSQL: %s\n",
                path, start_line, sql);
        (*total_failures)++;
      }
      if (errmsg) sqlite3_free(errmsg);
    } else {
      sqlite3_stmt *stmt = NULL;
      int rc = sqlite3_prepare_v2(db, sql, -1, &stmt, NULL);
      if (rc != SQLITE_OK) {
        fprintf(stderr, "SLT_FAIL %s:%d: prepare failed rc=%d (%s)\nSQL: %s\n",
                path, start_line, rc, sqlite3_errmsg(db), sql);
        (*total_failures)++;
      } else {
        size_t ncols = strlen(col_types);
        StrVec values = {0};
        while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
          for (size_t c = 0; c < ncols; c++) {
            strvec_push(&values, format_slt_value(stmt, (int)c, col_types[c]));
          }
        }
        if (rc != SQLITE_DONE) {
          fprintf(stderr, "SLT_FAIL %s:%d: step failed rc=%d (%s)\nSQL: %s\n",
                  path, start_line, rc, sqlite3_errmsg(db), sql);
          (*total_failures)++;
        } else {
          if (sort_mode == 1 && ncols > 0 && values.len >= ncols) {
            g_sort_cols = ncols;
            qsort(values.items, values.len / ncols, ncols * sizeof(char *), cmp_row);
          } else if (sort_mode == 2 && values.len > 1) {
            qsort(values.items, values.len, sizeof(char *), cmp_str);
          }

          int hash_expected = 0;
          size_t exp_count = 0;
          char exp_hash[64] = {0};
          if (expected.len == 1 &&
              sscanf(expected.items[0], "%zu values hashing to %63s", &exp_count, exp_hash) == 2) {
            hash_expected = 1;
          }

          if (hash_expected || (hash_threshold > 0 && (int)values.len > hash_threshold && hash_expected)) {
            Md5Ctx md5;
            md5_init(&md5);
            for (size_t i = 0; i < values.len; i++) {
              md5_update(&md5, (const unsigned char *)values.items[i], strlen(values.items[i]));
              md5_update(&md5, (const unsigned char *)"\n", 1);
            }
            char got_hash[33];
            md5_final_hex(&md5, got_hash);
            if (values.len != exp_count || strcmp(got_hash, exp_hash) != 0) {
              fprintf(stderr, "SLT_FAIL %s:%d: expected %zu values hashing to %s, got %zu values hashing to %s\nSQL: %s\n",
                      path, start_line, exp_count, exp_hash, values.len, got_hash, sql);
              (*total_failures)++;
            }
          } else {
            int mismatch = (values.len != expected.len);
            for (size_t i = 0; !mismatch && i < values.len; i++) {
              if (strcmp(values.items[i], expected.items[i]) != 0) mismatch = 1;
            }
            if (mismatch) {
              fprintf(stderr, "SLT_FAIL %s:%d: result mismatch (expected %zu values, got %zu)\nSQL: %s\n",
                      path, start_line, expected.len, values.len, sql);
              for (size_t i = 0; i < (expected.len < 6 ? expected.len : 6); i++) {
                fprintf(stderr, "  exp[%zu]=%s\n", i, expected.items[i]);
              }
              for (size_t i = 0; i < (values.len < 6 ? values.len : 6); i++) {
                fprintf(stderr, "  got[%zu]=%s\n", i, values.items[i]);
              }
              (*total_failures)++;
            }
          }
        }
        strvec_free(&values);
        sqlite3_finalize(stmt);
      }
    }

    free(sql);
    strvec_free(&expected);
  }

  sqlite3_close(db);
  fclose(fp);
  return 0;
}

int main(int argc, char **argv) {
  int total_checks = 0;
  int total_failures = 0;
  for (int i = 1; i < argc; i++) {
    run_slt_file(argv[i], &total_checks, &total_failures);
  }
  printf("SLT_SUMMARY checks=%d failures=%d\n", total_checks, total_failures);
  return total_failures == 0 ? 0 : 1;
}
`;

const BUILTIN_SQLLOGICTEST = String.raw`
# Built-in sqllogictest core SQL parity corpus (executed identically on C reference & Rust target)

statement ok
CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT, price INTEGER, rating REAL);

statement ok
INSERT INTO items VALUES
  (1, 'alpha', 'a', 100, 4.5),
  (2, 'beta',  'a', 200, 3.0),
  (3, 'gamma', 'b', 150, NULL),
  (4, 'delta', 'b', 300, 5.0),
  (5, 'eps',   NULL, 50, 2.5);

# Basic projection, ordering, NULL ordering
query IT rowsort
SELECT id, name FROM items WHERE price >= 150;
----
2
beta
3
gamma
4
delta

# Aggregates, GROUP BY, HAVING, NULL handling
query TII nosort
SELECT COALESCE(category, 'none'), COUNT(*), SUM(price) FROM items GROUP BY category ORDER BY 1;
----
a
2
300
b
2
450
none
1
50

# Three-valued NULL logic
query I nosort
SELECT COUNT(*) FROM items WHERE rating IS NULL;
----
1

query I nosort
SELECT COUNT(*) FROM items WHERE rating = NULL;
----
0

# Recursive CTE
query I nosort
WITH RECURSIVE cnt(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM cnt WHERE x < 10)
SELECT SUM(x) FROM cnt;
----
55

# Window functions (ROW_NUMBER, SUM OVER PARTITION)
query ITII nosort
SELECT id, category, price, SUM(price) OVER (PARTITION BY category ORDER BY price)
FROM items WHERE category IS NOT NULL ORDER BY category, price;
----
1
a
100
100
2
a
200
300
3
b
150
150
4
b
300
450

# Transactions & SAVEPOINT / ROLLBACK TO
statement ok
BEGIN;

statement ok
INSERT INTO items VALUES (6, 'zeta', 'c', 999, 1.0);

statement ok
SAVEPOINT sp1;

statement ok
UPDATE items SET price = 0 WHERE id = 6;

statement ok
ROLLBACK TO sp1;

statement ok
COMMIT;

query I nosort
SELECT price FROM items WHERE id = 6;
----
999

# UPSERT + RETURNING
statement ok
CREATE TABLE kv(k TEXT PRIMARY KEY, v INTEGER NOT NULL);

query TI nosort
INSERT INTO kv VALUES ('x', 1), ('y', 2) RETURNING k, v;
----
x
1
y
2

query TI nosort
INSERT INTO kv VALUES ('x', 10) ON CONFLICT(k) DO UPDATE SET v = kv.v + excluded.v RETURNING k, v;
----
x
11

# Foreign keys & ON DELETE CASCADE
statement ok
PRAGMA foreign_keys = ON;

statement ok
CREATE TABLE parent(id INTEGER PRIMARY KEY);

statement ok
CREATE TABLE child(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id) ON DELETE CASCADE);

statement ok
INSERT INTO parent VALUES (1), (2);

statement ok
INSERT INTO child VALUES (10, 1), (11, 1), (20, 2);

statement error
INSERT INTO child VALUES (30, 999);

statement ok
DELETE FROM parent WHERE id = 1;

query I nosort
SELECT id FROM child ORDER BY id;
----
20

# Views & Triggers
statement ok
CREATE TABLE audit(msg TEXT);

statement ok
CREATE TRIGGER trg_kv_ins AFTER INSERT ON kv BEGIN
  INSERT INTO audit VALUES ('ins:' || NEW.k);
END;

statement ok
INSERT INTO kv VALUES ('z', 3);

query T nosort
SELECT msg FROM audit;
----
ins:z

# JSON functions
query TI nosort
SELECT json_extract('{"a":[10,20,30],"b":"ok"}', '$.b'), json_array_length('{"a":[10,20,30]}', '$.a');
----
ok
3

# FTS5 full-text search
statement ok
CREATE VIRTUAL TABLE docs USING fts5(title, body);

statement ok
INSERT INTO docs VALUES ('rust', 'safe systems programming language'), ('sqlite', 'embedded sql database engine');

query T nosort
SELECT title FROM docs WHERE docs MATCH 'embedded AND engine';
----
sqlite

# R-Tree spatial index
statement ok
CREATE VIRTUAL TABLE boxes USING rtree(id, minX, maxX, minY, maxY);

statement ok
INSERT INTO boxes VALUES (1, 0.0, 10.0, 0.0, 10.0), (2, 20.0, 30.0, 20.0, 30.0);

query I nosort
SELECT id FROM boxes WHERE maxX >= 5.0 AND minX <= 15.0;
----
1

# Generated columns
statement ok
CREATE TABLE rects(w INTEGER, h INTEGER, area INTEGER GENERATED ALWAYS AS (w * h) STORED);

statement ok
INSERT INTO rects(w, h) VALUES (3, 4), (5, 6);

query I nosort
SELECT area FROM rects ORDER BY area;
----
12
30
`;

// ─── Build & Execution Helpers ───────────────────────────────────────────────

async function fileExists(path) {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function runSyncOrThrow(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(' ')} failed (exit ${res.status}):\n${res.stderr || res.stdout || '(no output)'}`,
    );
  }
  return res.stdout;
}

function getTclBuildFlags() {
  if (process.platform === 'darwin') {
    const sdkFromEnv = process.env.SDKROOT?.trim();
    const sdk = sdkFromEnv && existsSync(join(sdkFromEnv, 'System', 'Library', 'Frameworks', 'Tcl.framework', 'Headers'))
      ? sdkFromEnv
      : runSyncOrThrow('xcrun', ['--sdk', 'macosx', '--show-sdk-path']).trim();
    const frameworkHeaders = join(sdk, 'System', 'Library', 'Frameworks', 'Tcl.framework', 'Headers');
    return {
      cflags: ['-isysroot', sdk, `-I${frameworkHeaders}`],
      ldflags: ['-isysroot', sdk, '-framework', 'Tcl'],
    };
  }
  // Linux / Unix: try pkg-config tcl, then fallback to -ltcl
  const pkg = spawnSync('pkg-config', ['--cflags', '--libs', 'tcl'], { encoding: 'utf8' });
  if (pkg.status === 0 && pkg.stdout.trim()) {
    const tokens = pkg.stdout.trim().split(/\s+/);
    return {
      cflags: tokens.filter(t => t.startsWith('-I') || t.startsWith('-D')),
      ldflags: tokens.filter(t => t.startsWith('-L') || t.startsWith('-l') || t.startsWith('-Wl,')),
    };
  }
  return {
    cflags: ['-I/usr/include/tcl', '-I/usr/include/tcl8.6'],
    ldflags: ['-ltcl', '-lm', '-lpthread', '-ldl'],
  };
}

function getSharedLibExt() {
  return process.platform === 'darwin' ? '.dylib' : '.so';
}

async function resolveReferenceLibrary(sourceDir) {
  const buildDir = join(sourceDir, '.lore-compdb');
  const ext = getSharedLibExt();
  const shared = join(buildDir, `libsqlite3${ext}`);
  const staticLib = join(buildDir, 'libsqlite3.a');
  const headerDir = (await fileExists(join(sourceDir, 'generated', 'sqlite3.h')))
    ? join(sourceDir, 'generated')
    : buildDir;
  if (!(await fileExists(join(headerDir, 'sqlite3.h')))) {
    throw new Error(
      `Reference sqlite3.h not found in ${headerDir}. Run 'node prepare-sqlite-source.mjs' first.`,
    );
  }
  if (await fileExists(shared)) {
    return { libPath: shared, libDir: buildDir, isShared: true, headerDir };
  }
  if (await fileExists(staticLib)) {
    return { libPath: staticLib, libDir: buildDir, isShared: false, headerDir };
  }
  throw new Error(
    `Reference C libsqlite3 not found in ${buildDir}. Run 'node prepare-sqlite-source.mjs' first.`,
  );
}

async function buildAndResolveRustCapiLibrary(targetDir) {
  runSyncOrThrow('cargo', ['build', '--workspace'], { cwd: targetDir });

  const cargoTargetDir = process.env.CARGO_TARGET_DIR?.trim()
    ? resolve(targetDir, process.env.CARGO_TARGET_DIR.trim())
    : join(targetDir, 'target');
  const debugDir = join(cargoTargetDir, 'debug');
  const ext = getSharedLibExt();
  const candidates = [
    join(debugDir, `libsqlite3_capi${ext}`),
    join(debugDir, `libsqlite3${ext}`),
    join(debugDir, 'libsqlite3_capi.a'),
    join(debugDir, 'libsqlite3.a'),
  ];

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return {
        libPath: candidate,
        libDir: dirname(candidate),
        isShared: candidate.endsWith(ext),
      };
    }
  }

  // Fallback: scan <cargoTargetDir>/debug for any lib*sqlite*capi* library
  if (await fileExists(debugDir)) {
    const entries = await readdir(debugDir);
    const match = entries.find(name => /^lib.*sqlite.*capi.*\.(?:dylib|so|a)$/.test(name));
    if (match) {
      const full = join(debugDir, match);
      return { libPath: full, libDir: debugDir, isShared: match.endsWith(ext) };
    }
  }

  throw new Error(
    `Built Cargo workspace in ${targetDir}, but no C-ABI library ` +
    `(libsqlite3_capi${ext}/.a or libsqlite3${ext}/.a) was found under ${debugDir}.`,
  );
}

async function buildOracleRunners({ workDir, label, sourceDir, headerDir, libPath, libDir, isShared }) {
  const binDir = join(workDir, `runners-${label}`);
  await mkdir(binDir, { recursive: true });

  const tclMainSrc = join(binDir, 'sqlite_oracle_tcl_main.c');
  const sltMainSrc = join(binDir, 'sqlite_oracle_slt.c');
  const tclPreludePath = join(binDir, 'oracle_prelude.tcl');
  const builtinSltPath = join(binDir, 'builtin_core.sqllogictest');

  await writeFile(tclMainSrc, ORACLE_TCL_MAIN_C);
  await writeFile(sltMainSrc, ORACLE_SLT_MAIN_C);
  await writeFile(tclPreludePath, ORACLE_TCL_PRELUDE);
  await writeFile(builtinSltPath, BUILTIN_SQLLOGICTEST);

  const { cflags, ldflags } = getTclBuildFlags();
  const tclSqliteSrc = join(sourceDir, 'src', 'tclsqlite.c');
  if (!(await fileExists(tclSqliteSrc))) {
    throw new Error(`Upstream src/tclsqlite.c not found at ${tclSqliteSrc}`);
  }

  const extraLibs = process.platform === 'darwin'
    ? ['-lz', '-lm', '-lpthread']
    : ['-lz', '-lm', '-lpthread', '-ldl'];
  const rpathArgs = isShared
    ? (process.platform === 'darwin' ? [`-Wl,-rpath,${libDir}`] : [`-Wl,-rpath,${libDir}`])
    : [];

  const tclBin = join(binDir, `sqlite-oracle-tcl-${label}`);
  const sltBin = join(binDir, `sqlite-oracle-slt-${label}`);

  // Link the exact same tclsqlite.c + public-API main against the selected libsqlite3
  runSyncOrThrow('clang', [
    '-O2',
    `-I${headerDir}`,
    ...cflags,
    tclMainSrc,
    tclSqliteSrc,
    libPath,
    ...rpathArgs,
    ...ldflags,
    ...extraLibs,
    '-o', tclBin,
  ], { cwd: binDir });

  // Link the exact same sqllogictest runner against the selected libsqlite3
  runSyncOrThrow('clang', [
    '-O2',
    `-I${headerDir}`,
    ...(process.platform === 'darwin' ? cflags.slice(0, 2) : []),
    sltMainSrc,
    libPath,
    ...rpathArgs,
    ...extraLibs,
    '-o', sltBin,
  ], { cwd: binDir });

  return { tclBin, sltBin, tclPreludePath, builtinSltPath, binDir, libDir };
}

async function discoverCandidateTclTests(sourceDir, opts) {
  if (opts.explicitTests.length > 0) {
    return opts.explicitTests.map(name => (name.endsWith('.test') ? name : `${name}.test`));
  }
  const testDir = join(sourceDir, 'test');
  const entries = (await readdir(testDir)).filter(f => f.endsWith('.test')).sort();
  if (opts.suite === 'smoke') {
    const available = new Set(entries);
    return SMOKE_TCL_TESTS.filter(name => available.has(name));
  }
  return entries.filter(name => !EXCLUDED_TCL_PATTERNS.some(re => re.test(name)));
}

function runSingleTclTest({ tclBin, tclPreludePath, testPath, testName, workDir, libDir, timeoutMs }) {
  return new Promise((resolvePromise) => {
    const start = Date.now();
    const env = { ...process.env };
    if (process.platform === 'darwin') {
      env.DYLD_LIBRARY_PATH = libDir + (env.DYLD_LIBRARY_PATH ? `:${env.DYLD_LIBRARY_PATH}` : '');
    } else {
      env.LD_LIBRARY_PATH = libDir + (env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : '');
    }

    const child = spawn(tclBin, [tclPreludePath, testPath], {
      cwd: workDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    child.stdout.on('data', chunk => {
      if (stdout.length < 256 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8');
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - start;
      const summaryMatch = /(\d+)\s+errors?\s+out\s+of\s+(\d+)\s+tests?/i.exec(stdout);
      const reportedErrors = summaryMatch ? Number(summaryMatch[1]) : undefined;
      const reportedTests = summaryMatch ? Number(summaryMatch[2]) : undefined;
      const scriptError = stderr.includes('ORACLE_SCRIPT_ERROR:') || stderr.includes('ORACLE_PROBE_ERROR:');
      const passed = !timedOut && code === 0 && !scriptError && (reportedErrors === undefined || reportedErrors === 0) && (reportedTests === undefined || reportedTests > 0);
      const assertionFailureLines = stdout
        .split(/\r?\n/)
        .filter(line => line.startsWith('! '))
        .slice(0, 4)
        .map(line => (line.length > 240 ? `${line.slice(0, 240)}...` : line));
      resolvePromise({
        testName,
        passed,
        exitCode: code,
        timedOut,
        durationMs,
        reportedTests: reportedTests ?? 0,
        reportedErrors: reportedErrors ?? (passed ? 0 : 1),
        scriptError,
        failureExcerpt: assertionFailureLines.join(' | '),
        stderr: stderr.trim(),
        stdoutTail: stdout.trim().split(/\r?\n/).slice(-12).join('\n'),
      });
    });
  });
}

async function runTclSuite({ runners, sourceDir, testNames, scratchRoot, jobs, timeoutMs }) {
  const results = new Array(testNames.length);
  let nextIdx = 0;

  async function worker(workerId) {
    while (true) {
      const idx = nextIdx++;
      if (idx >= testNames.length) return;
      const testName = testNames[idx];
      const testPath = join(sourceDir, 'test', testName);
      const testWorkDir = join(scratchRoot, `w${workerId}-${idx}`);
      await rm(testWorkDir, { recursive: true, force: true });
      await mkdir(testWorkDir, { recursive: true });
      try {
        results[idx] = await runSingleTclTest({
          tclBin: runners.tclBin,
          tclPreludePath: runners.tclPreludePath,
          testPath,
          testName,
          workDir: testWorkDir,
          libDir: runners.libDir,
          timeoutMs,
        });
      } finally {
        await rm(testWorkDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  const workerCount = Math.min(jobs, Math.max(1, testNames.length));
  await Promise.all(Array.from({ length: workerCount }, (_, i) => worker(i)));
  return results;
}

async function collectSltFiles(builtinSltPath, sqllogictestDir) {
  const files = [builtinSltPath];
  if (sqllogictestDir && (await fileExists(sqllogictestDir))) {
    async function walk(dir) {
      const entries = await readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name.startsWith('.')) continue;
          await walk(full);
        } else if (entry.isFile() && (entry.name.endsWith('.test') || entry.name.endsWith('.sqllogictest'))) {
          files.push(full);
        }
      }
    }
    await walk(sqllogictestDir);
  }
  return files;
}

function runSltSuite({ runners, sltFiles }) {
  const env = { ...process.env };
  if (process.platform === 'darwin') {
    env.DYLD_LIBRARY_PATH = runners.libDir + (env.DYLD_LIBRARY_PATH ? `:${env.DYLD_LIBRARY_PATH}` : '');
  } else {
    env.LD_LIBRARY_PATH = runners.libDir + (env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : '');
  }
  const res = spawnSync(runners.sltBin, sltFiles, {
    cwd: runners.binDir,
    env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const match = /SLT_SUMMARY checks=(\d+) failures=(\d+)/.exec(res.stdout || '');
  return {
    passed: res.status === 0 && match !== null && Number(match[2]) === 0,
    exitCode: res.status,
    checks: match ? Number(match[1]) : 0,
    failures: match ? Number(match[2]) : 1,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

// ─── Capture & Differential Flows ────────────────────────────────────────────

function resolveWorkDir(oracleDir, label) {
  const tmpRoot = process.env.TMPDIR?.trim();
  if (tmpRoot) {
    return join(tmpRoot, `sqlite-oracle-${label}-${process.pid}`);
  }
  return join(oracleDir, `.work-${label}`);
}

async function runReferenceCapture(opts) {
  await mkdir(opts.oracleDir, { recursive: true });
  const workDir = resolveWorkDir(opts.oracleDir, 'ref');
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });

  try {
    const refLib = await resolveReferenceLibrary(opts.sourceDir);
    const runners = await buildOracleRunners({
      workDir,
      label: 'ref',
      sourceDir: opts.sourceDir,
      headerDir: refLib.headerDir,
      libPath: refLib.libPath,
      libDir: refLib.libDir,
      isShared: refLib.isShared,
    });

    const candidateTests = await discoverCandidateTclTests(opts.sourceDir, opts);
    console.log(
      `Capturing SQLite C reference baseline (${candidateTests.length} candidate Tcl test file(s), ` +
      `suite=${opts.suite}, jobs=${opts.jobs})...`,
    );

    const scratchRoot = join(workDir, 'tcl-runs');
    await mkdir(scratchRoot, { recursive: true });
    const tclResults = await runTclSuite({
      runners,
      sourceDir: opts.sourceDir,
      testNames: candidateTests,
      scratchRoot,
      jobs: opts.jobs,
      timeoutMs: opts.testTimeoutMs,
    });

    const passingTcl = tclResults.filter(r => r.passed && r.reportedTests > 0);
    const skippedOrIncompatible = tclResults.filter(r => !r.passed || r.reportedTests === 0);
    const totalAssertions = passingTcl.reduce((sum, r) => sum + r.reportedTests, 0);

    if (passingTcl.length === 0) {
      const sample = skippedOrIncompatible.slice(0, 5)
        .map(r => `${r.testName}: ${r.stderr || r.stdoutTail}`).join('\n');
      throw new Error(`Reference C Tcl test capture produced 0 passing test files!\n${sample}`);
    }

    const sltFiles = await collectSltFiles(runners.builtinSltPath, opts.sqllogictestDir);
    const sltResult = runSltSuite({ runners, sltFiles });
    if (!sltResult.passed) {
      throw new Error(`Reference C sqllogictest suite failed:\n${sltResult.stderr || sltResult.stdout}`);
    }

    let gitCommit = 'unknown';
    try {
      gitCommit = runSyncOrThrow('git', ['-C', opts.sourceDir, 'rev-parse', 'HEAD']).trim();
    } catch { /* non-git checkout */ }
    const sqliteVersion = (await readFile(join(opts.sourceDir, 'VERSION'), 'utf8').catch(() => 'unknown')).trim();

    const baseline = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      sqliteVersion,
      gitCommit,
      suite: opts.suite,
      tcl: {
        candidateCount: candidateTests.length,
        passingFileCount: passingTcl.length,
        excludedIncompatibleCount: skippedOrIncompatible.length,
        totalAssertions,
        passingFiles: passingTcl.map(r => ({
          name: r.testName,
          assertions: r.reportedTests,
          durationMs: r.durationMs,
        })),
      },
      sqllogictest: {
        fileCount: sltFiles.length,
        checks: sltResult.checks,
        externalDir: opts.sqllogictestDir || null,
        corpusSha256: createHash('sha256').update(BUILTIN_SQLLOGICTEST).digest('hex'),
      },
    };

    const baselinePath = join(opts.oracleDir, 'reference-baseline.json');
    await writeFile(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);

    console.log(
      `Reference C baseline captured: ${passingTcl.length}/${candidateTests.length} upstream Tcl test files ` +
      `(${totalAssertions} assertions) + ${sltResult.checks} sqllogictest checks PASSED. ` +
      `Manifest: ${baselinePath}`,
    );
    return baseline;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function deriveTclFamilyPrefix(testName) {
  const stem = testName.replace(/\.test$/i, '').toLowerCase();
  const firstToken = stem.split(/[_-]+/)[0] || stem;
  const versioned = /^([a-z]{2,}\d+)[a-z]/.exec(firstToken);
  if (versioned) return versioned[1];
  const stripped = firstToken.replace(/\d+$/, '');
  return stripped.length >= 2 ? stripped : firstToken;
}

function formatGroupedTclFailures(tclFailures, scriptPath) {
  const MAX_GROUPED_CHARS = 24 * 1024;
  const MAX_FILES_PER_BUCKET = 40;
  const lines = [`  Grouped failing Tcl test files (${tclFailures.length} total):`];
  let totalChars = lines[0].length;

  const pushBounded = (line) => {
    if (totalChars + line.length + 1 > MAX_GROUPED_CHARS) return false;
    lines.push(line);
    totalChars += line.length + 1;
    return true;
  };

  const formatBucket = (label, files) => {
    const shown = files.slice(0, MAX_FILES_PER_BUCKET);
    const extra = files.length > shown.length ? `, ... (+${files.length - shown.length} more)` : '';
    return `    ${label} (${files.length}): ${shown.join(', ')}${extra}`;
  };

  const timedOutNames = tclFailures.filter(f => f.timedOut).map(f => f.testName).sort();
  if (timedOutNames.length > 0) {
    pushBounded(formatBucket('Timed out', timedOutNames));
  }

  const byFamily = new Map();
  for (const f of tclFailures) {
    const fam = deriveTclFamilyPrefix(f.testName);
    let list = byFamily.get(fam);
    if (!list) {
      list = [];
      byFamily.set(fam, list);
    }
    list.push(f.testName);
  }

  const sortedFamilies = [...byFamily.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  );

  let omittedBuckets = 0;
  for (const [fam, files] of sortedFamilies) {
    files.sort();
    if (!pushBounded(formatBucket(`${fam}*`, files))) {
      omittedBuckets += 1;
    }
  }
  if (omittedBuckets > 0) {
    lines.push(`    ... (${omittedBuckets} additional family bucket(s) omitted for brevity)`);
  }

  const sampleTest = tclFailures[0]?.testName || 'select1.test';
  lines.push(`  Fast single-test repro: node ${scriptPath} --differential --tests ${sampleTest}`);
  return lines.join('\n');
}

async function runDifferentialCheck(opts) {
  const baselinePath = join(opts.oracleDir, 'reference-baseline.json');

  let baseline;
  if (opts.verifyReference || !(await fileExists(baselinePath))) {
    baseline = await runReferenceCapture(opts);
  } else {
    baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
  }

  const refLib = await resolveReferenceLibrary(opts.sourceDir);
  const rustLib = await buildAndResolveRustCapiLibrary(opts.targetDir);

  const workDir = resolveWorkDir(opts.oracleDir, 'rust');
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });

  try {
    const runners = await buildOracleRunners({
      workDir,
      label: 'rust',
      sourceDir: opts.sourceDir,
      headerDir: refLib.headerDir,
      libPath: rustLib.libPath,
      libDir: rustLib.libDir,
      isShared: rustLib.isShared,
    });

    const testNames = opts.explicitTests.length > 0
      ? opts.explicitTests.map(name => (name.endsWith('.test') ? name : `${name}.test`))
      : baseline.tcl.passingFiles.map(f => f.name);

    console.log(
      `Running differential SQLite verification against Rust C-ABI bindings (${rustLib.libPath}): ` +
      `${testNames.length} upstream Tcl test files + sqllogictest...`,
    );

    const scratchRoot = join(workDir, 'tcl-runs');
    await mkdir(scratchRoot, { recursive: true });
    const rustTclResults = await runTclSuite({
      runners,
      sourceDir: opts.sourceDir,
      testNames,
      scratchRoot,
      jobs: opts.jobs,
      timeoutMs: opts.testTimeoutMs,
    });

    const expectedByName = new Map(baseline.tcl.passingFiles.map(f => [f.name, f.assertions]));
    const tclFailures = [];
    let passedAssertions = 0;

    for (const r of rustTclResults) {
      const expectedAssertions = expectedByName.get(r.testName);
      if (!r.passed) {
        tclFailures.push(r);
      } else if (expectedAssertions !== undefined && r.reportedTests < expectedAssertions) {
        tclFailures.push({
          ...r,
          passed: false,
          stderr: `Assertion count dropped: expected >=${expectedAssertions}, got ${r.reportedTests}`,
        });
      } else {
        passedAssertions += r.reportedTests;
      }
    }

    const sltFiles = await collectSltFiles(runners.builtinSltPath, opts.sqllogictestDir);
    const rustSltResult = runSltSuite({ runners, sltFiles });

    const ok = tclFailures.length === 0 && rustSltResult.passed && rustSltResult.checks >= baseline.sqllogictest.checks;
    if (!ok) {
      console.error(
        `Differential oracle FAILED: Tcl ${testNames.length - tclFailures.length}/${testNames.length} files passed ` +
        `(${tclFailures.length} failed); sqllogictest ${rustSltResult.passed ? 'PASSED' : 'FAILED'} ` +
        `(checks=${rustSltResult.checks}, failures=${rustSltResult.failures}).`,
      );
      for (const f of tclFailures.slice(0, 25)) {
        const stderrFirstLine = f.stderr ? f.stderr.split('\n')[0] : '';
        const reason = f.timedOut
          ? `timed out after ${opts.testTimeoutMs}ms`
          : f.failureExcerpt
            ? (f.scriptError && stderrFirstLine ? `${f.failureExcerpt} | ${stderrFirstLine}` : f.failureExcerpt)
            : stderrFirstLine || (f.stdoutTail ? f.stdoutTail.split('\n')[0] : '') || `exit code ${f.exitCode}`;
        console.error(`  [TCL FAIL] ${f.testName} (errors=${f.reportedErrors}/${f.reportedTests}): ${reason}`);
      }
      if (tclFailures.length > 25) {
        console.error(`  ... (${tclFailures.length - 25} more failing Tcl test files)`);
      }
      if (tclFailures.length > 0) {
        console.error(formatGroupedTclFailures(tclFailures, fileURLToPath(import.meta.url)));
      }
      if (!rustSltResult.passed) {
        console.error('  [SLT FAIL]\n' + (rustSltResult.stderr || rustSltResult.stdout).split('\n').slice(0, 20).join('\n'));
      }
      return false;
    }

    console.log(
      `Differential oracle PASSED: ${testNames.length}/${testNames.length} upstream Tcl test files ` +
      `(${passedAssertions} assertions) + ${rustSltResult.checks} sqllogictest checks matched C reference!`,
    );
    return true;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let allPassed = true;

  if (opts.policy) {
    const ok = await runPolicyCheck(opts.targetDir);
    if (!ok) allPassed = false;
  }

  if (opts.capture) {
    await runReferenceCapture(opts);
  }

  if (opts.differential) {
    const ok = await runDifferentialCheck(opts);
    if (!ok) allPassed = false;
  }

  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
