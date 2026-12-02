import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentLauncher } from '../../src/core/agent-launcher.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { ContextBuilder } from '../../src/agents/context-builder.js';
import { ScenarioPromptCatalog } from '../../src/agents/prompt-catalog.js';
import { loadConfig } from '../../src/config/loader.js';
import { Logger } from '../../src/logging/logger.js';
import { PHASE } from '../../src/flow/phases.js';

/**
 * Opt-in Copilot CLI compatibility smoke test.
 *
 * Exercises the real `copilot` CLI binary via AAMF's `AgentLauncher` on a
 * read-only scenario (`adjudicator`, which denies both write and shell tools
 * and therefore exercises the full `--excluded-tools` surface) across both:
 * - a Claude model (`claude-haiku-5.5` -> split-edit profile)
 * - a GPT model (`gpt-6.2-sol` -> apply-patch profile)
 *
 * Reads the emitted `.events.jsonl` log and asserts zero `Unknown tool name`
 * warnings and zero invalid-tool rejection errors.
 *
 * Gated behind `AAMF_CLI_COMPAT=1` because it requires a live `copilot` CLI
 * on PATH, network access, and an authenticated Copilot session.
 *
 * Run with:
 *   AAMF_CLI_COMPAT=1 npx vitest run tests/e2e/copilot-cli-compat.test.ts
 */
const runCliCompat = process.env.AAMF_CLI_COMPAT === '1';

const COMPAT_MODELS = ['claude-haiku-5.5', 'gpt-6.2-sol'] as const;

describe.skipIf(!runCliCompat)('Copilot CLI compatibility smoke test', () => {
  let root: string;
  let configPath: string;
  let competingStrategiesFile: string;
  let launcher: AgentLauncher;
  let contextBuilder: ContextBuilder;
  let paths: ReturnType<typeof buildRuntimePaths>;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'aamf-cli-compat-')));
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });

    competingStrategiesFile = join(root, 'competing-strategies.md');
    await writeFile(
      competingStrategiesFile,
      [
        '# Competing Migration Strategies',
        '',
        '## Option A: Dependency-ordered module migration',
        'Migrate leaf utility modules first, then dependent orchestrators, validating parity at each step.',
        '',
        '## Option B: Entry-point-first migration',
        'Migrate the CLI entry point first with temporary stubs for all dependencies.',
        '',
      ].join('\n'),
      'utf-8',
    );

    configPath = join(root, 'migration.config.json');
    await writeFile(
      configPath,
      JSON.stringify({
        projectName: 'copilot-cli-compat',
        source: { path: './source', language: 'python' },
        target: { language: 'typescript', outputPath: './target' },
        models: { default: 'claude-haiku-5.5' },
        agentBackend: {
          runtime: 'copilot',
          cliCommand: 'copilot',
          timeout: 180_000,
        },
      }, null, 2),
      'utf-8',
    );

    const config = await loadConfig(configPath);
    paths = buildRuntimePaths(root, config.projectName);
    const logger = new Logger({
      logDir: paths.logsRuntimeDir,
      level: 'warn',
      console: false,
    });
    const catalog = await ScenarioPromptCatalog.load({ vars: { loreEnabled: 'true' } });
    launcher = new AgentLauncher(config, root, logger, catalog);
    await launcher.init();
    contextBuilder = new ContextBuilder(config, paths.root, paths);
  }, 60_000);

  afterAll(async () => {
    if (root) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(COMPAT_MODELS)(
    'invokes real copilot CLI with %s and emits zero Unknown tool name warnings in .events.jsonl',
    async model => {
      const workItemId = `compat-${model.replace(/[^a-z0-9-]/gi, '-')}`;
      const { contextPath, outputPath } = await contextBuilder.buildContext(
        'adjudicator',
        PHASE.PLANNING,
        workItemId,
        {
          competingStrategiesFile,
          decisionType: 'migration-strategy',
        },
      );

      const result = await launcher.launchAgent({
        agent: 'adjudicator',
        contextPath,
        outputPath,
        phase: PHASE.PLANNING,
        workItemId,
        invocationId: `cli-compat-${workItemId}`,
        modelOverride: model,
      });

      expect(result.timedOut).toBe(false);
      expect(result.exitCode).toBe(0);
      expect(result.success).toBe(true);
      expect(result.extensions.outputParsed).toBe(true);

      const agentLogDir = join(paths.logsAgentsDir, 'adjudicator', workItemId);
      const logFiles = await readdir(agentLogDir);
      const eventsFiles = logFiles.filter(file => file.endsWith('.events.jsonl'));
      expect(eventsFiles.length).toBeGreaterThan(0);

      const rawEvents = await readFile(join(agentLogDir, eventsFiles[0]!), 'utf-8');
      const parsedEvents = rawEvents
        .split('\n')
        .filter(line => line.trim().length > 0)
        .map(line => JSON.parse(line) as Record<string, unknown>);
      expect(parsedEvents.length).toBeGreaterThan(0);

      // Assert 0 Unknown tool name warnings and 0 invalid-tool rejection errors
      const unknownToolPattern = /unknown tool name/i;
      const invalidToolPattern = /unknown tool name|invalid tool|unrecognized tool|--excluded-tools/i;

      expect(rawEvents).not.toMatch(unknownToolPattern);
      expect(result.stderr).not.toMatch(invalidToolPattern);

      const invalidToolEvents = parsedEvents.filter(event => {
        const serialized = JSON.stringify(event);
        if (unknownToolPattern.test(serialized)) return true;
        const type = typeof event.type === 'string' ? event.type : '';
        return (type === 'error' || type === 'warning' || type.includes('warning') || type.includes('error')) &&
          invalidToolPattern.test(serialized);
      });
      expect(invalidToolEvents).toEqual([]);
    },
    180_000,
  );
});
