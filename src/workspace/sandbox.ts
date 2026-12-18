/**
 * AAMF policy adapter over `@cadre-dev/framework/runtime`'s host-owned
 * `SandboxService`.
 *
 * Translates AAMF's migration-specific `ProtectedRoots` (`operatorRoot`,
 * `gitDir`, `stateDir`, `sourceRoot`, `oracleBaselineDir`) into Cadre's generic
 * `SandboxProtectedRoots` and preserves AAMF's `SandboxService` public API.
 *
 * @module workspace/sandbox
 */

import {
  SandboxPolicyError,
  SandboxService as CadreSandboxService,
  SandboxUnavailableError,
  buildLinuxBwrapArgs,
  buildMacSeatbeltProfile as cadreBuildMacSeatbeltProfile,
  type ConfinementCheckResult,
  type ConfinementMechanism,
  type LinuxBwrapArgsInput,
  type SandboxProtectedRoots,
} from '@cadre-dev/framework/runtime';
import type {
  SandboxExecRequest,
  SandboxExecResult,
  SandboxExecutor,
  SandboxProfile,
} from '../spec/contracts.js';

export {
  SandboxPolicyError,
  SandboxUnavailableError,
  buildLinuxBwrapArgs,
  type ConfinementCheckResult,
  type ConfinementMechanism,
  type LinuxBwrapArgsInput,
};

export interface ProtectedRoots {
  readonly operatorRoot: string;
  readonly gitDir: string;
  readonly stateDir: string;
  readonly sourceRoot: string;
  readonly oracleBaselineDir?: string;
}

export interface SandboxServiceOptions {
  /** Whether OS-level confinement is enabled (default: `true`). */
  readonly confinementEnabled?: boolean;
  /** Host roots protected from subprocess writes. */
  readonly protectedRoots: ProtectedRoots;
  /** Base directory for private per-invocation scratch dirs (`HOME`, `TMPDIR`). */
  readonly scratchBaseDir: string;
  /** Loopback TCP ports permitted under `online-agent` (e.g. Lore HTTP MCP servers). */
  readonly allowedLoopbackPorts?: readonly number[];
  /** Additional read-only directories granted to confined processes. */
  readonly extraReadRoots?: readonly string[];
  /** Additional PATH entries prepended for confined processes. */
  readonly extraPath?: readonly string[];
}

export type SandboxPreflightResult = ConfinementCheckResult;

export interface MacSeatbeltProfileInput {
  readonly profile: SandboxProfile;
  readonly readRoots: readonly string[];
  readonly writableDirs: readonly string[];
  readonly strictDenyWriteRoots: readonly string[];
  readonly defaultDenyParentRoots?: readonly string[];
  readonly stateDirVariants?: readonly string[];
  readonly readOnlyPaths: readonly string[];
  readonly allowedLoopbackPorts: readonly number[];
}

/**
 * Build a macOS Seatbelt (SBPL) profile enforcing strict filesystem write
 * boundaries and profile-scoped networking (`online-agent` vs `offline-verify`).
 */
export function buildMacSeatbeltProfile(input: MacSeatbeltProfileInput): string {
  return cadreBuildMacSeatbeltProfile({
    profile: input.profile,
    readRoots: input.readRoots,
    writableDirs: input.writableDirs,
    strictDenyWriteRoots: input.strictDenyWriteRoots,
    defaultDenyParentRoots: input.defaultDenyParentRoots ?? input.stateDirVariants ?? [],
    readOnlyPaths: input.readOnlyPaths,
    allowedLoopbackPorts: input.allowedLoopbackPorts,
  });
}

function toCadreProtectedRoots(roots: ProtectedRoots): SandboxProtectedRoots {
  return {
    // The oracle requests the checkout explicitly; agents only get the indexed view.
    deniedWriteRoots: [roots.operatorRoot, roots.gitDir, roots.sourceRoot],
    readOnlyRoots: [
      ...(roots.oracleBaselineDir ? [roots.oracleBaselineDir] : []),
    ],
    defaultDenyParentRoots: [roots.stateDir],
    namedRoots: {
      operatorRoot: roots.operatorRoot,
      gitDir: roots.gitDir,
      sourceRoot: roots.sourceRoot,
      ...(roots.oracleBaselineDir ? { oracleBaselineDir: roots.oracleBaselineDir } : {}),
    },
  };
}

export class SandboxService implements SandboxExecutor {
  readonly confined: boolean;
  private readonly inner: CadreSandboxService;

  constructor(options: SandboxServiceOptions) {
    this.inner = new CadreSandboxService({
      confinementEnabled: options.confinementEnabled,
      protectedRoots: toCadreProtectedRoots(options.protectedRoots),
      scratchBaseDir: options.scratchBaseDir,
      allowedLoopbackPorts: options.allowedLoopbackPorts,
      extraReadRoots: options.extraReadRoots,
      extraPath: options.extraPath,
    });
    this.confined = this.inner.confined;
  }

  /** Dynamically register a loopback TCP port (e.g. Lore HTTP MCP server) for `online-agent`. */
  addAllowedLoopbackPort(port: number): void {
    this.inner.addAllowedLoopbackPort(port);
  }

  /** Mark the frozen golden oracle baseline directory as strictly non-writable. */
  freezeOracleBaseline(dir: string): void {
    this.inner.addReadOnlyRoot(dir);
  }

  /**
   * Verify the host OS confinement mechanism actually enforces filesystem and
   * network isolation. Throws `SandboxUnavailableError` if confinement is
   * enabled but broken or missing on this host.
   */
  preflightCheck(): Promise<SandboxPreflightResult> {
    return this.inner.verifyConfinement();
  }

  exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    return this.inner.exec(request);
  }
}
