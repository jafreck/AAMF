import { describe, expect, it } from 'vitest';
import { ConfigurationError } from '../../../src/config.ts';
import { formatConfigErrorHuman } from '../../../src/observability/cli-format.ts';

describe('formatConfigErrorHuman', () => {
  it('formats multiple issues with nested paths and empty root paths as a readable list', () => {
    const error = new ConfigurationError([
      { path: [], message: 'Unrecognized key: "policy"' },
      { path: ['checks', 'lint'], message: 'checks.lint cannot be "hard" when target.commands.lint is false' },
      { path: ['target', 'oracle', 'services', 0, 'name'], message: 'Invalid input' },
    ]);

    expect(formatConfigErrorHuman(error)).toBe([
      '✗ Invalid configuration:',
      '  - (root): Unrecognized key: "policy"',
      '  - checks.lint: checks.lint cannot be "hard" when target.commands.lint is false',
      '  - target.oracle.services.0.name: Invalid input',
    ].join('\n'));
  });
});
