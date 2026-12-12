<h1 align="center">AAMF</h1>

<p align="center"><strong>Autonomous Agent Migration Framework (v2)</strong></p>

<p align="center">
  <a href="https://github.com/jafreck/AAMF/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/jafreck/AAMF/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node.js 24+" src="https://img.shields.io/badge/node-24%2B-5FA04E?logo=node.js&logoColor=white">
  <img alt="TypeScript 7" src="https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white">
  <a href="docs/configuration.md#coverage"><img alt="Coverage thresholds" src="https://img.shields.io/badge/coverage-L%2FB%2FF%2FS%2087%2F70%2F88%2F85-0A7F5A"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

AAMF is a TypeScript runtime that orchestrates AI agents to migrate large legacy codebases between languages and frameworks. It performs no LLM reasoning itself — it combines SCIP structural indexing (`@jafreck/lore`), Cadre's continuous Ready-DAG execution engine (`@cadre-dev/framework`), single-authority Git commits + a `node:sqlite` run ledger, host-owned OS confinement (`SandboxService`), and a tiered Verification Pyramid + Obligation Ledger so migrations stay buildable, auditable, and crash-resumable.

## Projects Ported Using AAMF

| Project | Source | Target | Highlights | Repository |
|---------|--------|--------|------------|------------|
| [zstd](https://github.com/facebook/zstd) 1.5.7 compression library & CLI | C (114 files) | Pure safe Rust (5 crates, 91 `.rs` files, 75.5k LOC) | Zero `unsafe` code, bit-for-bit identical compressed output (`-1`..`-19`, `-T4`, `--long`, `--train`/`-D`), 734 tests · [Benchmarks](https://github.com/jafreck/zstdr/blob/main/docs/benchmarks.md) | [jafreck/zstdr](https://github.com/jafreck/zstdr) |
| lz4 compression library | C | Rust | Bit-for-bit identical compressed output across block, HC, and frame modes | [jafreck/lz4r](https://github.com/jafreck/lz4r) |

---

## Architecture Overview

AAMF v2 is organized around five core invariants:

1. **5-Stage Pipeline (Stages 0–4)** executed via Cadre `FlowRunner`:
   - **Stage 0 — Index & Baseline** *(deterministic)*: Lore SCIP indexing (`aamf-kb`), deterministic module documentation, initial Obligation Ledger seeding, optional oracle baseline capture, and `init` safe point.
   - **Stage 1 — Architect & Propose** (`architect`): Proposes compilation units, boundary contracts, and `patterns.md`, validated deterministically with bounded repair rounds, recording the `plan` safe point.
   - **Stage 2 — Scaffold, Boundaries & Freeze DAG** (`contract-designer`): Scaffolds target manifests via Language Packs, computes deterministic provisional unit tasks (folding same-unit declaration-only headers into their canonical definition tasks), passes provisional tasks + `sameLevelPeers` to `contract-designer` to compile public/SCC boundary skeletons with explicit `taskTargetMappings` and read-only `facadeFiles`, deterministically validates complete task/skeleton/placeholder ownership with bounded retry, promotes CoW build-cache seeds, freezes the executable task DAG once against verified ownership (retiring stale `skeleton-placeholder` obligations), and records the `skeleton` safe point.
     Architect-defined submodule splits retain inclusive source ranges in frozen tasks and agent prompts. Splits within one giant function receive disjoint source snippets and range-specific outgoing dependencies, rather than duplicating the full function into every task.
     Task context also identifies declarations whose SCIP-authoritative definitions belong to another source file, preventing duplicate implementations in declaration-only tasks. Retry diagnostics retain bounded compiler/test output, including its tail, separately from compact finding summaries.
   - **Stage 3 — Continuous Ready-DAG Build & Certification** (`implementer`, `auditor`, `resolver`): Runs Cadre's `concurrentNodes: true` Ready-DAG across isolated Git worktrees, promotes changes through a single-writer optimistic `MergeQueue`, supports host-controlled serialized `contractAmendment` updates (verified by full workspace build + affected unit tests with Layer 2 prefix refresh) when Stage 3 discovers an internal Stage 2 seam omission, certifies each unit via Tier 0–2 gates + risk-gated semantic audit, and records `cut-N` safe points.
   - **Stage 4 — Final Verification, Polish & Reporting** (`auditor`, `resolver`, `e2e-tester`, `doc-writer`, optional `refactorer`): Runs full-workspace verification, Obligation Ledger closure, oracle verification, E2E tests, documentation, optional polish, and writes JSON + Markdown observability reports with an explicit assurance level (`differentially-verified`, `synthesized-oracle-verified`, `built-and-audited`, or `unverified`).
2. **7 Core Agent Roles (+1 Optional)**: `architect`, `contract-designer`, `implementer`, `auditor`, `resolver`, `e2e-tester`, `doc-writer`, plus optional `refactorer` (`pipeline.polish.enabled`). Templates live in `agents/templates/*.md` and use a 3-layer prefix-cache-first prompt layout.
3. **Single-Authority Git + `node:sqlite` Run Ledger**: All durable target state lives under `refs/aamf/runs/<id>/integration` with structured promotion receipts and generation-fenced safe points (`refs/aamf/runs/<id>/safe/<name>`). The operator's working tree and `HEAD` are never mutated automatically. `run.db` (`node:sqlite`) indexes receipts, unit certificates, obligations, invocations, and spend history.
4. **Host-Owned `SandboxService`**: Every subprocess — agent CLI invocations (`online-agent`) and build/test/lint/oracle verification commands (`offline-verify`) — runs under OS confinement (`sandbox-exec` on macOS, `bwrap` / unshare on Linux). Confinement fails closed when enabled.
5. **Verification Pyramid & Obligation Ledger**: Tier 0 deterministic static/policy gates (owned paths, prohibited deps, stubs/FFI, symbol coverage, contract witnesses), Tier 1 unit build/tests, Tier 2 workspace/oracle verification, and Tier 3 risk-gated read-only semantic audit.

---

## Quick Start

### Prerequisites

- **Node.js 24+** (pinned in `.nvmrc`)
- **Git** and a **SCIP indexer** for your source language (e.g., `scip-typescript`, `scip-python`, `scip-clang`, `scip-go`, `rust-analyzer`, `scip-dotnet`)
- **Copilot CLI** (`copilot`) or **Claude Code CLI** (`claude`) on `PATH` (or `agents.runtime: "replay"` for deterministic offline replay)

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

# 2. Run a migration (optionally stopping at a clean boundary or previewing with --dry-run)
npx aamf run -c migration.config.json [--until plan|skeleton|unit:<id>|verified|final] [--dry-run] [--log-level info]

# 3. Resume an interrupted run or rewind cleanly to a named safe point
npx aamf resume -c migration.config.json [--from-safe-point <name>] [--until <boundary>]

# 4. Surgically retry a specific task or compilation unit with transitive invalidation
npx aamf retry <target-id> -c migration.config.json [--guidance "<text>"] [--model <model>]

# 5. Verify and adopt an explicit operator commit ref or unified patch into integration
npx aamf adopt <ref-or-patch> -c migration.config.json [--message "<msg>"]

# 6. Read-only inspection of the ledger and Git state
npx aamf inspect [overview|safe-points|units|tasks|obligations|cost|failures] -c migration.config.json [--json]
```

For full configuration options, policy controls, language pack overrides, and coverage thresholds, see [docs/configuration.md](docs/configuration.md).
