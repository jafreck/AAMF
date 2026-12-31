export interface ScopedCommand {
  readonly workspace: string;
  readonly unit?: string;
}

export interface FormatCapability {
  readonly fix?: string;
  readonly check?: string;
}

export interface CommandOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

export type SandboxCommandRunner = (
  command: string,
  vars?: Record<string, string>,
  options?: { readonly readOnly?: boolean },
) => Promise<CommandOutput>;

export interface DependencyEntry {
  readonly name: string;
  readonly alias?: string;
  readonly local?: string;
  readonly workspace?: boolean;
}

export interface ParsedPackageManifest {
  readonly name?: string;
  readonly dependencies: readonly DependencyEntry[];
  readonly workspaceDependencies?: readonly DependencyEntry[];
  readonly workspaceMembers?: readonly string[];
}

export interface DependencyCapability {
  readonly matches: (file: string) => boolean;
  readonly normalizeName?: (name: string) => string;
  readonly parse: (text: string, file: string) => ParsedPackageManifest;
}

export interface LockfileCapability {
  readonly files: readonly string[];
  readonly reconcile?: (
    cwd: string,
    files: readonly string[],
    run: SandboxCommandRunner,
  ) => Promise<readonly string[]>;
}

export interface ScipCapability {
  readonly command: string;
  readonly metadataFiles?: readonly string[];
  readonly matchesMetadata?: (fileName: string) => boolean;
  readonly requiresCompilationDb?: (args: readonly string[]) => boolean;
  readonly compilationDbFile?: string;
  readonly conflictExclusions?: (root: string) => Promise<readonly string[]>;
  readonly prepareMirror?: (
    root: string,
    mirrorRoot: string,
    files: readonly string[],
    signal: AbortSignal,
  ) => Promise<void>;
}

export interface LanguageEnv {
  readonly cache: Readonly<Record<string, string>>;
  readonly sharedCache: Readonly<Record<string, string>>;
  readonly offline: Readonly<Record<string, string>>;
  readonly localBinDirs: readonly string[];
  readonly resolveHostPaths?: (
    env: NodeJS.ProcessEnv,
  ) => Promise<Readonly<Record<string, string>>> | Readonly<Record<string, string>>;
}

export interface LanguageAdapter {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly extensions: readonly string[];
  readonly ignorePatterns: readonly string[];
  readonly build?: ScopedCommand;
  readonly test?: ScopedCommand;
  readonly lint?: ScopedCommand;
  readonly format?: FormatCapability;
  readonly scip?: ScipCapability;
  readonly lockfile?: LockfileCapability;
  readonly dependencies?: DependencyCapability;
  readonly env: LanguageEnv;
}

export interface ResolvedCommands {
  readonly build?: ScopedCommand;
  readonly test?: ScopedCommand;
  readonly lint?: ScopedCommand;
  readonly format?: FormatCapability;
}
