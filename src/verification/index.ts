import { dirname } from 'node:path/posix';
import type { Spec } from '../config.ts';
import {
  packageName,
  type CheckName,
  type CheckRequest,
  type CheckResult,
  type CheckRunner,
  type OracleServiceSession,
  type Unit,
} from '../contracts.ts';
import {
  checkDependencyPolicy,
  language,
  readManifests,
  resolveCommands,
  type ParsedPackageManifest,
} from '../languages/index.ts';
import { formatInSandbox, reconcileInSandbox, runInSandbox, type SandboxJob } from './sandbox.ts';

const MAX_OUTPUT_BYTES = 32 * 1024;
const TRUNCATION_MARKER = '\n... [truncated] ...\n';
const MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, 'utf8');
const SAFE_UNIT_PATH = /^[a-zA-Z0-9_./-]+$/;

function sliceHeadUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const cp = text.codePointAt(index)!;
    const step = cp > 0xffff ? 2 : 1;
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    index += step;
  }
  return text.slice(0, index);
}

function sliceTailUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  let index = text.length;
  while (index > 0) {
    let step = 1;
    let cp = text.charCodeAt(index - 1);
    if (cp >= 0xdc00 && cp <= 0xdfff && index >= 2) {
      const prev = text.charCodeAt(index - 2);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        step = 2;
        cp = text.codePointAt(index - 2)!;
      }
    }
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    index -= step;
  }
  return text.slice(index);
}

export function trimOutput(stdout: string, stderr: string, prefix?: string): string {
  const combined = [prefix, stderr.trim(), stdout.trim()].filter(Boolean).join('\n').trim();
  if (!combined) return 'Exit 0';
  if (Buffer.byteLength(combined, 'utf8') <= MAX_OUTPUT_BYTES) return combined;
  const budget = MAX_OUTPUT_BYTES - MARKER_BYTES;
  const headBudget = Math.floor(budget / 2);
  const tailBudget = budget - headBudget;
  return `${sliceHeadUtf8(combined, headBudget)}${TRUNCATION_MARKER}${sliceTailUtf8(combined, tailBudget)}`;
}

function assertSafePackageName(value: string): string {
  const parsed = packageName.safeParse(value);
  if (!parsed.success) throw new Error(`Unsafe unit package name: ${value}`);
  return parsed.data;
}

function assertSafeUnitPath(value: string): string {
  if (
    !SAFE_UNIT_PATH.test(value)
    || value.startsWith('/')
    || value.startsWith('-')
    || (value !== '.' && value.split('/').some(part => part === '' || part === '.' || part === '..'))
  ) {
    throw new Error(`Unsafe unit path: ${value}`);
  }
  return value;
}

function resolveUnitPackage(
  unit: Pick<Unit, 'id' | 'root' | 'packageName'>,
  manifests?: Map<string, ParsedPackageManifest>,
  manifestError?: string,
): string {
  if (unit.packageName) return assertSafePackageName(unit.packageName);
  if (manifestError) {
    process.emitWarning(`Falling back to unit id ${unit.id}: ${manifestError}`, { code: 'RAA_MANIFEST_PARSE' });
  } else if (manifests) {
    for (const [manifestFile, manifest] of manifests) {
      if (dirname(manifestFile) === unit.root && manifest.name) {
        return assertSafePackageName(manifest.name);
      }
    }
  }
  return assertSafePackageName(unit.id);
}

function expandCommand(command: string, unitPkg: string | undefined, unitPath: string | undefined): string {
  const safePkg = unitPkg !== undefined ? assertSafePackageName(unitPkg) : '';
  const safePath = unitPath !== undefined ? assertSafeUnitPath(unitPath) : '.';
  return command
    .replaceAll('{unit}', safePkg)
    .replaceAll('{unitPath}', safePath);
}

async function runCommandCheck(
  job: SandboxJob,
  name: CheckName,
  command: string,
  severity: 'hard' | 'advisory',
  vars: Record<string, string>,
  oracleOptions?: { readonly oracleFilter?: string; readonly serviceSession?: OracleServiceSession },
): Promise<CheckResult> {
  const start = performance.now();
  const result = await job.exec(
    command,
    vars,
    oracleOptions
      ? {
          oracle: true,
          oracleFilter: oracleOptions.oracleFilter,
          serviceSession: oracleOptions.serviceSession,
        }
      : undefined,
  );
  const durationMs = Math.round(performance.now() - start);
  const logDir = result.logDir ? { logDir: result.logDir } : {};
  const oracleReport = result.oracleReport ? { oracleReport: result.oracleReport } : {};
  const failedScenarios = result.oracleReport
    ? result.oracleReport.scenarios.filter(item => !item.ok).map(item => item.id)
    : [];
  const reportSummary = result.oracleReport
    ? ` (${result.oracleReport.summary.passed}/${result.oracleReport.summary.selected} passed`
      + `${failedScenarios.length ? `; failed: ${failedScenarios.join(', ')}` : ''})`
    : '';
  const logRef = result.logDir
    ? `Full logs stored at ${result.logDir}; inspect via list_oracle_logs / read_oracle_log.`
    : undefined;
  if (result.timedOut) {
    return {
      name,
      passed: false,
      severity,
      exitCode: result.exitCode,
      durationMs,
      output: logRef ? `Timed out${reportSummary}. ${logRef}` : trimOutput(result.stdout, result.stderr, 'Timed out'),
      ...logDir,
      ...oracleReport,
    };
  }
  if (result.cancelled) {
    return {
      name,
      passed: false,
      severity,
      exitCode: result.exitCode,
      durationMs,
      output: 'Cancelled',
      ...logDir,
      ...oracleReport,
    };
  }
  if (result.signal) {
    return {
      name,
      passed: false,
      severity,
      exitCode: result.exitCode,
      durationMs,
      output: logRef
        ? `Signal ${result.signal}${reportSummary}. ${logRef}`
        : trimOutput(result.stdout, result.stderr, `Signal ${result.signal}`),
      ...logDir,
      ...oracleReport,
    };
  }
  const passed = result.exitCode === 0;
  const passOutput = result.oracleReport
    ? `Oracle passed (${result.oracleReport.summary.passed}/${result.oracleReport.summary.selected})`
    : trimOutput(result.stdout, result.stderr);
  return {
    name,
    passed,
    severity,
    exitCode: result.exitCode,
    durationMs,
    output: passed
      ? passOutput
      : logRef
        ? `Exit ${result.exitCode}${reportSummary}. ${logRef}`
        : trimOutput(result.stdout, result.stderr, `Exit ${result.exitCode}`),
    ...(passed ? {} : logDir),
    ...oracleReport,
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
      const hasDepPolicy = !spec.policy.allowExternalDependencies || spec.policy.prohibitedDependencies.length > 0;

      let parsedManifests: Map<string, ParsedPackageManifest> | undefined;
      let manifestError: string | undefined;
      const manifestStart = performance.now();
      if (job.adapter.dependencies && (hasDepPolicy || (request.unit && !request.unit.packageName))) {
        try {
          parsedManifests = await readManifests(job.adapter, job.cwd, job.files);
        } catch (error) {
          manifestError = error instanceof Error ? error.message : String(error);
        }
      }

      const unitPkg = request.unit
        ? resolveUnitPackage(request.unit, parsedManifests, manifestError)
        : undefined;
      const unitPath = request.unit ? assertSafeUnitPath(request.unit.root) : undefined;
      const vars: Record<string, string> = {
        RAA_SCOPE: request.scope,
        ...(request.unit
          ? {
              RAA_UNIT_ID: request.unit.id,
              RAA_UNIT_PATH: unitPath!,
              RAA_UNIT_PACKAGE: unitPkg ?? request.unit.id,
            }
          : {}),
      };

      if (hasDepPolicy) {
        const depResult = manifestError
          ? { ok: false, output: manifestError }
          : await checkDependencyPolicy(spec, job.adapter, job.cwd, job.files, parsedManifests);
        const depCheck: CheckResult = {
          name: 'dependencies',
          passed: depResult.ok,
          severity: 'hard',
          exitCode: depResult.ok ? 0 : 1,
          durationMs: Math.round(performance.now() - manifestStart),
          output: depResult.output,
        };
        results.push(depCheck);
        if (!depCheck.passed) return;
      }

      const buildCmd = scoped ? (commands.build?.unit ?? commands.build?.workspace) : commands.build?.workspace;
      if (request.includeBuild !== false && buildCmd) {
        const buildResult = await runCommandCheck(
          job,
          'build',
          expandCommand(buildCmd, unitPkg, unitPath),
          'hard',
          vars,
        );
        results.push(buildResult);
        if (!buildResult.passed) return;
      }

      if (request.scope === 'scaffold') return;

      const testCmd = scoped ? (commands.test?.unit ?? commands.test?.workspace) : commands.test?.workspace;
      if (request.includeTest !== false && testCmd) {
        results.push(await runCommandCheck(
          job,
          'test',
          expandCommand(testCmd, unitPkg, unitPath),
          'hard',
          vars,
        ));
      }

      const lintEnabled = spec.checks.lint !== 'off' && request.includeLint !== false;
      const lintCmd = scoped ? (commands.lint?.unit ?? commands.lint?.workspace) : commands.lint?.workspace;
      if (lintEnabled && lintCmd) {
        const lintSeverity = spec.checks.lint === 'hard' ? 'hard' : 'advisory';
        results.push(await runCommandCheck(
          job,
          'lint',
          expandCommand(lintCmd, unitPkg, unitPath),
          lintSeverity,
          vars,
        ));
      }

      if (request.includeFormatCheck && commands.format?.check) {
        results.push(await runCommandCheck(
          job,
          'format',
          expandCommand(commands.format.check, unitPkg, unitPath),
          'advisory',
          vars,
        ));
      }

      if (request.scope === 'workspace' && request.includeOracle !== false && spec.target.oracle) {
        const finalOracle = request.oracleMode === 'final' && Boolean(spec.target.oracle.finalCommand);
        const oracleCommand = finalOracle ? spec.target.oracle.finalCommand! : spec.target.oracle.command;
        if (request.failFastOracleFilter && !request.oracleFilter) {
          const failFastResult = await runCommandCheck(
            job,
            'oracle',
            oracleCommand,
            'hard',
            { ...vars, RAA_ORACLE_FILTER: request.failFastOracleFilter },
            {
              oracleFilter: request.failFastOracleFilter,
              serviceSession: request.serviceSession,
            },
          );
          if (!failFastResult.passed) {
            results.push(failFastResult);
            return;
          }
        }
        const oracleVars: Record<string, string> = request.oracleFilter
          ? { ...vars, RAA_ORACLE_FILTER: request.oracleFilter }
          : vars;
        results.push(await runCommandCheck(job, 'oracle', oracleCommand, 'hard', oracleVars, {
          oracleFilter: request.oracleFilter,
          serviceSession: request.serviceSession,
        }));
      }
    });
    return results;
  };
}
