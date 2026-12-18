import { describe, expect, it, vi } from 'vitest';
import { resolveLanguagePack } from '../../src/languages/metadata.js';
import type { SandboxExecRequest } from '../../src/spec/contracts.js';
import { parseMigrationSpec, type MigrationSpec } from '../../src/spec/index.js';
import { bindSourcePolicyGate, type SourcePolicyReport, type SourcePolicyRequest } from '../../src/verification/source-policy.js';
import { replaySourcePolicy, replaySourcePolicyCommand } from '../helpers/source-policy.js';

const TREE = 'a'.repeat(40);
const unit = { id: 'api', name: 'API', targetPath: 'packages/api', sourceFiles: [], dependsOn: [], isPublicBoundary: true };
const internalUnit = { id: 'other', name: 'Other', targetPath: 'packages/other', sourceFiles: [], dependsOn: [] };
const mixedFiles = {
  'packages/api/entry.ts': 'const example = `// eslint-disable`;\nexport const used = 1; // eslint-disable-line no-unused-vars\n',
  'packages/api/broken.ts': 'export const ???',
  'packages/api/generated.opaque': 'generated include',
  'packages/other/internal.ts': 'export const number = 1;\n',
};

function fixture(options?: {
  readonly operator?: boolean;
  readonly policy?: Partial<MigrationSpec['policy']>;
  readonly alterReport?: (report: SourcePolicyReport, request: SourcePolicyRequest) => unknown;
  readonly files?: Readonly<Record<string, string>>;
  readonly verificationTreeOid?: string;
  readonly treeAfterAnalyzer?: string;
}) {
  const contents: Readonly<Record<string, string>> = options?.files ?? mixedFiles;
  const spec = parseMigrationSpec({
    projectName: 'source-policy',
    source: { path: '/source', language: 'c', buildProfiles: [
      { name: 'host', defines: ['FEATURE=1'] },
      { name: 'cross', platform: 'linux-arm64', defines: ['FEATURE=0'] },
    ] },
    target: { outputPath: '/target', language: 'typescript' },
    policy: { ...(options?.operator === false ? {} : { sourcePolicyCommand: replaySourcePolicyCommand }), ...options?.policy },
  });
  let analyzed = false;
  const exec = vi.fn(async (req: SandboxExecRequest) => {
    analyzed = true;
    expect(req).toMatchObject({ profile: 'offline-verify', writableRoots: [], shell: true });
    const result = replaySourcePolicy(req)!;
    if (!options?.alterReport) return result;
    return {
      ...result,
      stdout: JSON.stringify(options.alterReport(
        JSON.parse(result.stdout) as SourcePolicyReport, JSON.parse(req.stdin!) as SourcePolicyRequest,
      )),
    };
  });
  const gitRepo = {
    readTreeEntries: async () => new Map(Object.keys(contents).map(path => [path, { mode: '100644', oid: path }])),
    readBlobBytes: async (oid: string) => Buffer.from(contents[oid]!),
    materializeTreeToDir: vi.fn(async () => {}),
    writeTreeFromDir: async () => (analyzed ? options?.treeAfterAnalyzer : undefined) ?? options?.verificationTreeOid ?? TREE,
  };
  return {
    exec, gitRepo,
    run: (scoped = false) => bindSourcePolicyGate({
      spec, languagePack: resolveLanguagePack('typescript'), sandbox: { confined: true, exec }, gitRepo,
      frozenPlan: { units: [unit, internalUnit] },
    }, { leaseRoot: '.source-policy-fixture-unused' }, TREE, {
      ...(scoped ? { unit } : {}), verificationTreeOid: options?.verificationTreeOid,
      profileId: 'target-verification-profile', commands: ['compile --features host,cross'],
    }).run(),
  };
}

describe('source policy evidence', () => {
  it('uses AST comments, never directive-like strings, and requests exact unit paths for every active profile', async () => {
    const { run, exec, gitRepo } = fixture();
    const result = await run(true);
    expect(result.passed).toBe(false);
    expect(result.findings).toEqual([expect.objectContaining({
      id: expect.stringContaining('packages/api/entry.ts:2:'),
      category: 'prohibited-lint-suppression', filePath: 'packages/api/entry.ts', line: 2,
    })]);
    expect(result.evidence?.['directiveEvidence']).toMatchObject([{ parsedCount: 1 }]);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(gitRepo.materializeTreeToDir).toHaveBeenCalledWith(TREE, exec.mock.calls[0]![0].cwd);
    const request = JSON.parse(exec.mock.calls[0]![0].stdin!) as SourcePolicyRequest;
    const ownedPaths = ['packages/api/broken.ts', 'packages/api/entry.ts', 'packages/api/generated.opaque'];
    expect(request.scope).toEqual({ kind: 'unit', unitId: 'api' });
    expect(request).toMatchObject({ profileId: 'target-verification-profile', commands: ['compile --features host,cross'] });
    expect(request.files.map(({ path }) => path)).toEqual(ownedPaths);
    expect(request.files.every(({ unitId, boundary }) => unitId === 'api' && boundary === 'public')).toBe(true);
    expect(request.checks).toHaveLength(6);
    expect(request.checks.every(({ paths }) => JSON.stringify(paths) === JSON.stringify(ownedPaths))).toBe(true);
    expect(request.profiles.map(({ configuration }) => configuration.name)).toEqual(expect.arrayContaining(['cross', 'host']));
  });

  it('rejects wrong tree, missing checks, incomplete exact paths, and duplicate finding identities', async () => {
    const files = { 'src/opaque': 'unknown', 'src/generated.rs': 'include!(...)' };
    const transforms: readonly [(r: SourcePolicyReport) => unknown, string][] = [
      [r => ({ ...r, treeOid: 'other' }), 'does not match'],
      [r => ({ ...r, profileId: 'obsolete' }), 'does not match'],
      [r => ({ ...r, checks: r.checks.slice(1) }), 'Missing mandatory'],
      [r => ({ ...r, checks: r.checks.map(c => ({ ...c, coveredPaths: [] })) }), 'Incomplete path coverage'],
      [r => ({ ...r, checks: r.checks.map(c => ({
        ...c, findings: Array.from({ length: 2 }, () => ({ id: 'same', path: c.coveredPaths[0], message: 'Stub' })),
      })) }), 'Duplicate source policy finding ID'],
    ];
    for (const [alterReport, message] of transforms) {
      const { run } = fixture({ files, alterReport });
      expect(await run()).toMatchObject({
        passed: false, findings: [{ category: 'source-policy-unavailable', message: expect.stringContaining(message) }],
      });
    }
    expect(await fixture({ files, treeAfterAnalyzer: 'different' }).run()).toMatchObject({
      passed: false, findings: [{ message: 'Source policy analyzer changed the candidate tree' }],
    });
    expect(await fixture({ files }).run()).toMatchObject({ passed: true, findings: [] });
  });

  it('keeps the authored candidate subject while binding analysis to the exact prepared tree', async () => {
    const prepared = 'b'.repeat(40);
    const { run, exec, gitRepo } = fixture({ files: { 'packages/api/entry.ts': 'export const x = 1;' }, verificationTreeOid: prepared });
    expect(await run(true)).toMatchObject({
      passed: true, treeOid: TREE, evidence: { verificationTreeOid: prepared, report: { treeOid: prepared } },
    });
    expect(gitRepo.materializeTreeToDir).toHaveBeenCalledWith(prepared, exec.mock.calls[0]![0].cwd);
  });

  it('applies internal-only FFI policy to exact plan ownership, not analyzer choice', async () => {
    const files = { 'packages/api/public.rs': '', 'packages/other/internal.rs': '', 'unassigned.rs': '' };
    const alterReport = (r: SourcePolicyReport) => ({
      ...r, checks: r.checks.map(c => ({
        ...c,
        findings: c.rule === 'ffi' ? c.coveredPaths.map(path => ({ id: path, path, message: 'Observed native bridge' })) : [],
      })),
    });
    const execute = async (style: 'safe-bindings' | 'native-rewrite') => {
      const result = await fixture({ files, alterReport, policy: { style, strictDeadCodeLint: false } }).run();
      expect(result.passed).toBe(false);
      return [...new Set(result.findings.map(f => f.filePath))].sort((a, b) => (a ?? '').localeCompare(b ?? ''));
    };
    expect(await execute('safe-bindings')).toEqual(['packages/api/public.rs', 'unassigned.rs']);
    expect(await execute('native-rewrite')).toEqual(Object.keys(files).sort((a, b) => a.localeCompare(b)));
  });

  it('requires structured evidence without an analyzer and makes unavailable waivers rule-specific', async () => {
    const files = { 'src/generated.rs': 'include!(...)' };
    const base = { style: 'incremental-strangler', strictDeadCodeLint: false } as const;
    const generic = { id: 'generic', scope: '*', reason: 'Unrelated' };
    const scoped = { id: 'stub-exception', scope: 'source-policy-unavailable:stub', reason: 'No adapter targets this language' };
    const missing = await fixture({ files, operator: false, policy: { ...base, waivers: [generic] } }).run();
    expect(missing.passed).toBe(false);
    expect(missing.findings).toHaveLength(2);
    const waived = await fixture({ files, operator: false, policy: { ...base, waivers: [scoped] } }).run();
    expect(waived.passed).toBe(true);
    expect(waived.evidence?.['waivedUnavailable']).toMatchObject([
      { rule: 'stub', waiverId: scoped.id }, { rule: 'stub', waiverId: scoped.id },
    ]);

    const alterReport = (r: SourcePolicyReport) => ({
      ...r, checks: r.checks.map(c => ({ ...c, status: 'unavailable', coveredPaths: [], reason: 'Unexpanded generated code' })),
    });
    const incomplete = await fixture({ files, alterReport, policy: base }).run();
    expect(incomplete).toMatchObject({
      passed: false, findings: [{ message: expect.stringContaining('Unexpanded generated code') }, expect.anything()],
    });
    expect(await fixture({ files, alterReport, policy: { ...base, waivers: [scoped] } }).run()).toMatchObject({ passed: true });
  });
});
