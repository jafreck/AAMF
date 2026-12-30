import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  CONTAINED_UNSAFE_CRATE,
  TRANSITIVE_PROHIBITED_CRATES,
  auditCandidateWorkspace,
} from '../../examples/postgres/oracle/audit.ts';
import { MismatchError, SetupError } from '../../examples/postgres/oracle/errors.ts';
import { DEFAULT_FUZZ_SEED, generateFuzzWorkload } from '../../examples/postgres/oracle/fuzzer.ts';
import { SCENARIO_CATALOG, selectScenarios } from '../../examples/postgres/oracle/oracle.ts';
import {
  compareOutcomes,
  encodeCancelRequest,
  encodeStartupMessage,
  parseDataRow,
  parseErrorFields,
  parseParameterDescription,
  parseRowDescription,
} from '../../examples/postgres/oracle/pgwire.ts';
import { PINNED_REFERENCE, verifyReferenceIdentity } from '../../examples/postgres/oracle/reference.ts';
import {
  discoverCAbiExclusions,
  stripRegressLibFromTestSetup,
  usesCSharedLibrary,
} from '../../examples/postgres/oracle/scenarios/reference-suites.ts';
import { formatSltResult, parseSltScript } from '../../examples/postgres/oracle/slt.ts';
import { COVERAGE_CATEGORIES, type ExecFn, type QueryOutcome } from '../../examples/postgres/oracle/types.ts';
import { load } from '../../src/config.ts';
import { checkCapabilities } from '../../src/languages/index.ts';

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createValidWorkspace(root: string): Promise<void> {
  await mkdir(join(root, 'crates', 'pg-core', 'src'), { recursive: true });
  await mkdir(join(root, 'crates', 'pg-sys-io', 'src'), { recursive: true });
  await mkdir(join(root, 'crates', 'pg-ctl', 'src'), { recursive: true });
  await writeFile(
    join(root, 'Cargo.toml'),
    '[workspace]\nmembers = ["crates/pg-core", "crates/pg-sys-io", "crates/pg-ctl"]\nresolver = "2"\n',
  );
  await writeFile(
    join(root, 'Cargo.lock'),
    [
      'version = 4',
      '',
      '[[package]]',
      'name = "pg-core"',
      'version = "0.1.0"',
      '',
      '[[package]]',
      'name = "pg-sys-io"',
      'version = "0.1.0"',
      '',
      '[[package]]',
      'name = "pg-ctl"',
      'version = "0.1.0"',
      '',
      '[[package]]',
      'name = "aws-lc-sys"',
      'version = "0.25.0"',
      '',
      '[[package]]',
      'name = "linux-raw-sys"',
      'version = "0.6.0"',
      '',
      '[[package]]',
      'name = "zstd-sys"',
      'version = "2.0.13"',
      '',
      '[[package]]',
      'name = "core-foundation-sys"',
      'version = "0.8.7"',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(root, 'crates', 'pg-core', 'Cargo.toml'),
    '[package]\nname = "pg-core"\nversion = "0.1.0"\nedition = "2021"\n',
  );
  await writeFile(
    join(root, 'crates', 'pg-core', 'src', 'lib.rs'),
    [
      '#![forbid(unsafe_code)]',
      'pub fn version() -> u32 { 19 }',
      '#[cfg(all(test, unix))]',
      'mod tests {',
      '    use std::process::Command;',
      '    pub fn helper() { let _ = Command::new("true"); }',
      '}',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(root, 'crates', 'pg-sys-io', 'Cargo.toml'),
    `[package]\nname = "${CONTAINED_UNSAFE_CRATE}"\nversion = "0.1.0"\nedition = "2021"\n`,
  );
  await writeFile(
    join(root, 'crates', 'pg-sys-io', 'src', 'lib.rs'),
    [
      '#![deny(unsafe_code)]',
      'use std::process::Command;',
      '#[allow(unsafe_code)]',
      'pub extern "C" fn handle_sig(_sig: i32) {}',
      '#[allow(unsafe_code)]',
      'pub fn sync_marker() -> i32 {',
      '    unsafe { 0 }',
      '}',
      'pub fn run_program(cmd: &str) -> Command { Command::new(cmd) }',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(root, 'crates', 'pg-ctl', 'Cargo.toml'),
    '[package]\nname = "pg-ctl"\nversion = "0.1.0"\nedition = "2021"\n',
  );
  await writeFile(
    join(root, 'crates', 'pg-ctl', 'src', 'main.rs'),
    '#![forbid(unsafe_code)]\nuse std::process::Command;\nfn main() { let _ = Command::new("postgres"); }\n',
  );
}

describe('postgres example config and oracle', () => {
  it('loads migration.config.json cleanly and keeps policy synced with audit.ts', () => {
    const spec = load(resolve('examples/postgres/migration.config.json'));
    expect(() => checkCapabilities(spec)).not.toThrow();
    expect(spec.name).toBe('postgres-rs');
    expect(spec.source.languages).toEqual(['c']);
    expect(spec.source.include).toContain('src/fe_utils/**');
    expect(spec.source.exclude).not.toContain('src/backend/utils/adt/xml.c');
    expect(spec.source.exclude).not.toContain('src/backend/libpq/be-secure-openssl.c');
    expect(spec.source.exclude).toContain('src/backend/jit/llvm');
    expect(spec.source.assets.some(asset => asset.path.endsWith('.h'))).toBe(false);
    const assetPaths = new Set(spec.source.assets.map(asset => asset.path));
    expect(assetPaths.has('src/pl/plpgsql/src/pl_gram.y')).toBe(true);
    expect(assetPaths.has('src/backend/catalog/system_views.sql')).toBe(true);
    expect(assetPaths.has('src/backend/catalog/information_schema.sql')).toBe(true);
    expect(assetPaths.has('src/backend/utils/misc/guc_parameters.dat')).toBe(true);
    expect(assetPaths.has('src/timezone/data/tzdata.zi')).toBe(true);
    const indexerCmd = spec.source.indexing.indexers.c?.args?.join(' ') ?? '';
    expect(indexerCmd).toContain('-Dssl=openssl');
    expect(indexerCmd).toContain('-Dlibxml=enabled');
    expect(spec.target.oracle?.network).toBe('loopback');
    expect(spec.target.oracle?.timeoutMs).toBe(14_400_000);
    expect(spec.agents.runtime).toBe('antigravity');
    expect(spec.agents.concurrency).toBe(6);
    expect(spec.agents.models.planner?.effort).toBe('xhigh');
    expect(spec.agents.models.escalate?.onAttempt).toBe(3);
    expect(spec.budgets.maxRepairAttempts).toBe(80);
    expect(spec.budgets.maxReplans).toBe(35);
    expect(spec.checks.review).toBe('unit');
    expect(spec.target.commands.lint).toEqual({
      workspace: 'cargo clippy --workspace --all-targets --all-features --locked -- -D warnings -D clippy::undocumented_unsafe_blocks',
      unit: 'cargo clippy -p {unit} --all-targets --all-features --locked -- -D warnings -D clippy::undocumented_unsafe_blocks',
    });
    expect(spec.policy.prohibitedDependencies).toEqual([...TRANSITIVE_PROHIBITED_CRATES].sort());
    expect(spec.policy.prohibitedDependencies).not.toContain('nix');
    expect(spec.policy.prohibitedDependencies).not.toContain('zstd-sys');
    expect(spec.policy.prohibitedDependencies).toContain('sqlx-postgres');
  });

  it('audits contained-unsafe policy across workspace crates and Cargo.lock', async () => {
    const root = await makeTempDir('pg-audit-ok-');
    await createValidWorkspace(root);
    const summary = await auditCandidateWorkspace(root);
    expect(summary.rustFiles).toBe(3);
    expect(summary.crateRoots).toBe(3);
    expect(summary.containedUnsafeFiles).toBe(1);

    await writeFile(
      join(root, 'crates', 'pg-core', 'src', 'lib.rs'),
      '#![forbid(unsafe_code)]\npub fn bad() { unsafe {} }\n',
    );
    await expect(auditCandidateWorkspace(root)).rejects.toThrow(MismatchError);

    await createValidWorkspace(root);
    await writeFile(
      join(root, 'crates', 'pg-core', 'src', 'lib.rs'),
      '#![forbid(unsafe_code)]\npub extern "C" fn bad() {}\n',
    );
    await expect(auditCandidateWorkspace(root)).rejects.toThrow(MismatchError);

    await createValidWorkspace(root);
    await writeFile(
      join(root, 'crates', 'pg-sys-io', 'src', 'lib.rs'),
      '#![allow(unsafe_code)]\npub fn bad() { unsafe {} }\n',
    );
    await expect(auditCandidateWorkspace(root)).rejects.toThrow(MismatchError);

    await createValidWorkspace(root);
    await writeFile(
      join(root, 'crates', 'pg-sys-io', 'src', 'lib.rs'),
      '#![deny(unsafe_code)]\nextern "C" { fn abort(); }\n',
    );
    await expect(auditCandidateWorkspace(root)).rejects.toThrow(MismatchError);

    await createValidWorkspace(root);
    await writeFile(
      join(root, 'crates', 'pg-core', 'src', 'lib.rs'),
      '#![forbid(unsafe_code)]\nuse std::process::Command;\npub fn bad() { let _ = Command::new("sh"); }\n',
    );
    await expect(auditCandidateWorkspace(root)).rejects.toThrow(MismatchError);

    await createValidWorkspace(root);
    await writeFile(
      join(root, 'crates', 'pg-core', 'build.rs'),
      'fn main() {}\n',
    );
    await expect(auditCandidateWorkspace(root)).rejects.toThrow(MismatchError);
    await rm(join(root, 'crates', 'pg-core', 'build.rs'), { force: true });

    await createValidWorkspace(root);
    await writeFile(
      join(root, 'Cargo.lock'),
      'version = 4\n\n[[package]]\nname = "datafusion"\nversion = "43.0.0"\n',
    );
    await expect(auditCandidateWorkspace(root)).rejects.toThrow(MismatchError);

    await createValidWorkspace(root);
    await writeFile(
      join(root, 'Cargo.lock'),
      'version = 4\n\n[[package]]\nname = "libxml-sys"\nversion = "0.1.0"\n',
    );
    await expect(auditCandidateWorkspace(root)).rejects.toThrow(MismatchError);
  });

  it('strips regresslib C functions from test_setup and dynamically detects C-ABI tests', async () => {
    const sampleSetup = [
      'CREATE TABLE INT4_TBL(f1 int4);',
      'CREATE FUNCTION binary_coercible(oid, oid)',
      '    RETURNS bool',
      "    AS :'regresslib', 'binary_coercible'",
      '    LANGUAGE C STRICT STABLE PARALLEL SAFE;',
      'CREATE FUNCTION fipshash(text)',
      '    RETURNS text',
      "    RETURN substr(encode(sha256($1::bytea), 'hex'), 1, 32);",
    ].join('\n');
    const stripped = stripRegressLibFromTestSetup(sampleSetup);
    expect(stripped).toContain('CREATE TABLE INT4_TBL(f1 int4);');
    expect(stripped).toContain('CREATE FUNCTION fipshash(text)');
    expect(stripped).not.toContain('binary_coercible');
    expect(stripped).not.toContain('LANGUAGE C');

    expect(usesCSharedLibrary("CREATE FUNCTION f() RETURNS int AS :'regresslib', 'f' LANGUAGE C;")).toBe(true);
    expect(usesCSharedLibrary('SELECT xpath(\'/a\', xmlparse(document \'<a/>\'));')).toBe(false);

    const dir = await makeTempDir('pg-regress-scan-');
    await mkdir(join(dir, 'sql'), { recursive: true });
    await writeFile(join(dir, 'sql', 'xml.sql'), "SELECT xmlparse(document '<a/>');\n");
    await writeFile(join(dir, 'sql', 'indexing.sql'), 'CREATE INDEX i ON t (a);\n');
    await writeFile(join(dir, 'sql', 'create_function_c.sql'), "LOAD :'regresslib';\n");
    const excluded = await discoverCAbiExclusions(dir, 'test: test_setup xml indexing create_function_c\n', 'regress');
    expect([...excluded]).toEqual(['create_function_c']);
  });

  it('parses wire protocol frames and compares protocol completeness events', () => {
    const startup = encodeStartupMessage({ user: 'postgres', database: 'postgres' });
    expect(startup.readInt32BE(0)).toBe(startup.length);
    expect(startup.readInt32BE(4)).toBe(196608);

    const cancel = encodeCancelRequest(42, 999);
    expect(cancel.readInt32BE(0)).toBe(16);
    expect(cancel.readInt32BE(8)).toBe(42);
    expect(cancel.readInt32BE(12)).toBe(999);

    const paramDesc = Buffer.alloc(10);
    paramDesc.writeInt16BE(2, 0);
    paramDesc.writeUInt32BE(23, 2);
    paramDesc.writeUInt32BE(25, 6);
    expect(parseParameterDescription(paramDesc)).toEqual([23, 25]);

    const name = Buffer.from('col1\0', 'utf8');
    const meta = Buffer.alloc(18);
    meta.writeUInt32BE(0x80000001, 0);
    meta.writeInt16BE(1, 4);
    meta.writeUInt32BE(23, 6);
    meta.writeInt16BE(4, 10);
    meta.writeInt32BE(-1, 12);
    meta.writeInt16BE(0, 16);
    const count = Buffer.alloc(2);
    count.writeInt16BE(1, 0);
    const cols = parseRowDescription(Buffer.concat([count, name, meta]));
    expect(cols[0]?.tableOid).toBe(0x80000001);
    expect(cols[0]?.typeOid).toBe(23);

    const rowBuf = Buffer.alloc(2 + 4 + 2);
    rowBuf.writeInt16BE(1, 0);
    rowBuf.writeInt32BE(2, 2);
    rowBuf.write('19', 6, 'utf8');
    expect(parseDataRow(rowBuf, cols)).toEqual(['19']);

    const err = parseErrorFields(Buffer.from('SERROR\0VERROR\0C22012\0Mdivision by zero\0\0', 'utf8'));
    expect(err.sqlstate).toBe('22012');
    expect(err.message).toBe('division by zero');

    const base: QueryOutcome = {
      ok: true,
      results: [{ columns: cols, rows: [['19']], commandTag: 'SELECT 1', empty: false }],
      error: null,
      txStatus: 'I',
      suspended: false,
      notifications: [],
      protocolEvents: ['ParseComplete', 'BindComplete', 'CloseComplete'],
    };
    const missingEvents: QueryOutcome = { ...base, protocolEvents: [] };
    expect(compareOutcomes(base, base, { ordered: true, checkProtocolEvents: true })).toBeNull();
    expect(compareOutcomes(base, missingEvents, { ordered: true, checkProtocolEvents: true })).toContain(
      'Protocol events mismatch',
    );
  });

  it('parses sqllogictest core suite and formats deterministic hashes', async () => {
    const content = await readFile(resolve('examples/postgres/oracle/suites/sqllogictest-core.slt'), 'utf8');
    const records = parseSltScript(content, 'sqllogictest-core.slt');
    expect(records.length).toBeGreaterThan(10);
    const series = Array.from({ length: 15 }, (_, idx) => [String(idx + 1)]);
    const formatted = formatSltResult(series, 'I', 'nosort');
    expect(formatted.count).toBe(15);
    expect(formatted.hash).toBe('fca18e3023be1c0a6e14ca2003b1524a');
  });

  it('generates deterministic fuzzer workloads and catalogs all 6 categories', () => {
    const first = generateFuzzWorkload(DEFAULT_FUZZ_SEED, 24);
    const second = generateFuzzWorkload(DEFAULT_FUZZ_SEED, 24);
    expect(first).toEqual(second);
    expect(new Set(first.queries.map(q => q.kind))).toEqual(new Set(['tlp', 'norec', 'plan-equiv', 'differential']));

    expect(SCENARIO_CATALOG.length).toBe(18);
    const categories = new Set(SCENARIO_CATALOG.map(item => item.category));
    expect(categories).toEqual(new Set(COVERAGE_CATEGORIES));
    expect(selectScenarios({ unitId: 'wire' }).map(item => item.id)).toEqual(['wire-startup-and-protocol-v3']);
  });

  it('verifies reference PostgreSQL 19.0 identity and commit', () => {
    const okExec: ExecFn = (command, args) => {
      if (args.includes('--version')) {
        return { status: 0, signal: null, stdout: 'postgres (PostgreSQL) 19.0\n', stderr: '' };
      }
      if (command === 'git') {
        return { status: 0, signal: null, stdout: `${PINNED_REFERENCE.commit}\n`, stderr: '' };
      }
      return { status: 1, signal: null, stdout: '', stderr: 'unexpected' };
    };
    expect(verifyReferenceIdentity('/fake/postgres', '/fake/src', okExec)).toContain('19.0');

    const badVersion: ExecFn = () => ({ status: 0, signal: null, stdout: 'postgres (PostgreSQL) 17.2\n', stderr: '' });
    expect(() => verifyReferenceIdentity('/fake/postgres', null, badVersion)).toThrow(SetupError);
  });
});
