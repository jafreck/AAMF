import { describe, it, expect } from 'vitest';
import config from '../../vitest.config.js';

describe('vitest.config.ts', () => {
  const testConfig = (config as any).test;

  it('should export a config with a test.coverage section', () => {
    expect(testConfig).toBeDefined();
    expect(testConfig.coverage).toBeDefined();
  });

  it('should use v8 as the coverage provider', () => {
    expect(testConfig.coverage.provider).toBe('v8');
  });

  it('should include text and lcov reporters', () => {
    expect(testConfig.coverage.reporter).toContain('text');
    expect(testConfig.coverage.reporter).toContain('lcov');
  });

  it('should set raised global thresholds for lines, branches, functions, and statements', () => {
    expect(testConfig.coverage.thresholds.lines).toBe(90);
    expect(testConfig.coverage.thresholds.branches).toBe(76);
    expect(testConfig.coverage.thresholds.functions).toBe(90);
    expect(testConfig.coverage.thresholds.statements).toBe(89);
  });

  it('should enforce directory and critical-file coverage floors on src/core and src/flow', () => {
    const thresholds = testConfig.coverage.thresholds;
    expect(thresholds['src/core/**/*.ts']).toEqual({
      lines: 90,
      branches: 76,
      functions: 88,
      statements: 89,
    });
    expect(thresholds['src/flow/**/*.ts']).toEqual({
      lines: 88,
      branches: 72,
      functions: 90,
      statements: 86,
    });
    expect(thresholds['src/core/agent-launcher.ts'].branches).toBeGreaterThanOrEqual(78);
    expect(thresholds['src/core/checkpoint.ts'].branches).toBeGreaterThanOrEqual(78);
    expect(thresholds['src/flow/steps/kb-{indexing,fingerprint}.ts'].branches).toBeGreaterThanOrEqual(71);
    expect(thresholds['src/flow/steps/migration.ts'].branches).toBeGreaterThanOrEqual(65);
    expect(thresholds['src/flow/steps/phase4-sync-epoch.ts']).toEqual({
      lines: 92,
      branches: 78,
      functions: 92,
      statements: 90,
    });
    expect(thresholds['src/core/oracle.ts']).toEqual({
      lines: 95,
      branches: 77,
      functions: 96,
      statements: 95,
    });
    expect(thresholds['src/core/output-artifact-tracker.ts']).toEqual({
      lines: 94,
      branches: 80,
      functions: 93,
      statements: 92,
    });
    expect(thresholds['src/core/task-projector.ts']).toEqual({
      lines: 95,
      branches: 77,
      functions: 94,
      statements: 92,
    });
  });

  it('should have exactly two reporters', () => {
    expect(testConfig.coverage.reporter).toHaveLength(2);
  });
});
