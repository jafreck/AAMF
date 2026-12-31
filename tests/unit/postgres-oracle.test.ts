import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  ALLOWED_SYS_CRATES,
  CONTAINED_UNSAFE_CRATE,
  TRANSITIVE_PROHIBITED_CRATES,
  auditCandidateWorkspace,
  isQuarantinedCrate,
} from '../../examples/postgres/oracle/audit.ts';
import { MismatchError, SetupError } from '../../examples/postgres/oracle/errors.ts';
import { SCENARIO_CATALOG, selectScenarios } from '../../examples/postgres/oracle/oracle.ts';
import {
  compareOutcomes,
  encodeCancelRequest,
  encodeStartupMessage,
  parseDataRow,
  parseErrorFields,
  parseParameterDescription,
  parseRowDescription,
  parseSaslMechanisms,
} from '../../examples/postgres/oracle/pgwire.ts';
import { PINNED_REFERENCE, verifyReferenceIdentity } from '../../examples/postgres/oracle/reference.ts';
import {
  discoverCompatibleTapTests,
  discoverInjectionPointExclusions,
  isIncompatibleTapTest,
  usesInjectionPoints,
} from '../../examples/postgres/oracle/scenarios/reference-suites.ts';
import { parseWalDumpRecords } from '../../examples/postgres/oracle/scenarios/storage.ts';
import {
  COVERAGE_CATEGORIES,
  REQUIRED_CANDIDATE_BINARIES,
  type ExecFn,
  type QueryOutcome,
} from '../../examples/postgres/oracle/types.ts';
import { load } from '../../src/config.ts';
import { deliverables } from '../../src/knowledge/assets.ts';
import { checkCapabilities } from '../../src/languages/index.ts';

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function fakeCargoMetadata(
  root: string,
  extraPackages: Array<{ id: string; name: string; manifest_path: string; targets?: Array<{ name?: string; kind: string[]; src_path: string }>; dependencies?: Array<{ name: string; path?: string | null }> }> = [],
  extraTargets: Array<{ name?: string; kind: string[]; src_path: string }> = [],
): ExecFn {
  const packages = [
    {
      id: 'postgres 0.1.0',
      name: 'postgres',
      manifest_path: join(root, 'crates', 'postgres', 'Cargo.toml'),
      targets: [{ name: 'postgres', kind: ['lib'], src_path: join(root, 'crates', 'postgres', 'src', 'lib.rs') }, ...extraTargets],
      dependencies: [],
    },
    {
      id: `${CONTAINED_UNSAFE_CRATE} 0.1.0`,
      name: CONTAINED_UNSAFE_CRATE,
      manifest_path: join(root, 'crates', 'pg-sys-io', 'Cargo.toml'),
      targets: [{ name: CONTAINED_UNSAFE_CRATE, kind: ['lib'], src_path: join(root, 'crates', 'pg-sys-io', 'src', 'lib.rs') }],
      dependencies: [],
    },
    {
      id: 'pg-ffi-ext 0.1.0',
      name: 'pg-ffi-ext',
      manifest_path: join(root, 'crates', 'pg-ffi-ext', 'Cargo.toml'),
      targets: [{ name: 'pg-ffi-ext', kind: ['lib'], src_path: join(root, 'crates', 'pg-ffi-ext', 'src', 'lib.rs') }],
      dependencies: [],
    },
    {
      id: 'pg-ctl 0.1.0',
      name: 'pg-ctl',
      manifest_path: join(root, 'crates', 'pg-ctl', 'Cargo.toml'),
      targets: [{ name: 'pg_ctl', kind: ['bin'], src_path: join(root, 'crates', 'pg-ctl', 'src', 'main.rs') }],
      dependencies: [],
    },
    {
      id: 'pg-initdb 0.1.0',
      name: 'pg-initdb',
      manifest_path: join(root, 'crates', 'pg-initdb', 'Cargo.toml'),
      targets: [{ name: 'initdb', kind: ['bin'], src_path: join(root, 'crates', 'pg-initdb', 'src', 'main.rs') }],
      dependencies: [],
    },
    { id: 'aws-lc-sys 0.25.0', name: 'aws-lc-sys', manifest_path: '/cargo/aws-lc-sys/Cargo.toml', targets: [], dependencies: [] },
    { id: 'linux-raw-sys 0.6.0', name: 'linux-raw-sys', manifest_path: '/cargo/linux-raw-sys/Cargo.toml', targets: [], dependencies: [] },
    { id: 'zstd-sys 2.0.13', name: 'zstd-sys', manifest_path: '/cargo/zstd-sys/Cargo.toml', targets: [], dependencies: [] },
    { id: 'llvm-sys 191.0.0', name: 'llvm-sys', manifest_path: '/cargo/llvm-sys/Cargo.toml', targets: [], dependencies: [] },
    { id: 'libgssapi-sys 0.2.0', name: 'libgssapi-sys', manifest_path: '/cargo/gss-sys/Cargo.toml', targets: [], dependencies: [] },
    { id: 'core-foundation-sys 0.8.7', name: 'core-foundation-sys', manifest_path: '/cargo/cf/Cargo.toml', targets: [], dependencies: [] },
    ...extraPackages,
  ];
  const payload = JSON.stringify({
    packages,
    workspace_members: ['postgres 0.1.0', `${CONTAINED_UNSAFE_CRATE} 0.1.0`, 'pg-ffi-ext 0.1.0', 'pg-ctl 0.1.0', 'pg-initdb 0.1.0'],
  });
  return () => ({ status: 0, signal: null, stdout: payload, stderr: '' });
}

async function createValidWorkspace(root: string): Promise<void> {
  await mkdir(join(root, 'crates', 'postgres', 'src'), { recursive: true });
  await mkdir(join(root, 'crates', 'pg-sys-io', 'src'), { recursive: true });
  await mkdir(join(root, 'crates', 'pg-ffi-ext', 'src'), { recursive: true });
  await mkdir(join(root, 'crates', 'pg-ctl', 'src'), { recursive: true });
  await mkdir(join(root, 'crates', 'pg-initdb', 'src'), { recursive: true });
  await writeFile(
    join(root, 'Cargo.toml'),
    '[workspace]\nmembers = ["crates/postgres", "crates/pg-sys-io", "crates/pg-ffi-ext", "crates/pg-ctl", "crates/pg-initdb"]\n',
  );
  await writeFile(join(root, 'Cargo.lock'), 'version = 4\n');
  await writeFile(
    join(root, 'crates', 'postgres', 'src', 'lib.rs'),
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
    join(root, 'crates', 'pg-sys-io', 'src', 'lib.rs'),
    [
      '#![deny(unsafe_code)]',
      'use std::process::Command;',
      '#[allow(unsafe_code)]',
      'pub extern "C" fn handle_sig(_sig: i32) {}',
      '#[allow(unsafe_code)]',
      'pub fn sync_marker() -> i32 { unsafe { 0 } }',
      'pub fn run_program(cmd: &str) -> Command { Command::new(cmd) }',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(root, 'crates', 'pg-ffi-ext', 'src', 'lib.rs'),
    [
      '#![deny(unsafe_code)]',
      '#[allow(unsafe_code)]',
      'extern "C" { fn dlopen_stub(); }',
      '#[allow(unsafe_code)]',
      'pub extern "C" fn pg_abi_shim() { unsafe { dlopen_stub(); } }',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(root, 'crates', 'pg-ctl', 'src', 'main.rs'),
    '#![forbid(unsafe_code)]\nuse std::process::Command;\nfn main() { let _ = Command::new("postgres"); }\n',
  );
  await writeFile(
    join(root, 'crates', 'pg-initdb', 'src', 'main.rs'),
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
    expect(spec.source.include).toContain('src/interfaces/libpq/**');
    expect(spec.source.include).toContain('src/pl/plperl/**');
    expect(spec.source.include).toContain('src/pl/plpython/**');
    expect(spec.source.include).toContain('src/pl/tcl/**');
    expect(spec.source.include).toContain('src/bin/**');
    expect(spec.source.include).toContain('contrib/**');
    expect(spec.source.exclude).not.toContain('src/bin/pg_walsummary');
    expect(spec.source.exclude).not.toContain('src/backend/jit/llvm');
    expect(spec.source.exclude).not.toContain('src/backend/libpq/be-secure-gssapi.c');
    expect(spec.source.exclude).not.toContain('src/backend/utils/mb/conversion_procs');
    expect(spec.source.exclude).not.toContain('contrib/hstore_plpython');
    expect(spec.source.exclude).not.toContain('contrib/sslinfo');
    expect(spec.source.exclude).toContain('src/include/port/win32*');
    expect(spec.source.exclude).toContain('src/backend/snowball/libstemmer');
    expect(spec.source.exclude).toContain('src/include/port/atomics');
    expect(spec.source.exclude).toContain('src/timezone/zic.c');
    expect(spec.source.assets.some(asset => asset.path.endsWith('.h'))).toBe(false);
    const assetPaths = new Set(spec.source.assets.map(asset => asset.path));
    expect(assetPaths.has('src/pl/plpgsql/src/pl_gram.y')).toBe(true);
    expect(assetPaths.has('src/backend/catalog/system_views.sql')).toBe(true);
    expect(assetPaths.has('src/backend/catalog/information_schema.sql')).toBe(true);
    expect(assetPaths.has('src/backend/utils/misc/guc_parameters.dat')).toBe(true);
    expect(assetPaths.has('src/include/catalog/pg_*.dat')).toBe(true);
    expect(assetPaths.has('src/backend/snowball/stopwords/*.stop')).toBe(true);
    expect(assetPaths.has('src/timezone/data/tzdata.zi')).toBe(true);
    expect(assetPaths.has('src/timezone/tznames/Default')).toBe(true);
    expect(assetPaths.has('src/backend/utils/mb/Unicode/*.map')).toBe(true);
    expect(assetPaths.has('contrib/*/*.control')).toBe(true);
    expect(assetPaths.has('contrib/*/*--*.sql')).toBe(true);
    expect(assetPaths.has('contrib/*/*.rules')).toBe(true);
    const expandedDeliverables = deliverables(spec, [
      'src/pl/plperl/plperl.control',
      'src/pl/plperl/plperl--1.0.sql',
      'src/pl/plpython/plpython3u.control',
      'src/pl/plpython/plpython3u--1.0.sql',
      'src/pl/tcl/pltcl.control',
      'src/pl/tcl/pltcl--1.0.sql',
      'src/include/catalog/pg_proc.dat',
      'src/backend/libpq/pg_hba.conf.sample',
      'src/backend/snowball/stopwords/english.stop',
      'src/timezone/tznames/America.txt',
      'src/backend/utils/mb/Unicode/utf8_to_win1252.map',
      'src/backend/tsearch/dicts/synonym_sample.syn',
      'contrib/pg_trgm/pg_trgm.control',
      'contrib/pg_trgm/pg_trgm--1.6.sql',
      'contrib/unaccent/unaccent.rules',
    ]);
    expect(expandedDeliverables).toContainEqual({
      source: 'src/pl/plperl/plperl.control',
      target: 'assets/postgres/plperl-control/plperl.control',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'src/pl/plpython/plpython3u--1.0.sql',
      target: 'assets/postgres/plpython-sql/plpython3u--1.0.sql',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'src/pl/tcl/pltcl.control',
      target: 'assets/postgres/pltcl-control/pltcl.control',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'src/pl/tcl/pltcl--1.0.sql',
      target: 'assets/postgres/pltcl-sql/pltcl--1.0.sql',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'src/include/catalog/pg_proc.dat',
      target: 'assets/postgres/catalog/pg_proc.dat',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'src/backend/utils/misc/postgresql.conf.sample',
      target: 'assets/postgres/conf/postgresql.conf.sample',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'src/backend/libpq/pg_hba.conf.sample',
      target: 'assets/postgres/conf/pg_hba.conf.sample',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'src/backend/snowball/stopwords/english.stop',
      target: 'assets/postgres/stopwords/english.stop',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'src/timezone/tznames/Default',
      target: 'assets/postgres/tznames/Default',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'src/timezone/tznames/America.txt',
      target: 'assets/postgres/tznames/America.txt',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'src/backend/utils/mb/Unicode/utf8_to_win1252.map',
      target: 'assets/postgres/encoding-maps/utf8_to_win1252.map',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'src/backend/tsearch/dicts/synonym_sample.syn',
      target: 'assets/postgres/tsearch-data/dicts/synonym_sample.syn',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'contrib/pg_trgm/pg_trgm.control',
      target: 'assets/postgres/contrib-control/pg_trgm/pg_trgm.control',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'contrib/pg_trgm/pg_trgm--1.6.sql',
      target: 'assets/postgres/contrib-sql/pg_trgm/pg_trgm--1.6.sql',
    });
    expect(expandedDeliverables).toContainEqual({
      source: 'contrib/unaccent/unaccent.rules',
      target: 'assets/postgres/contrib-rules/unaccent/unaccent.rules',
    });
    const indexerCmd = spec.source.indexing.indexers.c?.args?.join(' ') ?? '';
    expect(indexerCmd).toContain('-Dssl=openssl');
    expect(indexerCmd).toContain('-Dlibxml=enabled');
    expect(indexerCmd).toContain('-Dllvm=auto');
    expect(indexerCmd).toContain('-Dgssapi=auto');
    expect(indexerCmd).toContain('-Dpltcl=auto');
    expect(spec.target.oracle?.network).toBe('loopback');
    expect(spec.target.oracle?.timeoutMs).toBe(14_400_000);
    expect(spec.agents.runtime).toBe('antigravity');
    expect(spec.agents.concurrency).toBe(6);
    expect(spec.agents.models.planner?.effort).toBe('xhigh');
    expect(spec.agents.models.escalate?.onAttempt).toBe(3);
    expect(spec.budgets.maxRepairAttempts).toBe(80);
    expect(spec.budgets.maxReplans).toBe(35);
    expect(spec.checks.review).toBe('unit');
    expect(spec.policy.prohibitedDependencies).toEqual([...TRANSITIVE_PROHIBITED_CRATES].sort());
    expect(spec.policy.prohibitedDependencies).not.toContain('io-uring');
    expect(spec.policy.prohibitedDependencies).not.toContain('nix');
    expect(spec.policy.prohibitedDependencies).not.toContain('zstd-sys');
    expect(spec.policy.prohibitedDependencies).toContain('sqlx-postgres');
    expect(ALLOWED_SYS_CRATES.has('llvm-sys')).toBe(true);
    expect(ALLOWED_SYS_CRATES.has('libgssapi-sys')).toBe(true);
    expect(ALLOWED_SYS_CRATES.has('python3-sys')).toBe(true);
    expect(ALLOWED_SYS_CRATES.has('libperl-sys')).toBe(true);
    expect(ALLOWED_SYS_CRATES.has('tcl-sys')).toBe(true);
    expect(ALLOWED_SYS_CRATES.has('snowball-sys')).toBe(true);
    expect(REQUIRED_CANDIDATE_BINARIES).toContain('pg_walsummary');
    expect(isQuarantinedCrate('pg-sys-io')).toBe(true);
    expect(isQuarantinedCrate('pg-ffi-ext')).toBe(true);
    expect(isQuarantinedCrate('pg-ffi-libpq')).toBe(true);
    expect(isQuarantinedCrate('postgres')).toBe(false);
  });

  it('audits quarantined sys/ffi policy across workspace crates and cargo metadata', async () => {
    const root = await makeTempDir('pg-audit-ok-');
    await createValidWorkspace(root);
    const summary = await auditCandidateWorkspace(root, fakeCargoMetadata(root));
    expect(summary.rustFiles).toBe(5);
    expect(summary.crateRoots).toBe(5);
    expect(summary.containedUnsafeFiles).toBe(2);

    await writeFile(join(root, 'crates', 'postgres', 'src', 'lib.rs'), '#![forbid(unsafe_code)]\npub fn bad() { unsafe {} }\n');
    await expect(auditCandidateWorkspace(root, fakeCargoMetadata(root))).rejects.toThrow(MismatchError);

    await createValidWorkspace(root);
    await writeFile(join(root, 'crates', 'postgres', 'src', 'lib.rs'), '#![forbid(unsafe_code)]\npub extern "C" fn bad() {}\n');
    await expect(auditCandidateWorkspace(root, fakeCargoMetadata(root))).rejects.toThrow(MismatchError);

    await createValidWorkspace(root);
    await writeFile(join(root, 'crates', 'postgres', 'src', 'lib.rs'), '#![forbid(unsafe_code)]\nextern "C" { fn abort(); }\n');
    await expect(auditCandidateWorkspace(root, fakeCargoMetadata(root))).rejects.toThrow(MismatchError);

    await createValidWorkspace(root);
    await writeFile(join(root, 'crates', 'pg-sys-io', 'src', 'lib.rs'), '#![allow(unsafe_code)]\npub fn bad() { unsafe {} }\n');
    await expect(auditCandidateWorkspace(root, fakeCargoMetadata(root))).rejects.toThrow(MismatchError);

    await createValidWorkspace(root);
    await writeFile(join(root, 'crates', 'pg-ffi-ext', 'src', 'lib.rs'), 'extern "C" { fn abort(); }\n');
    await expect(auditCandidateWorkspace(root, fakeCargoMetadata(root))).rejects.toThrow(MismatchError);

    await createValidWorkspace(root);
    await writeFile(
      join(root, 'crates', 'postgres', 'src', 'lib.rs'),
      '#![forbid(unsafe_code)]\nuse std::process::Command;\npub fn bad() { let _ = Command::new("sh"); }\n',
    );
    await expect(auditCandidateWorkspace(root, fakeCargoMetadata(root))).rejects.toThrow(MismatchError);

    await createValidWorkspace(root);
    await expect(
      auditCandidateWorkspace(
        root,
        fakeCargoMetadata(root, [], [{ kind: ['custom-build'], src_path: join(root, 'crates', 'postgres', 'build.rs') }]),
      ),
    ).rejects.toThrow(MismatchError);

    await expect(
      auditCandidateWorkspace(
        root,
        fakeCargoMetadata(root, [{ id: 'datafusion 43.0.0', name: 'datafusion', manifest_path: '/cargo/df/Cargo.toml' }]),
      ),
    ).rejects.toThrow(MismatchError);

    await expect(
      auditCandidateWorkspace(
        root,
        fakeCargoMetadata(root, [{ id: 'libxml-sys 0.1.0', name: 'libxml-sys', manifest_path: '/cargo/xml/Cargo.toml' }]),
      ),
    ).rejects.toThrow(MismatchError);
  });

  it('keeps C extension tests enabled while excluding only injection_points and build-tree-only TAP scripts', async () => {
    expect(usesInjectionPoints('CREATE EXTENSION injection_points;\n')).toBe(true);
    expect(usesInjectionPoints("CREATE FUNCTION f() RETURNS int AS :'regresslib', 'f' LANGUAGE C;")).toBe(false);
    expect(isIncompatibleTapTest('CREATE EXTENSION injection_points;\n')).toBe(true);
    expect(isIncompatibleTapTest("command_ok(['pg_rewind', '-D', $dir]);\n")).toBe(false);

    const dir = await makeTempDir('pg-regress-scan-');
    await mkdir(join(dir, 'sql'), { recursive: true });
    await mkdir(join(dir, 't'), { recursive: true });
    await writeFile(join(dir, 'sql', 'create_function_c.sql'), "LOAD :'regresslib';\n");
    await writeFile(join(dir, 'sql', 'inj_test.sql'), 'CREATE EXTENSION injection_points;\n');
    const excluded = await discoverInjectionPointExclusions(dir, 'test: create_function_c inj_test\n', 'regress');
    expect([...excluded]).toEqual(['inj_test']);

    await writeFile(join(dir, 't', '001_rewind.pl'), "command_ok(['pg_rewind', '-D', $d]);\n");
    await writeFile(join(dir, 't', '002_inject.pl'), 'CREATE EXTENSION injection_points;\n');
    const tapFiltered = await discoverCompatibleTapTests(join(dir, 't'));
    expect(tapFiltered.included).toEqual([join(dir, 't', '001_rewind.pl')]);
    expect(tapFiltered.excluded).toEqual(['002_inject.pl']);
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

    const saslPayload = Buffer.concat([Buffer.from([0, 0, 0, 10]), Buffer.from('SCRAM-SHA-256\0SCRAM-SHA-256-PLUS\0\0', 'utf8')]);
    expect(parseSaslMechanisms(saslPayload)).toEqual(['SCRAM-SHA-256', 'SCRAM-SHA-256-PLUS']);

    expect(
      parseWalDumpRecords(
        'rmgr: XLOG        len (rec/tot):    114/   114, tx:          0, lsn: 0/01000028, prev 0/00000000, desc: CHECKPOINT_SHUTDOWN\n',
      ),
    ).toEqual(['XLOG|0/01000028|114/   114']);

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

    const rowBuf = Buffer.alloc(8);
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
    expect(compareOutcomes(base, missingEvents, { ordered: true, checkProtocolEvents: true })).toContain('Protocol events mismatch');
  });

  it('catalogs all scenarios and verifies reference PostgreSQL 19.0 identity', () => {
    expect(SCENARIO_CATALOG.length).toBe(15);
    expect(new Set(SCENARIO_CATALOG.map(item => item.category))).toEqual(new Set(COVERAGE_CATEGORIES));
    expect(selectScenarios({ unitId: 'wire' }).map(item => item.id)).toEqual(['wire-startup-and-protocol-v3']);
    expect(selectScenarios({ unitId: 'contrib' }).map(item => item.id)).toEqual(['ref-contrib-and-c-ext']);

    const okExec: ExecFn = (command, args) => {
      if (args.includes('--version')) return { status: 0, signal: null, stdout: 'postgres (PostgreSQL) 19.0\n', stderr: '' };
      if (command === 'git') return { status: 0, signal: null, stdout: `${PINNED_REFERENCE.commit}\n`, stderr: '' };
      return { status: 1, signal: null, stdout: '', stderr: 'unexpected' };
    };
    expect(verifyReferenceIdentity('/fake/postgres', '/fake/src', okExec)).toContain('19.0');

    const badVersion: ExecFn = () => ({ status: 0, signal: null, stdout: 'postgres (PostgreSQL) 17.2\n', stderr: '' });
    expect(() => verifyReferenceIdentity('/fake/postgres', null, badVersion)).toThrow(SetupError);
  });
});
