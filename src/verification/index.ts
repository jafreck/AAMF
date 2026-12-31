import { join } from 'node:path';
import { dirname, join as posixJoin } from 'node:path/posix';
import type { SandboxExecResult } from '@cadre-dev/framework/sandbox';
import { isManualOracle, type RuntimeOracleConfig, type Spec } from '../config.ts';
import { packageName, type CheckName, type CheckRequest, type CheckResult, type CheckRunner, type Unit } from '../contracts.ts';
import { readdirIfPresent } from '../fs.ts';
import {
  checkDependencyPolicy,
  language,
  readManifests,
  resolveCommands,
  type ParsedPackageManifest,
} from '../languages/index.ts';
import {
  formatInSandbox,
  NON_ORACLE_MAX_BUFFER_BYTES,
  ORACLE_SUMMARY_BUFFER_BYTES,
  reconcileInSandbox,
  resolveLanguageHostPaths,
  resolveReadablePathRoots,
  withOracleLogs,
  withSandboxSession,
} from './sandbox.ts';
import { withOracleServices } from './services.ts';

const MAX_OUTPUT_BYTES = 32 * 1024;
const MAX_ORACLE_SUMMARY_BYTES = 4 * 1024;
const TRUNCATION_MARKER = '\n... [truncated] ...\n';
const MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, 'utf8');
const SAFE_UNIT_PATH = /^[a-zA-Z0-9_./-]+$/;

export function sliceHeadUtf8(text: string, maxBytes: number): string {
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

export function trimOutput(
  stdout: string,
  stderr: string,
  prefix?: string,
  maxBytes = MAX_OUTPUT_BYTES,
): string {
  const combined = [prefix, stderr.trim(), stdout.trim()].filter(Boolean).join('\n').trim();
  if (!combined) return 'Exit 0';
  if (Buffer.byteLength(combined, 'utf8') <= maxBytes) return combined;
  const budget = Math.max(0, maxBytes - MARKER_BYTES);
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

function formatCheckOutput(
  stdout: string,
  stderr: string,
  prefix: string | undefined,
  logDir: string | undefined,
): string {
  if (!logDir) return trimOutput(stdout, stderr, prefix);
  const summary = trimOutput(stdout, stderr, prefix, MAX_ORACLE_SUMMARY_BYTES);
  return `${summary}\nFull logs: ${logDir}`;
}

function buildCheckResult(
  name: CheckName,
  severity: 'hard' | 'advisory',
  start: number,
  result: SandboxExecResult,
  logDir?: string,
): CheckResult {
  const durationMs = Math.round(performance.now() - start);
  const logEntry = logDir ? { logDir } : {};
  if (result.timedOut) {
    return {
      name,
      passed: false,
      severity,
      exitCode: result.exitCode,
      durationMs,
      output: formatCheckOutput(result.stdout, result.stderr, 'Timed out', logDir),
      ...logEntry,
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
      output: formatCheckOutput(result.stdout, result.stderr, `Signal ${result.signal}`, logDir),
      ...logEntry,
    };
  }
  const passed = result.exitCode === 0;
  return {
    name,
    passed,
    severity,
    exitCode: result.exitCode,
    durationMs,
    output: formatCheckOutput(
      result.stdout,
      result.stderr,
      passed ? undefined : `Exit ${result.exitCode}`,
      passed ? undefined : logDir,
    ),
    ...(passed ? {} : logEntry),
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

export function createChecker(
  spec: Spec,
  resolveOracle?: () => Promise<RuntimeOracleConfig | undefined> | RuntimeOracleConfig | undefined,
): CheckRunner {
  const commands = resolveCommands(spec);
  return async (request: CheckRequest): Promise<CheckResult[]> => {
    const results: CheckResult[] = [];
    const needOracle = request.scope === 'workspace' && request.includeOracle !== false && Boolean(spec.target.oracle);
    const runtimeOracle: RuntimeOracleConfig | undefined = needOracle
      ? (resolveOracle
          ? await resolveOracle()
          : (isManualOracle(spec.target.oracle) ? spec.target.oracle : undefined))
      : undefined;
    let targetHostPaths: Awaited<ReturnType<typeof resolveLanguageHostPaths>> | undefined;
    let oracleHostPaths: Awaited<ReturnType<typeof resolveLanguageHostPaths>> | undefined;
    await withSandboxSession(spec, request.signal, {
      prefix: 'check-',
      workspace: { kind: 'clone', sourceCwd: request.cwd },
      sharedCache: true,
    }, async session => {
      const adapter = session.adapters[0]!;
      const scoped = request.scope === 'unit';
      const hasDepPolicy = spec.dependencies !== 'allow-all';

      const unitPath = request.unit ? assertSafeUnitPath(request.unit.root) : undefined;
      let parsedManifests: Map<string, ParsedPackageManifest> | undefined;
      let manifestError: string | undefined;
      let repoFiles: readonly string[] | undefined;
      const manifestStart = performance.now();
      if (adapter.dependencies && hasDepPolicy) {
        try {
          repoFiles = await session.getFiles();
          parsedManifests = await readManifests(adapter, session.cwd, repoFiles);
        } catch (error) {
          manifestError = error instanceof Error ? error.message : String(error);
        }
      } else if (adapter.dependencies && request.unit && !request.unit.packageName) {
        try {
          const unitDir = unitPath === '.' ? session.cwd : join(session.cwd, unitPath!);
          const entries = await readdirIfPresent(unitDir, { withFileTypes: true });
          const localFiles = entries
            .filter(entry => entry.isFile())
            .map(entry => (unitPath === '.' ? entry.name : posixJoin(unitPath!, entry.name)));
          if (localFiles.length) {
            parsedManifests = await readManifests(adapter, session.cwd, localFiles);
          }
        } catch (error) {
          manifestError = error instanceof Error ? error.message : String(error);
        }
      }

      const unitPkg = request.unit
        ? resolveUnitPackage(request.unit, parsedManifests, manifestError)
        : undefined;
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

      const emitCheck = (phase: 'start' | 'finish', name: CheckName) => {
        request.onCheck?.({ phase, name, results: [...results] });
      };

      const recordCheck = async (
        name: CheckName,
        command: string,
        severity: 'hard' | 'advisory',
        checkVars: Record<string, string> = vars,
      ): Promise<CheckResult> => {
        request.signal.throwIfAborted();
        emitCheck('start', name);
        const start = performance.now();
        const hostPaths = targetHostPaths ??= await resolveLanguageHostPaths(
          spec,
          process.env,
          [spec.target.language],
        );
        const execResult = await session.exec(command, {
          managedReadableRoots: [request.sourceRoot, ...hostPaths.roots],
          maxBuffer: NON_ORACLE_MAX_BUFFER_BYTES,
          vars: {
            ...hostPaths.env,
            RAA_SOURCE_PATH: request.sourceRoot,
            RAA_TARGET_PATH: session.cwd,
            ...checkVars,
          },
        });
        const result = buildCheckResult(name, severity, start, execResult);
        results.push(result);
        emitCheck('finish', name);
        return result;
      };

      if (hasDepPolicy) {
        request.signal.throwIfAborted();
        emitCheck('start', 'dependencies');
        const depResult = manifestError
          ? { ok: false, output: manifestError }
          : await checkDependencyPolicy(spec, adapter, session.cwd, repoFiles ?? await session.getFiles(), parsedManifests);
        const depCheck: CheckResult = {
          name: 'dependencies',
          passed: depResult.ok,
          severity: 'hard',
          exitCode: depResult.ok ? 0 : 1,
          durationMs: Math.round(performance.now() - manifestStart),
          output: depResult.output,
        };
        results.push(depCheck);
        emitCheck('finish', 'dependencies');
        if (!depCheck.passed) return;
      }

      const buildCmd = scoped ? (commands.build?.unit ?? commands.build?.workspace) : commands.build?.workspace;
      if (buildCmd) {
        const buildResult = await recordCheck(
          'build',
          expandCommand(buildCmd, unitPkg, unitPath),
          'hard',
        );
        if (!buildResult.passed) return;
      }

      if (request.scope === 'scaffold') return;

      const testCmd = scoped ? (commands.test?.unit ?? commands.test?.workspace) : commands.test?.workspace;
      if (request.includeTest !== false && testCmd) {
        await recordCheck(
          'test',
          expandCommand(testCmd, unitPkg, unitPath),
          'hard',
        );
      }

      const lintEnabled = spec.checks.lint !== 'off' && request.includeLint !== false;
      const lintCmd = scoped ? (commands.lint?.unit ?? commands.lint?.workspace) : commands.lint?.workspace;
      if (lintEnabled && lintCmd) {
        const lintSeverity = spec.checks.lint === 'hard' ? 'hard' : 'advisory';
        await recordCheck(
          'lint',
          expandCommand(lintCmd, unitPkg, unitPath),
          lintSeverity,
        );
      }

      if (request.includeFormatCheck && commands.format?.check) {
        await recordCheck(
          'format',
          expandCommand(commands.format.check, unitPkg, unitPath),
          'advisory',
        );
      }

      if (request.scope === 'workspace' && request.includeOracle !== false && runtimeOracle) {
        request.signal.throwIfAborted();
        emitCheck('start', 'oracle');
        const start = performance.now();
        const oracleVars = request.oracleFilter
          ? { ...vars, RAA_ORACLE_FILTER: request.oracleFilter }
          : vars;
        const hostPaths = oracleHostPaths ??= await resolveLanguageHostPaths(
          spec,
          process.env,
          [...spec.source.languages, spec.target.language],
        );
        const oracleReadableRoots = await resolveReadablePathRoots(
          [spec.source.path, ...(runtimeOracle.readablePaths ?? [])],
          spec.stateDir,
        );
        const { value: execResult, logDir } = await withOracleLogs(spec.stateDir, 'run-', async logs =>
          withOracleServices(runtimeOracle.services, {
            filter: oracleVars.RAA_ORACLE_FILTER,
            cwd: session.cwd,
            env: {
              ...hostPaths.env,
              ...runtimeOracle.extraEnv,
              RAA_SOURCE_PATH: spec.source.path,
              RAA_TARGET_PATH: session.cwd,
              RAA_ORACLE_LOG_DIR: logs.logDir,
            },
            signal: request.signal,
            confinement: runtimeOracle.confinement,
            network: runtimeOracle.network,
            onCrash: () => logs.keep(),
          }, async services => {
            const res = await session.exec(runtimeOracle.command, {
              defaultVars: services?.env,
              vars: {
                ...hostPaths.env,
                ...runtimeOracle.extraEnv,
                RAA_SOURCE_PATH: spec.source.path,
                RAA_TARGET_PATH: session.cwd,
                RAA_ORACLE_LOG_DIR: logs.logDir,
                ...oracleVars,
              },
              managedReadableRoots: [
                ...oracleReadableRoots,
                ...hostPaths.roots,
                ...(runtimeOracle.managedReadablePaths ?? []),
              ],
              extraWritableRoots: [logs.logDir],
              timeoutMs: runtimeOracle.timeoutMs,
              network: runtimeOracle.network,
              confinement: runtimeOracle.confinement,
              forwardHostPorts: services?.ports,
              signal: services?.signal,
              onOutput: logs.onOutput,
              maxBuffer: ORACLE_SUMMARY_BUFFER_BYTES,
            });
            const failed = !res.cancelled && (res.timedOut || Boolean(res.signal) || res.exitCode !== 0);
            if (failed) logs.keep();
            return res;
          }),
        );
        const result = buildCheckResult('oracle', 'hard', start, execResult, logDir);
        results.push(result);
        emitCheck('finish', 'oracle');
      }
    });
    return results;
  };
}
