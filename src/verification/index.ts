import { dirname } from 'node:path/posix';
import type { Spec } from '../config.ts';
import { packageName, type CheckName, type CheckRequest, type CheckResult, type CheckRunner, type Unit } from '../contracts.ts';
import {
  checkDependencyPolicy,
  language,
  readManifests,
  resolveCommands,
  type LanguageAdapter,
  type ParsedPackageManifest,
} from '../languages/index.ts';
import { formatInSandbox, reconcileInSandbox, runInSandbox, type SandboxJob } from './sandbox.ts';

const MAX_OUTPUT_BYTES = 32 * 1024;

function trimOutput(stdout: string, stderr: string, prefix?: string): string {
  const combined = [prefix, stderr.trim(), stdout.trim()].filter(Boolean).join('\n').trim();
  if (!combined) return 'Exit 0';
  if (Buffer.byteLength(combined, 'utf8') <= MAX_OUTPUT_BYTES) return combined;
  const half = Math.floor(MAX_OUTPUT_BYTES / 2) - 64;
  return `${combined.slice(0, half)}\n... [truncated] ...\n${combined.slice(-half)}`;
}

function assertSafePackageName(value: string): string {
  const parsed = packageName.safeParse(value);
  if (!parsed.success) throw new Error(`Unsafe unit package name: ${value}`);
  return parsed.data;
}

async function resolveUnitPackage(
  adapter: LanguageAdapter,
  cwd: string,
  files: readonly string[],
  unit: Pick<Unit, 'id' | 'root' | 'packageName'>,
): Promise<string> {
  if (unit.packageName) return assertSafePackageName(unit.packageName);
  if (adapter.dependencies) {
    let parsed: Map<string, ParsedPackageManifest> | undefined;
    try {
      parsed = await readManifests(adapter, cwd, files);
    } catch (error) {
      process.emitWarning(
        `Falling back to unit id ${unit.id}: ${error instanceof Error ? error.message : String(error)}`,
        { code: 'AAMF_MANIFEST_PARSE' },
      );
    }
    if (parsed) {
      for (const [manifestFile, manifest] of parsed) {
        if (dirname(manifestFile) === unit.root && manifest.name) {
          return assertSafePackageName(manifest.name);
        }
      }
    }
  }
  return assertSafePackageName(unit.id);
}

function expandCommand(command: string, unitPkg: string | undefined, unitPath: string | undefined): string {
  const safePkg = unitPkg !== undefined ? assertSafePackageName(unitPkg) : '';
  return command
    .replaceAll('{unit}', safePkg)
    .replaceAll('{unitPath}', unitPath ?? '.');
}

async function runCommandCheck(
  job: SandboxJob,
  name: CheckName,
  command: string,
  severity: 'hard' | 'advisory',
  vars: Record<string, string>,
  oracle = false,
): Promise<CheckResult> {
  const start = performance.now();
  const result = await job.exec(command, vars, { oracle });
  const durationMs = Math.round(performance.now() - start);
  if (result.timedOut) {
    return {
      name,
      passed: false,
      severity,
      exitCode: result.exitCode,
      durationMs,
      output: trimOutput(result.stdout, result.stderr, 'Timed out'),
    };
  }
  if (result.cancelled) {
    return { name, passed: false, severity, exitCode: result.exitCode, durationMs, output: 'Cancelled' };
  }
  if (result.signal) {
    return {
      name,
      passed: false,
      severity,
      exitCode: result.exitCode,
      durationMs,
      output: trimOutput(result.stdout, result.stderr, `Signal ${result.signal}`),
    };
  }
  const passed = result.exitCode === 0;
  return {
    name,
    passed,
    severity,
    exitCode: result.exitCode,
    durationMs,
    output: trimOutput(result.stdout, result.stderr, passed ? undefined : `Exit ${result.exitCode}`),
  };
}

export function createFormatter(spec: Spec) {
  if (!spec.checks.autoFormat) return undefined;
  const commands = resolveCommands(spec);
  const fix = commands.format?.fix;
  if (!fix) return undefined;
  return (cwd: string, paths: readonly string[], signal: AbortSignal) =>
    formatInSandbox(spec, cwd, paths, fix, signal);
}

export function createReconciler(spec: Spec) {
  const adapter = language(spec, spec.target.language);
  const reconcile = adapter.lockfile?.reconcile;
  if (!reconcile) return undefined;
  return (cwd: string, signal: AbortSignal) => reconcileInSandbox(spec, cwd, signal, reconcile);
}

export function createChecker(spec: Spec): CheckRunner {
  const commands = resolveCommands(spec);
  return async (request: CheckRequest): Promise<CheckResult[]> => {
    const results: CheckResult[] = [];
    await runInSandbox(spec, request, async job => {
      const scoped = request.scope === 'unit';
      const unitPkg = request.unit
        ? await resolveUnitPackage(job.adapter, job.cwd, job.files, request.unit)
        : undefined;
      const vars: Record<string, string> = {
        AAMF_SCOPE: request.scope,
        ...(request.unit
          ? {
              AAMF_UNIT_ID: request.unit.id,
              AAMF_UNIT_PATH: request.unit.root,
              AAMF_UNIT_PACKAGE: unitPkg ?? request.unit.id,
            }
          : {}),
      };

      const hasDepPolicy = !spec.policy.allowExternalDependencies || spec.policy.prohibitedDependencies.length > 0;
      if (hasDepPolicy && job.adapter.dependencies) {
        const start = performance.now();
        const depResult = await checkDependencyPolicy(spec, job.adapter, job.cwd, job.files);
        results.push({
          name: 'dependencies',
          passed: depResult.ok,
          severity: 'hard',
          exitCode: depResult.ok ? 0 : 1,
          durationMs: Math.round(performance.now() - start),
          output: depResult.output,
        });
      }

      const buildCmd = scoped ? (commands.build?.unit ?? commands.build?.workspace) : commands.build?.workspace;
      if (buildCmd) {
        const buildResult = await runCommandCheck(
          job,
          'build',
          expandCommand(buildCmd, unitPkg, request.unit?.root),
          'hard',
          vars,
        );
        results.push(buildResult);
        if (!buildResult.passed) return;
      }

      if (request.scope === 'scaffold') return;

      const testCmd = scoped ? (commands.test?.unit ?? commands.test?.workspace) : commands.test?.workspace;
      if (testCmd) {
        results.push(await runCommandCheck(
          job,
          'test',
          expandCommand(testCmd, unitPkg, request.unit?.root),
          'hard',
          vars,
        ));
      }

      const lintEnabled = spec.checks.lint !== 'off' && request.includeLint !== false;
      const lintCmd = scoped ? commands.lint?.unit : commands.lint?.workspace;
      if (lintEnabled && lintCmd) {
        const lintSeverity = spec.checks.lint === 'hard' ? 'hard' : 'advisory';
        results.push(await runCommandCheck(
          job,
          'lint',
          expandCommand(lintCmd, unitPkg, request.unit?.root),
          lintSeverity,
          vars,
        ));
      }

      if (request.includeFormatCheck && commands.format?.check) {
        results.push(await runCommandCheck(
          job,
          'format',
          expandCommand(commands.format.check, unitPkg, request.unit?.root),
          'advisory',
          vars,
        ));
      }

      if (request.scope === 'workspace' && request.includeOracle !== false && spec.target.oracle) {
        const oracle = spec.target.oracle;
        const primary = await runCommandCheck(job, 'oracle', oracle.command, 'hard', vars, true);
        results.push(primary);
        if (primary.passed && oracle.differentialCommand) {
          results.push(await runCommandCheck(job, 'oracle', oracle.differentialCommand, 'hard', vars, true));
        }
      }
    });
    return results;
  };
}
