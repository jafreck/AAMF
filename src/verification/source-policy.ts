import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { sourceDirectiveAnalyzers } from '../languages/source-directives.js';
import type { LanguagePack, SourceDirectiveFinding } from '../languages/types.js';
import type { CompilationUnitSpec, FrozenPlan, GateFinding, GateResult, SandboxExecutor } from '../spec/contracts.js';
import { resolvePolicySpec, type MigrationSpec, type SourceBuildProfile } from '../spec/schema.js';
import { bestEffortCleanup } from '../util/error-policy.js';
import type { WorkspaceGitRepo, WorktreeLease } from '../workspace/index.js';
import { matchPathToCompilationUnit } from '../workspace/paths.js';
import type { BoundGateStep } from './gate-runner.js';

export const SOURCE_POLICY_GATE = 'source-policy';
export const SOURCE_POLICY_PROTOCOL = 1;
const Rule = z.enum(['stub', 'ffi', 'lint-suppression']);
type Rule = z.infer<typeof Rule>;

interface SourcePolicyCheck {
  readonly profile: string;
  readonly rule: Rule;
  readonly paths: readonly string[];
}

interface SourcePolicyFile {
  readonly path: string;
  readonly oid: string;
  readonly mode: string;
  readonly boundary: 'public' | 'internal' | 'unassigned';
  readonly unitId?: string;
}

type SourcePolicyScope = { readonly kind: 'workspace' } | { readonly kind: 'unit'; readonly unitId: string };

type SourcePolicyProfile = Omit<SourceBuildProfile, 'name'> & { readonly name: string | null };

export interface SourcePolicyRequest {
  readonly version: typeof SOURCE_POLICY_PROTOCOL;
  readonly requestId: string;
  readonly treeOid: string;
  readonly profileId: string;
  readonly commands: readonly string[];
  readonly language: string;
  readonly migrationStyle: MigrationSpec['policy']['style'];
  readonly ffi: ReturnType<typeof resolvePolicySpec>['ffi'];
  readonly scope: SourcePolicyScope;
  readonly files: readonly SourcePolicyFile[];
  readonly profiles: readonly { readonly id: string; readonly configuration: SourcePolicyProfile }[];
  readonly checks: readonly SourcePolicyCheck[];
}

const ReportFinding = z.object({
  id: z.string().trim().min(1),
  path: z.string().min(1),
  line: z.number().int().positive().optional(),
  message: z.string().trim().min(1),
}).strict();
export type SourcePolicyFinding = z.infer<typeof ReportFinding>;

const checkKey = (check: Pick<SourcePolicyCheck, 'profile' | 'rule'>) => `${check.profile}/${check.rule}`;
const CheckReceiptFields = {
  profile: z.string().min(1),
  rule: Rule,
  coveredPaths: z.array(z.string().min(1)),
  findings: z.array(ReportFinding),
};
const SourcePolicyReportSchema = z.object({
  version: z.literal(SOURCE_POLICY_PROTOCOL),
  requestId: z.string().min(1),
  treeOid: z.string().min(1),
  profileId: z.string().min(1),
  analyzer: z.string().trim().min(1),
  checks: z.array(z.discriminatedUnion('status', [
    z.object({ ...CheckReceiptFields, status: z.literal('complete') }).strict(),
    z.object({ ...CheckReceiptFields, status: z.literal('unavailable'), reason: z.string().trim().min(1) }).strict(),
  ])),
}).strict();
export type SourcePolicyReport = z.infer<typeof SourcePolicyReportSchema>;

interface SourcePolicyContext {
  readonly spec: MigrationSpec;
  readonly languagePack: Pick<LanguagePack, 'id' | 'sourceDirectiveAnalyzer'>;
  readonly sandbox: SandboxExecutor;
  readonly gitRepo: Pick<WorkspaceGitRepo, 'readTreeEntries' | 'readBlobBytes' | 'materializeTreeToDir' | 'writeTreeFromDir'>;
  readonly frozenPlan?: Pick<FrozenPlan, 'units'>;
  readonly signal?: AbortSignal;
}

const digest = (data: unknown): string => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const categories: Readonly<Record<Rule, string>> = {
  stub: 'unowned-stub', ffi: 'prohibited-ffi', 'lint-suppression': 'prohibited-lint-suppression',
};

function activeProfiles(spec: MigrationSpec): SourcePolicyRequest['profiles'] {
  const configured: readonly SourcePolicyProfile[] = spec.source.buildProfiles.length
    ? spec.source.buildProfiles
    : [{ name: null, defines: [] }];
  const unique = new Map(configured.map((profile) => {
    const configuration = {
      name: profile.name, defines: profile.defines, platform: profile.platform, notes: profile.notes,
    };
    return [digest(configuration), configuration] as const;
  }));
  return [...unique.entries()].sort(([a], [b]) => compareText(a, b)).map(([id, configuration]) => ({ id, configuration }));
}

function createRequest(
  ctx: SourcePolicyContext, treeOid: string, profileId: string, commands: readonly string[], scope: SourcePolicyScope,
  files: readonly SourcePolicyFile[], checks: readonly SourcePolicyCheck[],
): SourcePolicyRequest {
  const policy = resolvePolicySpec(ctx.spec.policy);
  const payload = {
    version: SOURCE_POLICY_PROTOCOL,
    treeOid, profileId, commands, language: ctx.languagePack.id, migrationStyle: policy.style,
    ffi: policy.ffi, scope, files, profiles: activeProfiles(ctx.spec), checks,
  } as const;
  return { ...payload, requestId: digest(payload) };
}

function validateReport(request: SourcePolicyRequest, raw: string): SourcePolicyReport {
  const parsed = SourcePolicyReportSchema.safeParse(JSON.parse(raw) as unknown);
  if (!parsed.success) throw new Error(`Invalid source policy report: ${parsed.error.issues[0]?.message}`);
  const report = parsed.data;
  if (report.requestId !== request.requestId || report.treeOid !== request.treeOid || report.profileId !== request.profileId) {
    throw new Error('Source policy report does not match the candidate tree, verification profile and request ID');
  }
  const expected = new Map(request.checks.map((check) => [checkKey(check), new Set(check.paths)]));
  for (const check of report.checks) {
    const key = checkKey(check);
    const requested = expected.get(key);
    if (!requested) throw new Error(`Unexpected or duplicate source policy check ${key}`);
    expected.delete(key);
    const covered = new Set(check.coveredPaths);
    if (covered.size !== check.coveredPaths.length || [...covered].some((path) => !requested.has(path))) {
      throw new Error(`Invalid or duplicate covered path in source policy check ${key}`);
    }
    if (check.status === 'complete' && covered.size !== requested.size) {
      throw new Error(`Incomplete path coverage for source policy check ${key}: expected ${requested.size}, received ${covered.size}`);
    }
    if (check.findings.some(({ path }) => !covered.has(path))) {
      throw new Error(`Source policy finding references an uncovered path in check ${key}`);
    }
    if (new Set(check.findings.map(({ id }) => id)).size !== check.findings.length) {
      throw new Error(`Duplicate source policy finding ID in check ${key}`);
    }
  }
  if (expected.size > 0) throw new Error(`Missing mandatory source policy check(s): ${[...expected.keys()].join(', ')}`);
  return report;
}

async function runOperatorAnalyzer(
  ctx: SourcePolicyContext, lease: Pick<WorktreeLease, 'leaseRoot'>, command: string, request: SourcePolicyRequest,
): Promise<SourcePolicyReport> {
  const cwd = join(lease.leaseRoot, `source-policy-${randomUUID()}`);
  try {
    await ctx.gitRepo.materializeTreeToDir(request.treeOid, cwd);
    if (await ctx.gitRepo.writeTreeFromDir(cwd, () => false) !== request.treeOid) {
      throw new Error('Source policy analyzer checkout differs from the exact candidate tree');
    }
    const result = await ctx.sandbox.exec({
      command, shell: true, cwd, profile: 'offline-verify', writableRoots: [],
      stdin: JSON.stringify(request), timeoutMs: ctx.spec.verification.commandTimeoutMs, signal: ctx.signal,
    });
    if (result.exitCode !== 0 || result.cancelled || result.timedOut || result.signal) {
      throw new Error(`Source policy analyzer did not complete successfully (exit ${result.exitCode}, signal ${result.signal ?? 'none'}, timed out ${result.timedOut})`);
    }
    if (await ctx.gitRepo.writeTreeFromDir(cwd, () => false) !== request.treeOid) {
      throw new Error('Source policy analyzer changed the candidate tree');
    }
    return validateReport(request, result.stdout);
  } finally {
    await bestEffortCleanup('remove source policy analyzer checkout', () => rm(cwd, { force: true, recursive: true }));
  }
}

export function bindSourcePolicyGate(
  ctx: SourcePolicyContext, lease: Pick<WorktreeLease, 'leaseRoot'>, treeOid: string,
  options: {
    readonly profileId: string; readonly commands: readonly string[];
    readonly unit?: CompilationUnitSpec; readonly verificationTreeOid?: string;
  },
): BoundGateStep {
  const { profileId, commands, unit, verificationTreeOid = treeOid } = options;
  return {
    name: SOURCE_POLICY_GATE, tier: 0, gateKind: 'static',
    run: async (): Promise<GateResult> => {
      const start = Date.now();
      const policy = resolvePolicySpec(ctx.spec.policy);
      const rules: Rule[] = ['stub'];
      if (policy.ffi !== 'allow') rules.push('ffi');
      if (policy.strictDeadCodeLint) rules.push('lint-suppression');
      const findings: GateFinding[] = [];
      let report: SourcePolicyReport | undefined;
      const directiveEvidence: { analyzer: string; parsedCount: number; pathsDigest: string; findings: readonly SourceDirectiveFinding[] }[] = [];
      const waived: { rule: Rule; path: string; waiverId: string }[] = [];
      const waivedUnavailable: { rule: Rule; profile: string; waiverId: string; reason: string }[] = [];
      let permittedInternalFfi = 0;
      const unavailable = (id: string, message: string): void => {
        findings.push({ id: `source-policy:unavailable:${id}`, severity: 'critical', category: 'source-policy-unavailable', message });
      };
      const units = ctx.frozenPlan?.units ?? (unit ? [unit] : []);
      const scope: SourcePolicyScope = unit ? { kind: 'unit', unitId: unit.id } : { kind: 'workspace' };
      const files = [...await ctx.gitRepo.readTreeEntries(verificationTreeOid)].sort(([a], [b]) => compareText(a, b)).map(([path, entry]): SourcePolicyFile => {
        const owner = matchPathToCompilationUnit(path, units);
        return {
          path, ...entry, boundary: !owner ? 'unassigned' : owner.isPublicBoundary || owner.externalContract ? 'public' : 'internal',
          ...(owner ? { unitId: owner.id } : {}),
        };
      });
      const profiles = activeProfiles(ctx.spec);
      const scopedFiles = unit ? files.filter(file => file.unitId === unit.id) : files;
      const paths = scopedFiles.map(({ path }) => path);
      const boundaries = new Map(scopedFiles.map(({ path, boundary }) => [path, boundary]));
      const checks = profiles.flatMap(({ id }) => rules.map((rule) => ({ profile: id, rule, paths })));
      const request = createRequest(ctx, verificationTreeOid, profileId, commands, scope, scopedFiles, checks);
      const unavailableCheck = (check: Pick<SourcePolicyCheck, 'profile' | 'rule'>, reason: string): void => {
        const scope = `source-policy-unavailable:${check.rule}`;
        const waiver = policy.waivers.find(waiver => waiver.scope === scope || waiver.scope === `${scope}:${check.profile}`);
        if (waiver) waivedUnavailable.push({ rule: check.rule, profile: check.profile, waiverId: waiver.id, reason });
        else unavailable(checkKey(check), `Source policy ${check.rule} is unavailable for profile ${check.profile}: ${reason}`);
      };
      const collect = (operatorReport: SourcePolicyReport): void => {
        for (const check of operatorReport.checks) {
          if (check.status === 'unavailable') {
            unavailableCheck(check, check.reason);
          }
          for (const finding of check.findings) {
            if (check.rule === 'ffi' && policy.ffi === 'allow-internal' && boundaries.get(finding.path) === 'internal') {
              permittedInternalFfi++;
              continue;
            }
            const waiver = check.rule !== 'lint-suppression' && policy.waivers.find(({ scope }) =>
              ['*', finding.path, `${check.rule}:${finding.path}`, `${check.rule}:*`].includes(scope));
            if (waiver) waived.push({ rule: check.rule, path: finding.path, waiverId: waiver.id });
            else findings.push({
              id: `source-policy:${operatorReport.analyzer}:${checkKey(check)}:${finding.id}`,
              severity: 'critical', category: categories[check.rule], message: finding.message,
              filePath: finding.path, ...(finding.line === undefined ? {} : { line: finding.line }),
            });
          }
        }
      };

      if (scopedFiles.length === 0) {
        unavailable('empty-scope', `Source policy cannot certify ${unit ? `unit '${unit.id}'` : 'a workspace'} with no tracked files`);
      } else {
        if (rules.includes('lint-suppression')) {
          for (const analyzer of sourceDirectiveAnalyzers(ctx.languagePack)) {
            const builtIn = await analyzer.check(scopedFiles, oid => ctx.gitRepo.readBlobBytes(oid));
            if (builtIn.coveredPaths.length === 0) continue;
            directiveEvidence.push({
              analyzer: analyzer.id, parsedCount: builtIn.coveredPaths.length,
              pathsDigest: digest([...builtIn.coveredPaths].sort(compareText)), findings: builtIn.findings,
            });
            for (const finding of builtIn.findings) {
              findings.push({
                id: `source-policy:${analyzer.id}:${finding.id}`, severity: 'critical', category: categories['lint-suppression'],
                message: finding.message, filePath: finding.path, ...(finding.line === undefined ? {} : { line: finding.line }),
              });
            }
          }
        }
        const command = ctx.spec.policy.sourcePolicyCommand;
        if (command) {
          try {
            // The operator attests the complete scope, including linter/config or generated semantics the local parser cannot certify.
            report = await runOperatorAnalyzer(ctx, lease, command, request);
            collect(report);
          } catch (error) {
            unavailable('operator-analyzer', error instanceof Error ? error.message : String(error));
          }
        } else {
          for (const check of checks) unavailableCheck(check, 'Configure policy.sourcePolicyCommand for full rule coverage');
        }
      }

      return {
        gateName: SOURCE_POLICY_GATE, tier: 0, treeOid, passed: findings.length === 0,
        durationMs: Date.now() - start, findings,
        evidence: {
          gateKind: 'static', sourcePolicyVersion: SOURCE_POLICY_PROTOCOL, sourcePolicyScope: scope.kind,
          ...(treeOid === verificationTreeOid ? {} : { verificationTreeOid }),
          request: {
            requestId: request.requestId, treeOid: verificationTreeOid, profileId, scope, profiles,
            fileCount: paths.length, pathsDigest: digest(paths), rules,
          },
          ...(report ? { report: {
            analyzer: report.analyzer, requestId: report.requestId, treeOid: report.treeOid, profileId: report.profileId,
            checks: report.checks.map(check => ({
              profile: check.profile, rule: check.rule, status: check.status, findingCount: check.findings.length,
              coveredCount: check.coveredPaths.length, pathsDigest: digest([...check.coveredPaths].sort(compareText)),
              ...(check.status === 'unavailable' ? { reason: check.reason } : {}),
            })),
          } } : {}),
          directiveEvidence, waived, waivedUnavailable, permittedInternalFfi,
        },
      };
    },
  };
}
