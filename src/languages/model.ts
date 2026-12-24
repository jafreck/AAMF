import type { Spec } from '../configuration.ts';
import type { Attribution, TestIdentity } from '../contracts.ts';

export const reporters = ['node', 'cargo', 'go', 'vitest', 'jest', 'pytest', 'dotnet', 'json', 'junit'];

export interface Pack {
  id: string;
  aliases: readonly string[];
  extensions: readonly string[];
  commands: Spec['target']['commands'];
  scip?: string;
  unitEnv?: (spec: Spec) => Record<string, string>;
  lockedCommand?: (command: string, paths: readonly string[]) => string;
  manifest?: 'npm' | 'cargo' | 'go' | 'python' | 'dotnet' | 'maven' | 'composer';
  scaffoldFiles: Readonly<Record<string, string>>;
  lockfiles: readonly string[];
  cacheEnv: Readonly<Record<string, string>>;
  cacheSeed: readonly string[];
  gitignore: readonly string[];
  testPatterns: readonly string[];
  testFilename?: RegExp;
  unitRootBarrels: readonly string[];
  moduleEntryNames: readonly string[];
}

// Tool adapters receive only the verifier's confined execution capability.
export interface ToolJob {
  requiredTests?: readonly TestIdentity[];
  cwd: string;
  root: string;
  paths: readonly string[];
  run(command: string, vars?: Record<string, string>, options?: {
    reports?: string; alternateExit?: number; failedTests?: (stdout: string, stderr?: string) => Attribution;
  }):
    Promise<{ stdout: string; stderr?: string; exitCode: number | null }>;
}
