import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Real-subprocess fake Copilot CLI used by the no-network subprocess contract tier.
 *
 * Parses the actual CLI flags emitted by `AamfCopilotBackend`, reads the real
 * `ContextBuilder` JSON file referenced in `-p`, enforces Copilot CLI tool
 * contracts (such as pre-existing parent directories for no-execute write
 * agents), performs real filesystem mutations, and emits Copilot CLI JSONL.
 */
export function runFakeCopilotCli(scenarioConfigPath) {
  const args = process.argv.slice(2);
  const scenario = scenarioConfigPath && existsSync(scenarioConfigPath)
    ? JSON.parse(readFileSync(scenarioConfigPath, 'utf-8'))
    : {};

  const promptIndex = args.indexOf('-p');
  if (promptIndex === -1 || !args[promptIndex + 1]) {
    process.stderr.write('Fake Copilot CLI error: missing -p prompt argument\n');
    process.exit(2);
  }
  const prompt = args[promptIndex + 1];

  const outputFormatIndex = args.indexOf('--output-format');
  if (outputFormatIndex === -1 || args[outputFormatIndex + 1] !== 'json') {
    process.stderr.write('Fake Copilot CLI error: expected --output-format json\n');
    process.exit(2);
  }

  const excludedToolsArg = args.find(arg => arg.startsWith('--excluded-tools='));
  if (!excludedToolsArg) {
    process.stderr.write('Fake Copilot CLI error: missing --excluded-tools flag\n');
    process.exit(2);
  }

  const contextMatch = /(?:Read the authoritative invocation context before acting:|Authoritative context file \([^)]*\):)\r?\n([^\r\n]+)/.exec(prompt);
  if (!contextMatch) {
    process.stderr.write('Fake Copilot CLI error: could not locate contextPath in prompt\n');
    process.exit(2);
  }
  const contextPath = contextMatch[1].trim();
  const context = JSON.parse(readFileSync(contextPath, 'utf-8'));

  const projectRoot = process.cwd();
  const targetRoot = context.config?.target?.outputPath
    ? resolve(context.config.target.outputPath)
    : projectRoot;

  const verifiedParentDirs = [];
  const actions = [];

  function strictCreateFile(filePath, content) {
    const parentDir = dirname(filePath);
    if (!existsSync(parentDir)) {
      process.stderr.write(
        `Parent directory does not exist for ${context.agent}: ${parentDir} ` +
        '(Copilot CLI create tool contract)\n',
      );
      process.exit(1);
    }
    verifiedParentDirs.push(parentDir);
    writeFileSync(filePath, content, 'utf-8');
    actions.push(`strict-write:${filePath}`);
  }

  function resolveTargetPath(filePath) {
    if (isAbsolute(filePath)) return resolve(filePath);
    const fromProject = resolve(projectRoot, filePath);
    const relFromTarget = relative(targetRoot, fromProject);
    if (relFromTarget !== '..' && !relFromTarget.startsWith(`..${sep}`) && !isAbsolute(relFromTarget)) {
      return fromProject;
    }
    return resolve(targetRoot, filePath);
  }

  function readState() {
    if (!scenario.stateFile || !existsSync(scenario.stateFile)) return {};
    return JSON.parse(readFileSync(scenario.stateFile, 'utf-8'));
  }

  function writeState(nextState) {
    if (!scenario.stateFile) return;
    mkdirSync(dirname(scenario.stateFile), { recursive: true });
    writeFileSync(scenario.stateFile, JSON.stringify(nextState, null, 2), 'utf-8');
  }

  function recordTrace(extra = {}) {
    if (!scenario.traceFile) return;
    mkdirSync(dirname(scenario.traceFile), { recursive: true });
    const entry = {
      agent: context.agent,
      phase: context.phase,
      taskId: context.taskId ?? null,
      outputPath: context.outputPath ?? null,
      targetFiles: context.payload?.targetFiles ?? null,
      excludedTools: excludedToolsArg,
      hasDenyWrite: args.includes('--deny-tool=write'),
      hasDenyShell: args.includes('--deny-tool=shell'),
      verifiedParentDirs,
      actions,
      ...extra,
    };
    appendFileSync(scenario.traceFile, `${JSON.stringify(entry)}\n`, 'utf-8');
  }

  function emitJsonl(structuredOutput, exitCode = 0) {
    const events = [
      {
        type: 'assistant.tool_call',
        data: { toolName: 'view' },
      },
      {
        type: 'assistant.message',
        data: {
          content: `\`\`\`aamf-json\n${JSON.stringify(structuredOutput)}\n\`\`\``,
          outputTokens: 16,
        },
      },
      {
        type: 'result',
        data: {
          exitCode,
          usage: {
            inputTokens: 120,
            outputTokens: 32,
            cachedInputTokens: 16,
            premiumRequests: 1,
          },
        },
      },
    ];
    for (const event of events) {
      process.stdout.write(`${JSON.stringify(event)}\n`);
    }
  }

  const failureRule = Array.isArray(scenario.failAgents)
    ? scenario.failAgents.find(
        rule => rule.agent === context.agent && (rule.phase == null || rule.phase === context.phase),
      )
    : undefined;
  if (failureRule) {
    const failedOutput = {
      status: 'failed',
      ...(context.taskId ? { taskId: context.taskId } : {}),
      notes: failureRule.message ?? `Injected failure for ${context.agent}`,
    };
    recordTrace({ failed: true, failureReason: failedOutput.notes });
    emitJsonl(failedOutput, 1);
    process.stderr.write(`${failedOutput.notes}\n`);
    process.exit(1);
  }

  let structuredOutput = {
    status: 'completed',
    ...(context.taskId ? { taskId: context.taskId } : {}),
    tokenUsage: { prompt: 120, completion: 32, total: 152 },
  };

  switch (context.agent) {
    case 'knowledge-builder': {
      // Copilot CLI's create tool fails if parent directories do not pre-exist.
      strictCreateFile(join(context.outputPath, 'index.md'), '# Knowledge Base\n');
      strictCreateFile(join(context.outputPath, 'architecture.md'), '# Architecture\n');
      strictCreateFile(join(context.outputPath, 'integrations.md'), '# Integrations\n');
      strictCreateFile(join(context.outputPath, 'modules', 'calculator.md'), '# Calculator Module\n');
      break;
    }

    case 'migration-planner': {
      strictCreateFile(join(context.outputPath, 'strategy.md'), '# Migration Strategy\n');
      break;
    }

    case 'adjudicator': {
      structuredOutput = {
        ...structuredOutput,
        outputFiles: [],
        decision: {
          selectedOption: 'Strategy A',
          rationale: 'Dependency-ordered migration preserves behavioral contracts.',
          tradeOffs: ['Incremental integration'],
          risks: [{ description: 'Cross-module edge cases', mitigation: 'Parity verification' }],
        },
      };
      break;
    }

    case 'code-migrator': {
      const state = readState();
      const targetFiles = Array.isArray(context.payload?.targetFiles)
        ? context.payload.targetFiles.filter(item => typeof item === 'string')
        : [];
      const deleteMatches = Array.isArray(scenario.deleteTargetFilesMatching)
        ? scenario.deleteTargetFilesMatching
        : [];

      if (context.phase === 4 && scenario.mutateBaselineFile && !state.baselineMutated) {
        const baselinePath = resolveTargetPath(scenario.mutateBaselineFile);
        mkdirSync(dirname(baselinePath), { recursive: true });
        writeFileSync(baselinePath, 'export const baseline = 999; // mutated by failing task\n', 'utf-8');
        actions.push(`mutate-baseline:${baselinePath}`);
        state.baselineMutated = true;
      }

      if (context.phase === 4 && scenario.createStaleStub && !state.staleStubCreated) {
        const stubPath = resolveTargetPath(scenario.createStaleStub);
        mkdirSync(dirname(stubPath), { recursive: true });
        writeFileSync(stubPath, 'export const staleStub = true;\n', 'utf-8');
        actions.push(`create-stale-stub:${stubPath}`);
        state.staleStubCreated = true;
      }

      for (const rawTargetFile of targetFiles) {
        const resolvedPath = resolveTargetPath(rawTargetFile);
        const shouldDelete = deleteMatches.some(pattern => resolvedPath.endsWith(pattern));
        if (shouldDelete) {
          if (!existsSync(resolvedPath)) {
            process.stderr.write(`Fake Copilot CLI error: expected file to delete does not exist: ${resolvedPath}\n`);
            process.exit(1);
          }
          unlinkSync(resolvedPath);
          actions.push(`delete:${resolvedPath}`);
        } else {
          mkdirSync(dirname(resolvedPath), { recursive: true });
          const symbol = (context.taskId ?? 'migration').replace(/[^a-zA-Z0-9_$]/g, '_');
          const content = context.phase === 5
            ? `export const ${symbol} = 'remediated-in-phase-5';\n`
            : `export const ${symbol} = true;\n`;
          writeFileSync(resolvedPath, content, 'utf-8');
          actions.push(`write:${resolvedPath}`);
        }
      }

      writeState(state);
      break;
    }

    case 'parity-failure-resolver': {
      const targetFiles = Array.isArray(context.payload?.targetFiles)
        ? context.payload.targetFiles.filter(item => typeof item === 'string')
        : [];
      const deleteMatches = Array.isArray(scenario.deleteTargetFilesMatching)
        ? scenario.deleteTargetFilesMatching
        : [];

      for (const rawTargetFile of targetFiles) {
        const resolvedPath = resolveTargetPath(rawTargetFile);
        const shouldDelete = deleteMatches.some(pattern => resolvedPath.endsWith(pattern));
        if (shouldDelete) {
          if (!existsSync(resolvedPath)) {
            process.stderr.write(`Fake Copilot CLI error: expected file to delete does not exist: ${resolvedPath}\n`);
            process.exit(1);
          }
          unlinkSync(resolvedPath);
          actions.push(`delete:${resolvedPath}`);
        } else {
          mkdirSync(dirname(resolvedPath), { recursive: true });
          const symbol = (context.taskId ?? 'migration').replace(/[^a-zA-Z0-9_$]/g, '_');
          const content = context.phase === 5
            ? `export const ${symbol} = 'remediated-in-phase-5';\n`
            : `export const ${symbol} = true;\n`;
          writeFileSync(resolvedPath, content, 'utf-8');
          actions.push(`write:${resolvedPath}`);
        }
      }

      structuredOutput = {
        ...structuredOutput,
        failureType: context.payload?.failureType ?? 'parity',
        strategyApplied: 'Applied Phase 5 parity fix',
        attempts: context.payload?.attemptNumber ?? 1,
        scopeReduced: false,
      };
      break;
    }

    case 'parity-verifier': {
      structuredOutput = {
        ...structuredOutput,
        parity: 'pass',
        issues: [],
      };
      break;
    }

    case 'test-writer': {
      const suite = context.payload?.e2eSuiteBrief;
      const outputLocation = suite && typeof suite.outputLocation === 'string'
        ? suite.outputLocation
        : join('tests', `${context.taskId ?? 'migration'}.test.ts`);
      const testPath = resolveTargetPath(outputLocation);
      mkdirSync(dirname(testPath), { recursive: true });
      writeFileSync(
        testPath,
        "import { describe, expect, it } from 'vitest';\n\ndescribe('subprocess contract', () => {\n  it('passes', () => expect(true).toBe(true));\n});\n",
        'utf-8',
      );
      actions.push(`write:${testPath}`);
      structuredOutput = {
        ...structuredOutput,
        outputFiles: [relative(targetRoot, testPath).replaceAll('\\', '/')],
      };
      break;
    }

    case 'final-parity-checker': {
      const state = readState();
      const checkCount = (state.finalParityCheckCount ?? 0) + 1;
      state.finalParityCheckCount = checkCount;
      writeState(state);
      const scopeId = (context.payload?.scope && typeof context.payload.scope.scopeId === 'string')
        ? context.payload.scope.scopeId
        : (context.taskId || 'whole-repo');

      if (scenario.phase5NeedsReview && checkCount === 1) {
        structuredOutput = {
          ...structuredOutput,
          status: 'needs-review',
          fixes: scenario.phase5NeedsReview.fixes,
          coverage: [
            {
              scopeId,
              status: 'failed',
              evidence: `Detected parity gaps in ${scopeId}`,
            },
          ],
        };
      } else {
        if (scenario.phase5NeedsReview?.verifyDeletedFile) {
          const deletedPath = resolveTargetPath(scenario.phase5NeedsReview.verifyDeletedFile);
          if (existsSync(deletedPath)) {
            process.stderr.write(`Fake Copilot CLI error: expected deleted file still exists: ${deletedPath}\n`);
            process.exit(1);
          }
        }
        if (scenario.phase5NeedsReview?.verifyUpdatedFile) {
          const updatedPath = resolveTargetPath(scenario.phase5NeedsReview.verifyUpdatedFile);
          const content = existsSync(updatedPath) ? readFileSync(updatedPath, 'utf-8') : '';
          if (!content.includes('remediated-in-phase-5')) {
            process.stderr.write(`Fake Copilot CLI error: expected phase-5 fix in ${updatedPath}\n`);
            process.exit(1);
          }
        }
        structuredOutput = {
          ...structuredOutput,
          fixes: [],
          coverage: [
            {
              scopeId,
              status: 'passed',
              evidence: `Verified assigned scope ${scopeId}`,
            },
          ],
        };
      }
      break;
    }

    case 'e2e-test-crafter': {
      const testPath = join(targetRoot, 'tests', 'e2e', 'calculator.test.ts');
      structuredOutput = {
        ...structuredOutput,
        outputFiles: [],
        suites: [
          {
            id: 'suite-001',
            name: 'Calculator workflow',
            purpose: 'Verify the migrated calculator workflow.',
            targetFiles: ['calculator.ts'],
            kbReferences: ['calculator'],
            framework: 'vitest',
            outputLocation: testPath,
            scenarios: ['adds two numbers'],
          },
        ],
      };
      break;
    }

    case 'documentation-writer': {
      // Copilot CLI's create tool fails if parent directories do not pre-exist.
      strictCreateFile(join(context.outputPath, 'migration-guide.md'), '# Migration Guide\n');
      break;
    }

    case 'idiomatic-reviewer': {
      structuredOutput = { ...structuredOutput, issues: [] };
      break;
    }

    case 'idiomatic-planner': {
      structuredOutput = { ...structuredOutput, tasks: [] };
      break;
    }

    default:
      break;
  }

  recordTrace({ status: structuredOutput.status });
  emitJsonl(structuredOutput, 0);
}
