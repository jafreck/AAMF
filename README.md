<h1 align="center">AAMF</h1>

<p align="center"><strong>Autonomous Agent Migration Framework</strong></p>

<p align="center">
  <a href="https://github.com/jafreck/AAMF/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/jafreck/AAMF/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node.js 24+" src="https://img.shields.io/badge/node-24%2B-5FA04E?logo=node.js&logoColor=white">
  <img alt="TypeScript 7" src="https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white">
  <a href="docs/configuration.md#coverage"><img alt="Coverage thresholds" src="https://img.shields.io/badge/coverage-L%2FB%2FF%2FS%2090%2F76%2F90%2F89-0A7F5A"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

AAMF is a TypeScript runtime that orchestrates AI agents to migrate large legacy codebases between languages and frameworks. It performs no LLM reasoning itself — it combines SCIP structural indexing (`@jafreck/lore`), Cadre's continuous Ready-DAG execution engine (`@cadre-dev/framework`), single-authority Git commits + a `node:sqlite` run ledger, host-owned OS confinement (`SandboxService`), and a tiered Verification Pyramid + Obligation Ledger so migrations stay buildable, auditable, and crash-resumable.

## Demo

<p align="center">
  <a href="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-migration-demo.mp4">
    <img src="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-migration-demo.webp" alt="AAMF Migration Visualizer Demo — structural decomposition, dependency DAG, isolated unit execution, iterative parallel migration, and differential oracle convergence" width="100%">
  </a>
  <br>
  <sub>
    Live walkthrough across <strong>CoreCLR (C++ → Rust, 36 units / 496 tasks)</strong> and <strong><a href="https://github.com/jafreck/sqlite-rs">SQLite</a> (C → Rust, 13 units / 114 tasks)</strong>: structural decomposition, frozen dependency DAG, isolated unit/task branches &amp; wide-unit fans, parallel Ready-DAG telemetry, and Stage 4 differential oracle convergence.
    <a href="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-migration-demo.mp4">Download full-resolution MP4 (1536×864)</a>.
  </sub>
</p>

<details>
<summary>Regenerating the demo</summary>

The demo assets are hosted on the [`demo-assets`](https://github.com/jafreck/AAMF/releases/tag/demo-assets) pre-release to keep binary media out of Git history, and can be regenerated from two live `aamf visualize` instances using [scripts/generate-demo.mjs](scripts/generate-demo.mjs) (requires `ffmpeg` and `img2webp`, e.g. `brew install ffmpeg webp`):

```bash
npm run demo:generate -- --bootstrap --upload \
  --primary-url http://127.0.0.1:4177/ \
  --secondary-url http://127.0.0.1:4176/ \
  --unit-id clr-jit-core \
  --out-dir /tmp/aamf-demo
```

Run `npm run demo:generate -- --help` for all options (`--webp-width`, `--webp-fps`, `--webp-quality`, `--skip-webp`, `--chrome-path`, etc.).

</details>

## Projects Ported Using AAMF

| Project | Source | Target | Repository |
|---------|--------|--------|------------|
| [SQLite](https://www.sqlite.org/) 3.55.0 | C | Rust | [jafreck/sqlite-rs](https://github.com/jafreck/sqlite-rs) |
| [zstd](https://github.com/facebook/zstd) 1.5.7 | C | Safe Rust | [jafreck/zstdr](https://github.com/jafreck/zstdr) |
| [lz4](https://github.com/lz4/lz4) | C | Rust | [jafreck/lz4r](https://github.com/jafreck/lz4r) |

<details>
<summary>Migration stats &amp; highlights</summary>

- **[jafreck/sqlite-rs](https://github.com/jafreck/sqlite-rs)** *(SQLite 3.55.0, C → Rust)* — 13 crates, 259 `.rs` files (~348k LOC), zero external dependencies, `#![forbid(unsafe_code)]` across all 12 core/engine/storage/compiler/VM/extension crates (`unsafe` isolated to `capi`), 343 exported `sqlite3_*` C API symbols, bidirectional on-disk binary compatibility with upstream SQLite (B-tree, WAL, `WITHOUT ROWID`, `VACUUM`), FTS3/4/5, R-tree, JSON/JSONB, session, 2,070 tests · [Architecture](https://github.com/jafreck/sqlite-rs/blob/main/docs/architecture.md)
- **[jafreck/zstdr](https://github.com/jafreck/zstdr)** *(zstd 1.5.7, C → Safe Rust)* — 114 C files → 5 crates, 91 `.rs` files (75.5k LOC), zero `unsafe` code, bit-for-bit identical compressed output (`-1`..`-19`, `-T4`, `--long`, `--train`/`-D`), 734 tests · [Benchmarks](https://github.com/jafreck/zstdr/blob/main/docs/benchmarks.md)
- **[jafreck/lz4r](https://github.com/jafreck/lz4r)** *(lz4, C → Rust)* — Bit-for-bit identical compressed output across block, HC, and frame modes.

</details>

---

## Architecture Overview

AAMF is organized around five hardened architectural pillars:

1. **Light Top-Down Charter + Bottom-Up Live Contracts (Stages 0–2)**:
   - **Stage 0 — Index & Baseline** *(deterministic)*: Lore SCIP indexing (`aamf-kb`), deterministic module documentation, initial Obligation Ledger seeding, optional oracle baseline capture, and `init` safe point.
   - **Stage 1 — Architect & Propose** (`architect`): Computes a `$0` Lore Boundary Review Report (cross-unit call/type edges, inverted edges, header-owned constants, unresolved macro/callback seams) before/during proposal validation and produces a concise Cross-Cutting Contract Charter (`charter.md`, cached in Layer 2) alongside `patterns.md` and `architecture.md`, recording the `plan` safe point.
   - **Stage 2 — Fast Deterministic Scaffold & Freeze DAG** (`$0`): Scaffolds target manifests via Language Packs, materializes only `deliverable` assets (never copying `fixture`/`schema` files), promotes CoW build-cache seeds, freezes the executable task DAG directly from the architecture proposal (tracking intra-unit cycle stubs in `ObligationLedger`), and records the `skeleton` safe point.
2. **Unit-Scoped Git Branches & Two-Tier Concurrency (Stage 3)**:
   - Tracks per-unit authoritative versioned refs (`refs/aamf/runs/<runId>/units/<unitId>`, `U@v1`, `U@v2`, ...) alongside `integration`, with explicit `dependencyVersions` vectors and `profileFingerprint` pinned on every `UnitCertificate`.
   - **Default Mode (`stateful-unit-branch`)**: Tasks execute sequentially on the unit's branch with full write ownership of `unit.targetPath/**` and local per-task checkpoint commits + rollback.
   - **Wide-Unit Mode (`wide-unit`)**: Automatically selected only for genuinely wide, large units (`maxParallelWidth >= 3` and `totalEstimatedLines >= 10_000` by default): Step A JIT unit spine -> Step B concurrent parallel leaf sub-branches merged via `UnitLocalMergeQueue` -> Step C cohesive integration pass.
3. **First-Class Versioned Cross-Unit API Evolution (`ApiChangeRequest`)**:
   - `MergeQueue.writerLock` wraps ONLY `<50ms` Git CAS + SQLite ledger projection (never LLM calls, builds, or tests).
   - Cross-unit `apiChangeRequest`s serialize per target upstream unit (`unitLock(U)`), verified via a language-generic Empirical Compatibility Gate (zero-LLM Fast Path upgrading dependent `UnitCertificate` dependency vectors, or single scoped Breaking Co-Evolution Path).
   - Zero-TOCTOU in-flight rebase: units finishing after an upstream unit evolved automatically rebase onto the fresh tip and re-verify before CAS publication.
4. **Executable-First Verification Pyramid & Sharded Bounded Causal Auditing (Stages 3–5)**:
   - Records `evidenceClass` (`differential-oracle` | `unit-oracle` | `unit-tests-only`) and three-state certification (`certified` | `provisional` | `blocked`) on every `UnitCertificate`.
   - Recalibrated task risk gate triggers task-level audits only on genuine hard-risk signals (`unsafe`/FFI, wire/binary formats, explicit external ABI boundaries, `auditMode: "every-task"`, waivers, missing test evidence, or benchmark sampling).
   - **Stage 4 — Functional & Oracle Convergence (`safe/oracle`)**: Converges build, strict lint, tests, policy, and configured oracle commands. Disjoint repairs run in isolated worktrees with serialized merge reconciliation. Manifest guards run before building; a verification command that changes deliverables (including a stale lockfile) cannot certify the original tree.
   - **Stage 5 — Parity Audit & Finalization (`safe/verified` → `safe/final`)**: Auditors review assigned files and give individual verdicts on outstanding audit debt. AAMF groups blocking findings by overlapping `repairPaths`, verifies repairs before promotion, confirms each finding against the live diff, and checks affected seams again. Cold certification uses a fresh unseeded checkout. E2E tests, docs, optional polish, and final checks follow, with rollback to `safe/verified` on failure.
5. **Priority-Inversion-Free Scheduling & Operational Hardening**:
   - Strict bottom-up critical-path-tail unit scheduler (`computeUnitPriorities`) ensures hub units are never starved.
   - Pre-build `externalDepsGuardGate` (`policy.allowExternalDependencies: false`), Rust `--offline` verification support (`verification.offlineVerify`), 3-axis monotonic timeouts (`inactivityTimeoutMs`, `progressTimeoutMs`, `totalBudgetTimeoutMs`) with process-group termination, and granular HTTP 422 classification (safety refusal neutral reframing retry vs. malformed-request fail fast).

---

## Quick Start

### Prerequisites

- **Node.js 24+** (pinned in `.nvmrc`)
- **Git** and a **SCIP indexer** for your source language (e.g., `scip-typescript`, `scip-python`, `scip-clang`, `scip-go`, `rust-analyzer`, `scip-dotnet`)
- **Copilot CLI** (`copilot`, with `--usage-output-file` support) or **Claude Code CLI** (`claude`) on `PATH` (or `agents.runtime: "replay"` for deterministic offline replay)

### Minimal 10-Line Configuration

```json
{
  "projectName": "my-migration",
  "source": {
    "path": "../legacy-app",
    "language": "python"
  },
  "target": {
    "outputPath": "./migrated",
    "language": "typescript"
  }
}
```

Target build, test, unit-build, unit-test, lint, and format commands are automatically hydrated from the target Language Pack unless overridden in `target.commands`.

### CLI Commands

```bash
npm install && npm run build

# 1. Run deterministic $0 pre-flight checks
npx aamf preflight -c migration.config.json [--json] [--skip-index]

# 2. Run a migration (optionally stopping at a clean boundary, previewing with --dry-run, or serving the live task graph with --visualize)
npx aamf run -c migration.config.json [--until plan|skeleton|unit:<id>|oracle|verified|final] [--dry-run] [--visualize] [--visualize-port 4173] [--log-level info]

# 3. Resume an interrupted run or rewind cleanly to a named safe point
npx aamf resume -c migration.config.json [--from-safe-point <name>] [--until <boundary>] [--visualize] [--visualize-port 4173]

# 4. Surgically retry a specific task or compilation unit with transitive invalidation
npx aamf retry <target-id> -c migration.config.json [--guidance "<text>"] [--model <model>]

# 5. Verify and adopt an explicit operator commit ref or unified patch into integration
npx aamf adopt <ref-or-patch> -c migration.config.json [--message "<msg>"]

# 6. Read-only inspection of the ledger and Git state
npx aamf inspect [overview|safe-points|units|tasks|obligations|cost|failures] -c migration.config.json [--json]

# 7. Live left-to-right migration task graph visualizer (including pre-start plan preview & static HTML export)
npx aamf visualize -c migration.config.json [--plan .aamf/plan/frozen-plan.json] [--port 4173] [--host 127.0.0.1] [--open] [--output dashboard.html]
```

Every progress snapshot also writes `<stateDir>/progress.html` atomically alongside `progress.json` and `progress.md` so an offline, color-coded left-to-right task graph is always in sync on disk.

`inspect cost` shows recorded input and output tokens, cache usage, metering coverage, and estimated USD at the configured model rates. Set `agents.tokenBudget` to stop admitting new attempts when the run reaches its token limit. Retries and rewound work still count; estimates are not provider invoices.

For full configuration options, policy controls, language pack overrides, and coverage thresholds, see [docs/configuration.md](docs/configuration.md).
