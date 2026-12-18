/**
 * `$0` Pre-Flight Readiness Checker (`runPreflight`).
 *
 * Verifies source directory, target Git repository health, host OS confinement
 * capability (failing closed when `pipeline.confinement.enabled` is true),
 * SCIP indexer availability, agent backend CLI/replay dir, and target
 * LanguagePack toolchain commands before spending any LLM tokens.
 *
 * @module pipeline/runtime/preflight
 */

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { collectHoistedBinDirs } from '@jafreck/lore';
import { resolveLanguageMetadata } from '../../languages/metadata.js';
import { resolveTargetLanguagePack } from '../../languages/registry.js';
import type { MigrationSpec } from '../../spec/schema.js';
import { SandboxService } from '../../workspace/sandbox.js';

const execFileAsync = promisify(execFile);

export interface PreflightCheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly severity: 'error' | 'warning' | 'info';
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface PreflightReport {
  readonly ok: boolean;
  readonly checks: readonly PreflightCheckResult[];
  readonly summary: string;
}

export interface PreflightOptions {
  /** Skip SCIP indexer binary availability check. */
  readonly skipIndex?: boolean;
  /** Optional injected SandboxService (for deterministic testing). */
  readonly sandbox?: Pick<SandboxService, 'confined' | 'preflightCheck'>;
  /** Optional binary lookup override (for deterministic testing). */
  readonly whichFn?: (binary: string) => Promise<string | undefined>;
  readonly checkGit?: (binary: string, targetPath: string) => Promise<void>;
}

async function checkNativeGit(binary: string, targetPath: string): Promise<void> {
  await execFileAsync(binary, ['-C', targetPath, 'rev-parse', '--git-common-dir'], {
    timeout: 10_000,
    encoding: 'utf-8',
  });
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function defaultWhich(binary: string, extraDirs: readonly string[], toolchainDirs: readonly string[]): Promise<string | undefined> {
  if (!binary.trim()) return undefined;
  if (isAbsolute(binary)) {
    return (await isExecutable(binary)) ? binary : undefined;
  }
  const pathDirs = [
    ...extraDirs,
    ...(process.env['PATH'] ?? '').split(delimiter),
    ...toolchainDirs,
    '/opt/homebrew/bin',
  ].filter(Boolean);
  for (const dir of new Set(pathDirs)) {
    const candidate = join(dir, binary);
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function extractCommandBinary(command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  const tokens = trimmed.split(/\s+/);
  for (const token of tokens) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
    return token.replace(/^['"]|['"]$/g, '');
  }
  return undefined;
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Execute all `$0` pre-flight readiness checks for a `MigrationSpec`.
 */
export async function runPreflight(
  spec: MigrationSpec,
  options: PreflightOptions = {},
): Promise<PreflightReport> {
  const configuredLanguages = [...(spec.source.languages ?? [spec.source.language]), spec.target.language];
  const toolchainDirs = configuredLanguages.flatMap((lang) =>
    (resolveLanguageMetadata(lang, spec.languages).toolchainBinDirs ?? []).map((dir) => join(homedir(), dir)),
  );
  const which = options.whichFn ?? ((binary: string) => defaultWhich(binary, [], toolchainDirs));
  const checks: PreflightCheckResult[] = [];

  // 1. Source path check
  const sourcePath = resolve(spec.source.path);
  if (await isDirectory(sourcePath)) {
    checks.push({
      name: 'source-path',
      ok: true,
      severity: 'info',
      message: `Source directory exists: ${sourcePath}`,
    });
  } else {
    checks.push({
      name: 'source-path',
      ok: false,
      severity: 'error',
      message: `Source directory does not exist or is not a directory: ${sourcePath}`,
    });
  }

  // 2. Git binary & target Git repo health / autoInit eligibility
  const gitBin = await which('git');
  const targetPath = resolve(spec.target.outputPath);
  if (!gitBin) {
    checks.push({
      name: 'target-git',
      ok: false,
      severity: 'error',
      message: 'Required binary "git" not found on PATH',
    });
  } else {
    const targetExists = await isDirectory(targetPath);
    const hasDotGit = targetExists && (await access(join(targetPath, '.git')).then(() => true, () => false));
    if (hasDotGit) {
      try {
        await (options.checkGit ?? checkNativeGit)(gitBin, targetPath);
        checks.push({
          name: 'target-git',
          ok: true,
          severity: 'info',
          message: `Target Git repository healthy at ${targetPath}`,
        });
      } catch (err) {
        checks.push({
          name: 'target-git',
          ok: false,
          severity: 'error',
          message: `Target Git repository at ${targetPath} is unhealthy: ${(err as Error).message}`,
        });
      }
    } else if (spec.target.git.autoInit) {
      checks.push({
        name: 'target-git',
        ok: true,
        severity: 'info',
        message: `Target path ${targetPath} eligible for safe autoInit (operator files untouched)`,
      });
    } else {
      checks.push({
        name: 'target-git',
        ok: false,
        severity: 'error',
        message: `Target path ${targetPath} is not a Git repository and target.git.autoInit is false`,
      });
    }
  }

  // 3. Host OS confinement check (fails closed when enabled and unsupported)
  const confinementEnabled = spec.pipeline.confinement.enabled;
  if (!confinementEnabled) {
    checks.push({
      name: 'sandbox-confinement',
      ok: true,
      severity: 'warning',
      message: 'OS-level confinement is disabled in spec.pipeline.confinement.enabled=false',
    });
  } else {
    const stateDir = resolve(spec.pipeline.stateDir);
    const sandbox =
      options.sandbox
      ?? new SandboxService({
        confinementEnabled: true,
        protectedRoots: {
          operatorRoot: targetPath,
          gitDir: join(targetPath, '.git'),
          stateDir,
          sourceRoot: sourcePath,
        },
        scratchBaseDir: join(stateDir, 'sandbox-preflight'),
      });
    try {
      const res = await sandbox.preflightCheck();
      if (res.ok && res.confined) {
        checks.push({
          name: 'sandbox-confinement',
          ok: true,
          severity: 'info',
          message: `OS confinement verified (${res.mechanism} on ${res.platform})`,
          details: { mechanism: res.mechanism, platform: res.platform },
        });
      } else {
        checks.push({
          name: 'sandbox-confinement',
          ok: false,
          severity: 'error',
          message: `OS confinement enabled but not actively enforced (mechanism=${res.mechanism}, platform=${res.platform})`,
          details: { mechanism: res.mechanism, platform: res.platform },
        });
      }
    } catch (err) {
      checks.push({
        name: 'sandbox-confinement',
        ok: false,
        severity: 'error',
        message: `OS confinement preflight failed (fail-closed): ${(err as Error).message}`,
      });
    }
  }

  // 4. SCIP indexer binary availability (when not --skip-index)
  if (options.skipIndex) {
    checks.push({
      name: 'scip-indexer',
      ok: true,
      severity: 'info',
      message: 'SCIP indexer check skipped (--skip-index)',
    });
  } else {
    const langs = spec.source.languages ?? [spec.source.language];
    const missing: string[] = [];
    const found: string[] = [];
    for (const lang of langs) {
      const candidates = resolveLanguageMetadata(lang, spec.languages).scipIndexers;
      if (!candidates || candidates.length === 0) {
        found.push(`${lang} (custom/unspecified)`);
        continue;
      }
      let resolvedBin: string | undefined;
      const scipDirs = options.whichFn ? [] : [...collectHoistedBinDirs(), join(homedir(), '.lore', 'bin')];
      for (const bin of candidates) {
        resolvedBin = options.whichFn ? await which(bin) : await defaultWhich(bin, scipDirs, toolchainDirs);
        if (resolvedBin) break;
      }
      if (resolvedBin) {
        found.push(`${lang}:${resolvedBin}`);
      } else {
        missing.push(`${lang} (expected ${candidates.join(' or ')})`);
      }
    }
    if (missing.length > 0) {
      checks.push({
        name: 'scip-indexer',
        ok: false,
        severity: 'error',
        message: `Missing SCIP indexer binary for: ${missing.join(', ')}`,
        details: { missing, found },
      });
    } else {
      checks.push({
        name: 'scip-indexer',
        ok: true,
        severity: 'info',
        message: `SCIP indexer(s) available: ${found.join(', ')}`,
        details: { found },
      });
    }
  }

  // 5. Configured agent backend CLI / replay directory
  if (spec.agents.runtime === 'replay') {
    const replayDir = spec.agents.replayDir ? resolve(spec.agents.replayDir) : undefined;
    if (replayDir && (await isDirectory(replayDir))) {
      checks.push({
        name: 'agent-backend',
        ok: true,
        severity: 'info',
        message: `Replay backend fixture directory exists: ${replayDir}`,
      });
    } else {
      checks.push({
        name: 'agent-backend',
        ok: false,
        severity: 'error',
        message: `Replay backend requires an existing agents.replayDir directory (got: ${replayDir ?? 'unset'})`,
      });
    }
  } else {
    const cliBin = spec.agents.cliCommand?.trim() || (spec.agents.runtime === 'copilot' ? 'copilot' : 'claude');
    const resolvedCli = await which(cliBin);
    if (resolvedCli) {
      checks.push({
        name: 'agent-backend',
        ok: true,
        severity: 'info',
        message: `Agent backend "${spec.agents.runtime}" CLI resolved: ${resolvedCli}`,
      });
    } else {
      checks.push({
        name: 'agent-backend',
        ok: false,
        severity: 'error',
        message: `Agent backend "${spec.agents.runtime}" CLI "${cliBin}" not found on PATH`,
      });
    }
  }

  // 6. Target LanguagePack toolchain / hydrated commands
  const pack = resolveTargetLanguagePack(spec.target.language, spec.languages);
  const commandsToCheck = [
    ['build', spec.target.commands.build],
    ['test', spec.target.commands.test],
    ['lint', spec.target.commands.lint],
    ['source-policy', spec.policy.sourcePolicyCommand],
    ['dependency-graph', spec.target.commands.dependencyGraph],
  ] as const;

  const missingBins: string[] = [];
  const verifiedBins: string[] = [];
  const seenBins = new Set<string>();
  for (const [label, cmd] of commandsToCheck) {
    if (!cmd) continue;
    const bin = extractCommandBinary(cmd);
    if (!bin || seenBins.has(bin)) continue;
    seenBins.add(bin);
    const resolvedBin = await which(bin);
    if (resolvedBin) {
      verifiedBins.push(`${label}:${bin}`);
    } else {
      missingBins.push(`${label} ("${bin}" from "${cmd}")`);
    }
  }

  if (missingBins.length > 0) {
    checks.push({
      name: 'target-toolchain',
      ok: false,
      severity: 'error',
      message: `Target toolchain (${pack.id}) missing executable(s): ${missingBins.join(', ')}`,
      details: { languagePack: pack.id, missingBins, verifiedBins },
    });
  } else {
    checks.push({
      name: 'target-toolchain',
      ok: true,
      severity: 'info',
      message:
        verifiedBins.length > 0
          ? `Target toolchain (${pack.id}) verified: ${verifiedBins.join(', ')}`
          : `Target language pack (${pack.id}) resolved (no build/test commands configured)`,
      details: { languagePack: pack.id, verifiedBins },
    });
  }

  if (!spec.policy.sourcePolicyCommand) {
    checks.push({
      name: 'source-policy-evidence',
      ok: true,
      severity: 'warning',
      message: 'No policy.sourcePolicyCommand configured. Certification requires analyzer coverage or an explicit source-policy-unavailable waiver for each unavailable rule.',
    });
  }
  if ((!spec.policy.allowExternalDependencies || spec.policy.prohibitedDependencies.length > 0)
    && !spec.target.commands.dependencyGraph && !pack.dependencyGraphProvider) {
    checks.push({
      name: 'resolved-dependency-evidence',
      ok: true,
      severity: 'warning',
      message: 'This pack has no resolved dependency provider. Certification requires target.commands.dependencyGraph or an explicit resolved-dependencies waiver.',
    });
  }

  const failed = checks.filter((c) => !c.ok);
  const warnings = checks.filter((c) => c.severity === 'warning');
  const ok = failed.length === 0;
  const summary = ok
    ? `Preflight passed (${checks.length} checks${warnings.length > 0 ? `, ${warnings.length} warning(s)` : ''})`
    : `Preflight failed (${failed.length}/${checks.length} failed): ${failed.map((c) => c.name).join(', ')}`;

  return { ok, checks, summary };
}
