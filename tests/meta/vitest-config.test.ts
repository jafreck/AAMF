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

  it('should include src/**/*.ts in coverage collection', () => {
    expect(testConfig.coverage.include).toEqual(['src/**/*.ts']);
  });

  it('should set global coverage thresholds for lines, branches, functions, and statements', () => {
    expect(testConfig.coverage.thresholds.lines).toBe(90);
    expect(testConfig.coverage.thresholds.branches).toBe(76);
    expect(testConfig.coverage.thresholds.functions).toBe(90);
    expect(testConfig.coverage.thresholds.statements).toBe(89);
  });

  it('should enforce directory and CLI coverage floors across all AAMF v2 modules', () => {
    const thresholds = testConfig.coverage.thresholds;
    expect(thresholds['src/index.ts']).toEqual({
      lines: 95,
      branches: 80,
      functions: 85,
      statements: 94,
    });
    expect(thresholds['src/spec/**/*.ts']).toEqual({
      lines: 95,
      branches: 90,
      functions: 95,
      statements: 95,
    });
    expect(thresholds['src/workspace/**/*.ts']).toEqual({
      lines: 88,
      branches: 72,
      functions: 90,
      statements: 85,
    });
    expect(thresholds['src/analysis/**/*.ts']).toEqual({
      lines: 92,
      branches: 65,
      functions: 88,
      statements: 90,
    });
    expect(thresholds['src/verification/**/*.ts']).toEqual({
      lines: 94,
      branches: 80,
      functions: 94,
      statements: 90,
    });
    expect(thresholds['src/agents/**/*.ts']).toEqual({
      lines: 92,
      branches: 78,
      functions: 90,
      statements: 90,
    });
    expect(thresholds['src/languages/**/*.ts']).toEqual({
      lines: 85,
      branches: 70,
      functions: 90,
      statements: 83,
    });
    expect(thresholds['src/observability/**/*.ts']).toEqual({
      lines: 95,
      branches: 80,
      functions: 95,
      statements: 95,
    });
    expect(thresholds['src/pipeline/**/*.ts']).toEqual({
      lines: 88,
      branches: 68,
      functions: 82,
      statements: 86,
    });
    expect(thresholds['src/policy/**/*.ts']).toEqual({
      lines: 90,
      branches: 80,
      functions: 90,
      statements: 88,
    });
  });

  it('should have exactly two reporters', () => {
    expect(testConfig.coverage.reporter).toHaveLength(2);
  });
});
