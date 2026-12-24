import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { SourceCheckFinding, SourceCheckRequest, SourceChecks, SourceRule } from '../../contract.ts';
import { locatePath, quoteShellArg } from '../shared.ts';

const forbiddenModules = [
  'child_process',
  'node:child_process',
  'ffi',
  'node:ffi',
  'ffi-napi',
  'node:ffi-napi',
  'koffi',
  'ref-napi',
  'bun:ffi',
];

const forbiddenProperties = [
  { object: 'process', property: 'dlopen', message: 'Native delegation via process.dlopen' },
  { object: 'process', property: 'binding', message: 'Native delegation via process.binding' },
  { object: 'Deno', property: 'dlopen', message: 'Native delegation via Deno.dlopen' },
  { object: 'Deno', property: 'spawn', message: 'Native delegation via Deno.spawn' },
  { object: 'Deno', property: 'spawnSync', message: 'Native delegation via Deno.spawnSync' },
  { object: 'Bun', property: 'dlopen', message: 'Native delegation via Bun.dlopen' },
  { object: 'Bun', property: 'spawn', message: 'Native delegation via Bun.spawn' },
  { object: 'Bun', property: 'spawnSync', message: 'Native delegation via Bun.spawnSync' },
];

const oxlintReport = z.object({
  diagnostics: z.array(z.object({
    code: z.string().optional(),
    message: z.string(),
    filename: z.string(),
    labels: z.array(z.object({ span: z.object({ line: z.number().int().positive().optional() }) })).default([]),
  })),
});

export function oxlintReadableRoots(): string[] {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve('oxlint/package.json');
  const oxlintDir = dirname(pkgPath);
  const scopeDir = join(dirname(oxlintDir), '@oxlint');
  return [oxlintDir, ...(existsSync(scopeDir) ? [scopeDir] : [])];
}

const oxlintPackage = z.object({
  bin: z.object({ oxlint: z.string().min(1) }),
});

export function oxlintBinPath(): string {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve('oxlint/package.json');
  const pkg = oxlintPackage.parse(require('oxlint/package.json'));
  return join(dirname(pkgPath), pkg.bin.oxlint);
}

function buildConfig(request: SourceCheckRequest) {
  const rules: Record<string, unknown> = {};
  if (request.rules.includes('lint-suppression')) {
    rules['typescript/ban-ts-comment'] = ['error', {
      'ts-expect-error': true,
      'ts-ignore': true,
      'ts-nocheck': true,
      'ts-check': false,
    }];
    rules['unicorn/no-abusive-eslint-disable'] = 'error';
  }
  if (request.rules.includes('ffi') && request.ffi !== 'allow') {
    const patterns = request.ffi === 'forbid' ? ['*.node', '**/*.node'] : [];
    rules['eslint/no-restricted-imports'] = ['error', {
      paths: forbiddenModules.map(name => ({ name, message: `Native delegation via ${name}` })),
      ...(patterns.length ? { patterns } : {}),
    }];
    rules['eslint/no-restricted-properties'] = ['error', ...forbiddenProperties];
  }
  return {
    categories: {
      correctness: 'off',
      suspicious: 'off',
      pedantic: 'off',
      perf: 'off',
      style: 'off',
      restriction: 'off',
      nursery: 'off',
    },
    rules,
  };
}

function ruleForCode(code: string | undefined): SourceRule | undefined {
  if (!code) return undefined;
  if (code.includes('ban-ts-comment') || code.includes('no-abusive-eslint-disable')) return 'lint-suppression';
  if (code.includes('no-restricted-imports') || code.includes('no-restricted-properties')) return 'ffi';
  return undefined;
}

export const javascriptSourceChecks: SourceChecks = {
  rules: ['ffi', 'lint-suppression'],
  async analyze(job, request) {
    const findings: Record<SourceRule, SourceCheckFinding[]> = { stub: [], ffi: [], 'lint-suppression': [] };
    if (!request.paths.length) {
      return {
        analyzer: 'oxlint/1',
        results: request.rules.map(rule => ({ rule, findings: findings[rule] })),
      };
    }
    const configDir = await mkdtemp(join(job.root, 'oxlint-'));
    try {
      const configPath = join(configDir, 'config.json');
      await writeFile(configPath, JSON.stringify(buildConfig(request)));
      const quoted = request.paths.map(quoteShellArg).join(' ');
      const command = `node ${quoteShellArg(oxlintBinPath())} --no-ignore=vcs -c ${quoteShellArg(configPath)} --format json ${quoted}`;
      const { stdout, stderr, exitCode } = await job.run(command, undefined, {
        alternateExit: 1,
        readOnly: true,
        readableRoots: oxlintReadableRoots(),
      });
      if (!stdout.trim()) {
        throw new Error(stderr?.trim() || `oxlint exited with code ${exitCode} without JSON output`);
      }
      const report = oxlintReport.parse(JSON.parse(stdout));
      const allowedPaths = new Set(request.paths);
      for (const diagnostic of report.diagnostics) {
        const rule = ruleForCode(diagnostic.code);
        if (!rule || !request.rules.includes(rule)) continue;
        const file = locatePath(job, diagnostic.filename);
        if (!file || !allowedPaths.has(file)) continue;
        const line = diagnostic.labels[0]?.span.line;
        findings[rule].push({ path: file, ...(line ? { line } : {}), message: diagnostic.message });
      }
      return {
        analyzer: 'oxlint/1',
        results: request.rules.map(rule => ({ rule, findings: findings[rule] })),
      };
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  },
};
