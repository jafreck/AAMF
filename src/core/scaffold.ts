/**
 * Target-repo scaffold generator.
 *
 * Reads compilation-units.json produced by the migration-planner and creates
 * the target repository skeleton via the resolved Language Pack (or an
 * explicit `languages.<id>.scaffoldCommand` when configured).
 *
 * The scaffold establishes structure and modern build defaults without leaving
 * orphan placeholder stub files behind for parity checks to flag.
 *
 * @module core/scaffold
 */

import { mkdir } from 'node:fs/promises';
import type { Logger } from '../logging/logger.js';
import { fileExists } from '../util/fs.js';
import { runTargetCommand } from './run-target-command.js';
import type { NativeConfinement } from './native-confinement.js';
import {
  resolveTargetLanguagePack,
  scaffoldGeneric,
  type ScaffoldOptions,
  type ScaffoldResult,
} from '../languages/index.js';
import { validateCompilationUnitGraph } from './task-projector.js';

export type { ScaffoldOptions, ScaffoldResult };

const DEFAULT_SCAFFOLD_COMMAND_TIMEOUT_MS = 300_000;

/**
 * Generate the target-repo scaffold from compilation units.
 *
 * Idempotent: built-in scaffolders never overwrite existing files, so
 * re-running after a partial scaffold (or after code-migrator has already
 * written files) is safe.
 */
export async function generateScaffold(
  options: ScaffoldOptions,
  logger: Logger,
  nativeConfinement?: NativeConfinement,
): Promise<ScaffoldResult> {
  const { outputPath, targetLanguage, compilationUnits, customPacks } = options;

  const result: ScaffoldResult = { filesCreated: 0, dirsCreated: 0, filesSkipped: 0 };

  if (compilationUnits.length === 0) {
    logger.info('No compilation units — skipping scaffold');
    return result;
  }

  validateCompilationUnitGraph(compilationUnits);

  // 1. Create root output directory
  if (!(await fileExists(outputPath))) {
    await mkdir(outputPath, { recursive: true });
    result.dirsCreated++;
  }

  // 2. Dispatch through the resolved Language Pack
  const pack = resolveTargetLanguagePack(targetLanguage, customPacks);
  if (pack.scaffoldCommand) {
    logger.info(`Running custom scaffold command for "${pack.id}": ${pack.scaffoldCommand}`);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(options.resolvedPath ? { PATH: options.resolvedPath } : {}),
      AAMF_TARGET_PATH: outputPath,
      AAMF_PROJECT_NAME: options.projectName,
      AAMF_TARGET_LANGUAGE: pack.id,
      ...(options.compilationUnitsFile ? { AAMF_COMPILATION_UNITS_FILE: options.compilationUnitsFile } : {}),
    };
    const proc = await runTargetCommand(nativeConfinement, outputPath, 'sh', ['-c', pack.scaffoldCommand], {
      cwd: outputPath,
      env,
      timeout: options.commandTimeoutMs ?? DEFAULT_SCAFFOLD_COMMAND_TIMEOUT_MS,
      signal: options.signal,
    });
    if (proc.exitCode !== 0) {
      const detail = [proc.stderr.trim(), proc.stdout.trim()].filter(Boolean).join('\n');
      throw new Error(
        `Custom scaffoldCommand for "${pack.id}" failed (exit ${proc.exitCode ?? 'null'}): ${detail || 'no output'}`,
      );
    }
    logger.info(`Custom scaffold command for "${pack.id}" succeeded`);
    return result;
  }

  const scaffolder = pack.scaffold ?? scaffoldGeneric;
  await scaffolder(options, result, logger);

  logger.info(
    `Scaffold complete: ${result.filesCreated} files created, ` +
    `${result.dirsCreated} dirs created, ${result.filesSkipped} files skipped (already exist)`,
  );
  return result;
}
