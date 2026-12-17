import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const repoRoot = join(import.meta.dirname, '..', '..');

describe('CI workflow (.github/workflows/ci.yml)', () => {
  let content: string;

  const loadContent = async () => {
    if (!content) {
      content = await readFile(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf-8');
    }
    return content;
  };

  it('should exist and be readable', async () => {
    const text = await loadContent();
    expect(text.length).toBeGreaterThan(0);
  });

  it('should be valid YAML (no tabs, proper structure)', async () => {
    const text = await loadContent();
    expect(text).not.toMatch(/\t/);
    expect(text).toContain('name:');
    expect(text).toContain('on:');
    expect(text).toContain('jobs:');
  });

  it('should trigger on push to main only', async () => {
    const text = await loadContent();
    expect(text).toContain("push:");
    // push should only target main, not all branches
    expect(text).not.toMatch(/branches:\s*\[['"]?\*\*['"]?\]/);
    expect(text).toMatch(/push:\s*\n\s*branches:\s*\[main\]/);
  });

  it('should trigger on pull_request targeting main', async () => {
    const text = await loadContent();
    expect(text).toContain('pull_request:');
    expect(text).toMatch(/branches:\s*\[main\]/);
  });

  it('should target Node.js 24.x in the build matrix', async () => {
    const text = await loadContent();
    expect(text).toMatch(/node-version:\s*\[24\.x\]/);
    expect(text).not.toMatch(/node-version:\s*\[.*(20|22)\.x/);
  });

  it('should include Node.js 24.x in matrix', async () => {
    const text = await loadContent();
    expect(text).toContain('24.x');
  });

  it('should cache node_modules', async () => {
    const text = await loadContent();
    expect(text).toContain('actions/cache');
    expect(text).toContain('node_modules');
  });

  it('should cache key based on package-lock.json hash', async () => {
    const text = await loadContent();
    expect(text).toContain('package-lock.json');
    expect(text).toContain('hashFiles');
  });

  it('should install dependencies with npm ci', async () => {
    const text = await loadContent();
    expect(text).toContain('npm ci');
  });

  it('should run production, visualizer, and test type-checks before Vitest', async () => {
    const text = await loadContent();
    expect(text).toContain('npm run typecheck:prod');
    expect(text).toContain('npm run typecheck:visualizer');
    expect(text).toContain('npm run typecheck:test');
    expect(text.indexOf('npm run typecheck:prod')).toBeLessThan(text.indexOf('npx vitest run --coverage'));
    expect(text.indexOf('npm run typecheck:visualizer')).toBeLessThan(text.indexOf('npx vitest run --coverage'));
    expect(text.indexOf('npm run typecheck:test')).toBeLessThan(text.indexOf('npx vitest run --coverage'));
  });

  it('should run unit tests with npx vitest run', async () => {
    const text = await loadContent();
    expect(text).toContain('npx vitest run');
  });

  it('should run unit tests with coverage enabled', async () => {
    const text = await loadContent();
    expect(text).toContain('npx vitest run --coverage');
  });

  it('should not set AAMF_E2E environment variable in unit test step', async () => {
    const text = await loadContent();
    expect(text).not.toContain('AAMF_E2E');
  });
});



describe('Root package.json build script', () => {
  let pkg: Record<string, any>;

  const loadPkg = async () => {
    if (!pkg) {
      const text = await readFile(join(repoRoot, 'package.json'), 'utf-8');
      pkg = JSON.parse(text);
    }
    return pkg;
  };

  it('should have a build script that runs tsc and bundles the visualizer client', async () => {
    const p = await loadPkg();
    expect(p.scripts.build).toContain('tsc');
    expect(p.scripts.build).toContain('scripts/build-visualizer.mjs');
    expect(p.scripts.build).not.toContain('packages/');
  });
});

describe('package.json devDependencies', () => {
  let pkg: Record<string, any>;

  const loadPkg = async () => {
    if (!pkg) {
      const text = await readFile(join(repoRoot, 'package.json'), 'utf-8');
      pkg = JSON.parse(text);
    }
    return pkg;
  };

  it('should include @vitest/coverage-v8 in devDependencies', async () => {
    const p = await loadPkg();
    expect(p.devDependencies).toHaveProperty('@vitest/coverage-v8');
  });

  it('should include vitest in devDependencies', async () => {
    const p = await loadPkg();
    expect(p.devDependencies).toHaveProperty('vitest');
  });

  it('should align @types/node major version with engines.node and .nvmrc', async () => {
    const p = await loadPkg();
    const nvmrcMajor = (await readFile(join(repoRoot, '.nvmrc'), 'utf-8')).trim();
    const enginesMatch = /^>=(\d+)\./.exec(p.engines?.node ?? '');
    const typesMatch = /^\^?(\d+)\./.exec(p.devDependencies?.['@types/node'] ?? '');
    expect(enginesMatch?.[1]).toBe(nvmrcMajor);
    expect(typesMatch?.[1]).toBe(nvmrcMajor);
  });
});
