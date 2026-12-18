# AAMF Configuration & Operations Reference

This document is the authoritative reference for AAMF `migration.config.json`, CLI commands, policy controls, and local verification/coverage gates. For the architecture and pipeline internals, see [architecture.md](architecture.md).

## Configuration (`MigrationSpecSchema`)

Relative paths in `source.path`, `target.outputPath`, `pipeline.stateDir`, and `agents.replayDir` are resolved relative to the directory containing `migration.config.json`. Configuration is validated with Zod (`.strict()`) and deeply frozen at load time.

### Minimal Configuration

Only `projectName`, `source.{path,language}`, and `target.{outputPath,language}` are required:

```json
{
  "projectName": "codec-port",
  "source": {
    "path": "../legacy-codec",
    "language": "c"
  },
  "target": {
    "outputPath": "./codec-rs",
    "language": "rust"
  }
}
```

### Expressive Configuration Example

```json
{
  "projectName": "codec-port",
  "guidance": [
    "Prefer zero-copy slices and idiomatic Result error handling."
  ],
  "source": {
    "path": "../legacy-codec",
    "language": "c",
    "languages": ["c"],
    "branch": "main",
    "include": ["lib/**/*.c", "lib/**/*.h"],
    "exclude": ["build", "tests"],
    "entryPoints": ["lib/codec.c"],
    "buildProfiles": [
      { "name": "posix", "defines": ["HAVE_MMAP=1"], "platform": "linux" }
    ],
    "assets": [
      { "path": "testdata/golden.bin", "kind": "corpus", "targetPath": "tests/fixtures/golden.bin" }
    ]
  },
  "target": {
    "outputPath": "./codec-rs",
    "language": "rust",
    "framework": "std",
    "commands": {
      "build": "cargo build --workspace",
      "test": "cargo test --workspace",
      "unitBuild": "cargo build -p {unit}",
      "unitTest": "cargo test -p {unit}",
      "lint": "cargo clippy --workspace --all-targets -- -D warnings",
      "format": "cargo fmt --all"
    },
    "git": {
      "authorName": "AAMF Migration Bot",
      "authorEmail": "aamf@local.invalid"
    }
  },
  "policy": {
    "style": "native-rewrite",
    "apiCompatibility": "idiomatic",
    "prohibitedDependencies": ["libc"],
    "nonFunctionalRequirements": ["No panics on untrusted input"],
    "strictDeadCodeLint": true,
    "waivers": [
      { "id": "W-001", "scope": "simd", "reason": "Scalar fallback approved", "approvedBy": "lead" }
    ]
  },
  "verification": {
    "sampleRate": 0.15,
    "maxTaskRetries": 3,
    "maxUnitRetries": 2,
    "maxFinalRetries": 3,
    "commandTimeoutMs": 300000
  },
  "oracle": {
    "captureCommand": "python3 scripts/capture.py",
    "verifyCommand": "python3 scripts/verify.py",
    "differentialCommand": "python3 scripts/diff.py"
  },
  "agents": {
    "runtime": "copilot",
    "concurrency": 4,
    "timeoutMs": 600000,
    "tiers": {
      "fast": { "model": "claude-haiku-4.5", "effort": "low" },
      "balanced": { "model": "claude-sonnet-4.5", "effort": "medium" },
      "frontier": { "model": "claude-opus-4.5", "effort": "high" }
    },
    "byRole": {
      "resolver": { "tier": "frontier", "effort": "xhigh" }
    },
    "retryEscalation": {
      "tier": "frontier",
      "onAttempt": 2
    },
    "tokenBudget": 2000000
  },
  "pipeline": {
    "stateDir": ".aamf"
  }
}
```

### Section Summary

| Section | Key Fields & Defaults |
|---------|-----------------------|
| `source` | `path`, `language` (string or ordered nonempty array, primary first), `branch` (`"main"`), `include` (`["**/*"]`), `exclude`, `entryPoints`, `buildProfiles`, `assets` (with explicit `role`: `deliverable` \| `fixture` \| `schema` \| `reference`) |
| `target` | `outputPath`, `language`, optional `framework`, `commands.{build,test,unitBuild,unitTest,unitBoundaryCheck,lint,format}` (hydrated from Language Pack unless configured), `git.{authorName,authorEmail}` |
| `policy` | `style` (`native-rewrite` \| `idiomatic-redesign` \| `safe-bindings` \| `incremental-strangler` \| `framework-upgrade`), `apiCompatibility` (`idiomatic` \| `strict` \| `contract-defined`), `prohibitedDependencies`, `allowedDependencies`, `allowExternalDependencies` (`true`), `nonFunctionalRequirements`, `waivers`, `strictDeadCodeLint` (`true`) |
| `verification` | `sampleRate` (`0.15` of otherwise deferred tasks; `1` audits all tasks), `maxTaskRetries` (`3`), `maxUnitRetries` (`2`), `maxAuditRounds` (`2`), `maxFinalRetries` (`3` retries per Stage 5 finalization role and its post-edit checks), `maxConvergenceRounds` (`15` rounds per oracle or parity loop, including the first round; independent of finalization retries), `stage4ParallelWidth` (`3`), optional `maxApiEvolutionsPerUnit`, `offlineVerify` (`false`), `commandTimeoutMs` (`300000`) |
| `oracle` | Optional `captureCommand`, `verifyCommand`, `differentialCommand`, `unitCommand`, `sliceCommands` (per-unit progressive slices), `policyCommand`, `mutationCommand`, `timeoutMs` |
| `agents` | `runtime` (`copilot` \| `claude-code` \| `replay`), `cliCommand`, `concurrency` (`4`), `timeoutMs` (`600000` hard wall-clock limit), optional `inactivityTimeoutMs` / `progressTimeoutMs`, `tiers.{fast,balanced,frontier}`, `byRole`, `retryEscalation`, `costOverrides`, `tokenBudget`, `replayDir` |
| `pipeline` | `stateDir` (`".aamf"`), `maxLinesPerTask` (`1500`), `coalesceSmallTasks` (`true`), `assignedSourceInlineBytes` (`12288`), `assignedSourceChunkLines` (`300`), `wideUnit.{minParallelWidth: 3, minEstimatedLines: 10000}` |
| `languages` | Optional custom or overridden declarative Language Pack entries keyed by language ID (`aliases`, `sourceExtension`, `defaultCommands`, `cacheSeed`, `promptHints`, `scaffoldCommand`, `gitignore`, etc.) |

Use `sourceExtension` for generated target paths and `sourceExtensions` for additional recognized suffixes. Use `unitRootBarrels` for protected paths relative to a unit, and `moduleEntryNames` for entry basenames that can occur in nested modules. `promptHints.spineVisibility` and `promptHints.testRaceRepair` supply wide-unit guidance when the toolchain needs it. Tool report and manifest parsers are implemented in a code-backed [Language Pack](architecture.md#shared-services).

Git and OS-level subprocess confinement are mandatory. The runtime can initialize target Git without modifying operator files; preflight does not initialize it. The migration style determines native delegation: `safe-bindings` allows internal FFI only, `incremental-strangler` allows it, and other styles forbid it.

### Agent runtime and routing

- The Copilot adapter requires non-interactive piped input, verified with Copilot CLI `1.0.128`. A custom `agents.cliCommand` must preserve stdin and support the adapter's CLI flags. AAMF does not retry by placing the prompt in argv.
- Resolver jobs have matched prompts and output schemas. Local repairs and wave workers default to the balanced tier; architectural, API and broader workspace jobs start at frontier. `agents.byRole` can override the default tier, and `agents.retryEscalation` applies to repeat attempts of the job, not to unrelated work that happens in a later stage round.
- Agent trailers are validated before use. `status: "failed"` can carry validated partial evidence, but an invalid trailer or a transport failure cannot supply evidence of a pass. Output fields that a job cannot consume are rejected.

### Structured verification evidence

- Test commands use the Language Pack's selected reporter unless `target.commands.testRunner` or `unitTestRunner` overrides it. Supported adapters include `node`, `cargo`, `go`, `vitest`, `jest`, `pytest`, and `dotnet`. For commands using a different tool than the pack's default, select the matching adapter explicitly. A passing test gate requires a complete structured report. An exact `zero-tests:<scope>` waiver can accept a verified empty suite only. For workspace convergence the scopes are `stage4` and `stage5`, independently; unscoped gates use their gate name.
- Any planned public boundary or external contract requires an explicit `target.commands.unitBoundaryCheck`. It receives `AAMF_UNIT_ID`, `AAMF_UNIT_PACKAGE`, and `AAMF_UNIT_PATH` and can use the `{unit}` selector. An ordinary unit build cannot supply this witness.
- Direct command adapters can add structured output flags for supported tools. Shell wrappers must emit the chosen report themselves; file reporters write under `AAMF_TEST_REPORT_DIR`. Cargo commands are not rewritten to enable unstable behavior. For Cargo libtest evidence, configure a toolchain and command that emits libtest JSON, for example `cargo +nightly test --workspace -- -Z unstable-options --format json`; keep the unit selector in the corresponding unit command. AAMF does not enable `RUSTC_BOOTSTRAP`.
- A verification command can emit a single stdout line starting with `AAMF_GATE_FINDINGS_V1 ` followed by `{"findings":[...]}`. Use `AAMF_ORACLE_FINDINGS_V1 ` for an oracle command. Each finding has a stable `id`, `severity`, `category`, and `message`. Include exact repo-relative `repairPaths` (or `filePath` for a single-file fix) to scope routing. Logs and summary wording do not grant repair scope. A failed gate without structured locations stays unscoped; an explicit lockfile repair must name the exact path.
- Dependency policy reads parsed manifest declarations before build and verifies resolved direct and transitive dependencies before certification when `policy.allowExternalDependencies` is false or `policy.prohibitedDependencies` is nonempty. The Cargo provider requires a tracked `Cargo.lock` and corroborates `cargo metadata --locked --offline` against it. Other build roots or unsupported command profiles require `target.commands.dependencyGraph`.

#### Source-policy analyzer

Configure `policy.sourcePolicyCommand` with a trusted analyzer that consumes the JSON request on stdin and emits one JSON report on stdout. It runs offline in a disposable copy of the exact verification tree; it may not modify that tree. Use stderr for logs. Pin the analyzer version in the command or in the tree so changing the implementation changes the verification identity. The request names the files, build profiles, and effective `commands` to inspect and specifies the required checks: `stub`, `ffi` unless FFI is allowed, and `lint-suppression` when strict lint is enabled. The report echoes `version`, `requestId`, `treeOid`, and `profileId`, names its `analyzer`, and returns exactly one `checks` entry per requested `(profile, rule)`:

```json
{"profile":"<request profile ID>","rule":"ffi","status":"complete","coveredPaths":["src/example.ts"],"findings":[]}
```

`coveredPaths` must match the requested paths for a `complete` check. A finding contains a stable `id` unique within the check, a covered `path`, optional `line`, and `message`. Use `status: "unavailable"` and a `reason` if the analyzer cannot completely inspect the scope, including relevant generated code or unresolved calls. A scoped waiver such as `source-policy-unavailable:ffi` can explicitly accept unavailable evidence; an empty report cannot. Unavailable mandatory evidence stops certification without dispatching a code repair. The built-in JS/TS directive parser checks real comments rather than matching strings, but does not certify tool configuration, semantics, or a full project on its own.

Tracked cycle placeholders can only be closed by a passing task auditor's `placeholderWitnesses` for the exact obligation ID and a changed file named in `coverage.checkedFiles`. Analyzer output can detect known placeholder constructs but cannot prove that a plausible-looking implementation is correct.

#### Resolved dependency analyzer

An operator graph command emits one JSON document. Echo `AAMF_DEPENDENCY_TREE_OID`, `AAMF_DEPENDENCY_PROFILE_ID`, and `AAMF_DEPENDENCY_LOCK_DIGEST` as `treeOid`, `profileId`, and `lockDigest`. `AAMF_DEPENDENCY_COMMANDS` contains the command profile as a JSON array. The report also includes `schemaVersion: 1`, `complete: true`, exact tracked project `manifests`, `roots` (package IDs), and `packages`. Each package gives its `id`, `name`, `version`, and `dependencies` (package IDs), plus either its external `source` or exact tracked local `manifestPath`. Every manifest must have a reachable local node. A missing or invalid graph blocks certification unless explicitly waived with scope `resolved-dependencies`. A graph that reports external packages without a tracked lockfile is rejected; a local-only graph does not require a lockfile.
| `guidance` | Optional string or string array of project-wide operator guidance injected into Layer 1 prompts |

JavaScript targets scaffold ESM packages with `src/index.js`, Node syntax-check build and lint scripts, and `node --test` with a generated `aamf-node-test-reporter.mjs`. The reporter keeps TAP diagnostics and emits structured per-test evidence, not credit for files that only loaded successfully. Plain Node TAP or spec totals do not supply passing evidence. TypeScript scaffolds include an empty ESM entry so `tsc` can build before implementation, and generated workspace dependencies can be installed with npm.

Direct Cargo verification prepares the root workspace lockfile offline. If you wrap Cargo or verify a different manifest, supply an up-to-date lockfile before verification. Workspaces that already reused older Stage 3 receipts are not automatically recertified by updating AAMF.

Claude Code forwards configured reasoning effort through `--effort`. It does not support `none` or `minimal` effort or a non-default `context` override. In print mode the dynamic prompt goes through stdin, separate from `--append-system-prompt`. AAMF rejects arguments of 128 KiB or more and Windows command lines of 32,767 characters or more before dispatch. Copilot receives the combined prompt on stdin.

The launcher caps concurrent invocations and shares one Cadre rate gate. Transient transport errors and rate limits share up to four retries per launch. Every physical dispatch has its own receipt. A writer may retry only if its caller supplied a pinned tree and a fresh workspace snapshot matches it. Otherwise the failure is terminal, as are CLI errors, timeouts, provider refusals and malformed requests. They do not start another semantic repair round. `progressTimeoutMs` applies only to Copilot JSONL assistant content and tool execution events; stderr and heartbeats do not reset it. Inactivity and total timeouts also apply to non-streaming backends.

Replay keys use `<role>[__task__<id>|__unit__<id>][__scope__<scope>]__attempt-<n>[__retry-<r>].json`. Task takes precedence over unit; resolver and auditor roles include their profile (`resolver-wave`, `auditor-discovery`), and trailer recovery uses `implementer-recovery`. Characters outside ASCII letters, numbers, dots, and hyphens in IDs and scopes are encoded as `%<hex code point>%`. Only the initial dispatch of attempt 1 may omit `__attempt-1`. No retry falls back to an earlier attempt, and a task never falls back to another task or a role-wide fixture. Use `getReplayCandidateFilenames` for the exact lookup order. Replay is synthetic, not a response cache.

`source.branch` labels the indexed checkout; it does not check out a branch. Stage 0 pins the source, indexing configuration, build profiles and each declared asset's effective role, mapping and SHA-256 digest, including binary assets outside the source globs. Missing, non-file or escaping source assets fail indexing. Restore the pinned inputs before resuming or retrying, or use a fresh state directory to re-plan.

Declared `deliverable` assets are copied to the target only when `targetPath` is set; existing destination entries are preserved. Both paths are relative to their respective roots. Internal symlinks are allowed; escaping destination links are skipped. `fixture`, `schema`, and `reference` assets remain available in the agent's read-only source view, not in the target.

### Convergence and certification

- `maxConvergenceRounds` applies independently to Stage 4 oracle convergence and the Stage 5 `verified` and `final` audit loops. Set it to `1` for an initial pass without a repair round. A plain resume preserves committed repairs and pending work but starts a new round budget. `stage4ParallelWidth: 1` runs repair packages one at a time; it does not change their write scopes, grouping, or verification policy.
- Convergence stall detection compares failure identities built from structured findings (category, ID, severity, location, repair paths) and each failed gate's exit status. Finding messages and raw stdout/stderr never count as progress, and repair scope comes only from structured findings. An unchanged opaque failure (same gate and exit status) counts toward the stall limit.
- A passing cold verification is reused only under the same verification profile, which covers host platform, target language/framework and commands, Language Pack and build profiles, `offlineVerify`, `commandTimeoutMs`, `policy`, and the whole `oracle` section including `timeoutMs`. Loop budgets, audit sampling, parallel width, and agent settings are deliberately excluded because they don't change what a verification run reports.
- `maxFinalRetries: 0` allows one attempt each for E2E and documentation, with no retry or post-edit repair. It does not disable parity repairs. If you previously relied on `maxFinalRetries` to set the round limit, set `maxConvergenceRounds` explicitly. Remove `pipeline.polish` and any `agents.byRole.refactorer` override; neither is supported.
- Stage 5 finalization runs on a private revision. Until `safe/final` is accepted, the public head and obligations stay at `safe/verified`. Interrupted work can resume; rejected finalization does not need a rollback commit.
- Stage 5 runs at most two discovery passes before `safe/verified`. Focused verdict batches do not repeat discovery. Each exact obligation has one verdict owner per tree: an explicitly routed shard, the unit's first shard for unit-wide work, or the workspace shard for global work and units with no dedicated shard. Other shards still watch files they inspected. New files and manifests cannot fall between shards. Failed invocations remain unresolved even if another shard's repairs pass confirmation.
- Stage 5 compares each path in `safe/oracle` to its owning unit's last recorded publication, or to the workspace baseline (the last publication cut, or `safe/skeleton` when there are no cuts) for unowned paths. Additions and deletions count, including in certified leaf units. The independent reviewer cites the changed target path, mapped source or contracts, and explains parity for the exact changes. Focused prompts link to complete UTF-8 Git patches in per-batch read-only directories; auditors read them through EOF using line ranges when needed, regardless of patch size.
- For an opaque patch with one exact declared deliverable mapping, the host supplies before/after Git blob and mode identities and computes the SHA-256 of the source file and the blob on the reviewed target tree. The independent verdict must cite the exact obligation, mapped paths, and matching digest; raw binary bytes do not enter the prompt. Missing or differing bytes, ambiguous or unmapped opaque changes, unsupported file types, and missing provenance or verdicts block certification. Neither a passing oracle nor general audit coverage can discharge a source-parity obligation.
- Confirmation of a Stage 5 fix needs concrete evidence and a promoted diff that touches the finding's target or repair paths when specified. Edits outside those paths cannot close the finding. An explicitly contested Stage 4 source-parity finding still needs an independent source-parity verdict, not a dismissal.
- Within a discovery pass, progress means a new low for the number of blockers, or fewer critical findings at the same best blocker count. Three rounds without improvement stop the loop. A failed audit after cold repair must be resolved on that tree before certification. Rewinding to `oracle` reopens provisional and routed debt for review.
- A full passing `verifyCommand` or `differentialCommand` supplies behavioral evidence. `policyCommand`, unit checks and slices alone do not confer `differentially-verified` assurance. Unwaived provisional debt needs both behavioral evidence and an individual audit verdict. Explicitly routed cross-unit findings require individual verdicts even without a behavioral oracle.
- Stage 5 settles an obligation only with evidence for that subject and the current verification profile. When `source.buildProfiles` applies to the host platform, workspace verification runs `commands.build` once per profile, with gate name `<scope>-build:<profile>` and env `AAMF_BUILD_PROFILE` and `AAMF_BUILD_PROFILE_DEFINES` (newline-separated). Only that build discharges `build-profile:<profile>`. If no `commands.build` is configured, the profile is marked unverified. A boundary contract needs a `contract-witness` receipt for its own unit.
- An audit failure on the final tree is cleared only in two cases: a later pass for the same gate, scope and shard (an aggregate pass must include every failed shard), or settled audit debt recorded for the same task or unit and finding. Test evidence counts only if it was produced under the current verification profile.
- Verification must leave the deliverable tree unchanged. Commit required lockfile updates as part of the repair. For Rust workspaces with a committed lockfile, `--locked` on Cargo verification commands catches drift early; `offlineVerify` alone does not prevent lockfile updates.
- Unit build, test and boundary commands expand `{unit}` from the target manifest's package name, falling back to the unit's declared `packageName` and then its ID. `unitBoundaryCheck` runs only on public-boundary or external-contract units and receives `AAMF_UNIT_ID`, `AAMF_UNIT_PACKAGE` and `AAMF_UNIT_PATH`. When configured it is required; otherwise a passing unit build can provide the witness, but a public boundary without either command fails closed. Task lint is opt-in when the Language Pack can scope it to a unit (including an explicit Rust package selector matching that unit); workspace lint remains strict even when unit/task dead-code lint is relaxed.

### Optional oracle mutation check

Use the same commands for a hand-written or generated verifier. Remove `oracle.synthesize` from older configurations. To test whether your verifier detects a known defect, add `oracle.mutationCommand`, for example `"node scripts/oracle.mjs introduce-off-by-one"`. AAMF does not generate the verifier or the defect.

After a full oracle pass, AAMF materializes two independent disposable copies of the exact candidate tree. The first must pass the behavioral commands without the candidate's build cache. AAMF runs the mutation command and repeats the behavioral checks in the second copy. Each command receives its disposable directory as its working directory and `AAMF_TARGET_PATH`. The original checkout and baseline are not write targets. The verifier must be able to build or run from a clean tree.

- The mutation command must introduce a real change to the deliverable tree and exit `0`. Keep the target runnable; do not edit the verifier.
- Behavioral commands must exit `0` for a match, `1` for a behavioral mismatch, and another code for setup or execution errors. At least one must report a mismatch. A timeout, cancellation, signal, or unexpected exit fails validation.
- Policy, unit, and slice checks do not participate in mutation validation. A successful check strengthens the same `differentially-verified` result; it does not create a separate assurance level.

### Token budget and USD estimates

`agents.tokenBudget` is an optional positive integer. Before admitting each new agent call or retry, AAMF checks tokens already consumed across attempts. Once consumption **reaches or exceeds** the limit, no new attempt starts. This is not a reservation or cancellation mechanism: calls already in flight may finish and take consumption above the limit.

An enabled cap also blocks new calls and retries when any attempt has unmetered or only partially metered usage. Historical records without a metering status are incomplete, even if they contain token counts or a dollar amount. Omit `tokenBudget` to run without this admission check. The obsolete `agents.budgetUsd` key is rejected; choose a token limit explicitly rather than converting dollars.

USD is an estimate derived from tokens, not a provider invoice or a budget. In `agents.costOverrides`, each model has `inputPerMillionUsd` (fresh input) and `outputPerMillionUsd`. Optional `cachedInputPerMillionUsd` (cache reads) and `cacheWritePerMillionUsd` (cache writes) are separate, absolute prices per million tokens, including when fresh input is free. If omitted, cache reads use 10% of the fresh rate; cache writes use 125% for listed Claude models and 100% otherwise. Cache reads and writes are part of input, not additional fresh tokens.

An unrecognized model uses the `default` rates ($5 fresh input / $15 output per million unless overridden). Set an override for the observed model ID to use a different estimate. Changing prices does not change token-budget consumption or reprice existing ledger entries.

### Measuring dispatches

`aamf inspect cost --json` and the migration report include `providerCache`. Its `readFraction` is the sum of reads divided by the sum of inclusive inputs for complete, non-replay receipts with explicit read coverage. Missing counters do not mean zero. Fresh input and estimated write costs additionally require write coverage. Each process can make multiple calls, so the fraction cannot identify first-call reads or cross-invocation hits. If the model was not observed, the receipt says `unknown`; pricing then uses the requested model as an estimate.

In `run.db`, `invocations.dispatch_json` records the backend, job, optional scope and pinned subject, model options, retry linkage, separate launcher queue, gate and backoff delays, and SHA-256 digests and UTF-8 byte lengths for the system, unit, combined prefix and complete AAMF render. `toolPolicySha256` describes granted capabilities and visible MCP tool names, not provider definitions. `measurement_json` records failure kind, available counters, and CLI version when emitted. Neither field contains prompt text. Equal prefix hashes measure identical host bytes, not CLI serialization, provider tokens or cache reuse.

For a matched trial, hold the source, plan, model, CLI, tools and settings fixed. Compare dispatches, failures, estimated cost and latency by job, not just read fraction. Group by `task_id` and generation to study direct work on accepted tasks; keep unassigned overhead in the verified run totals. Sum of subprocess durations is **not** elapsed migration time. For example:

```sql
WITH calls AS (
  SELECT dispatch_json ->> '$.job' AS job, status, duration_ms, cost_usd,
         CUME_DIST() OVER (PARTITION BY dispatch_json ->> '$.job' ORDER BY duration_ms) AS p
  FROM invocations WHERE duration_ms IS NOT NULL AND dispatch_json IS NOT NULL
)
SELECT job, COUNT(*) AS dispatches, SUM(status <> 'ok') AS failures,
       MIN(duration_ms) FILTER (WHERE p >= 0.50) AS p50_ms,
       MIN(duration_ms) FILTER (WHERE p >= 0.95) AS p95_ms, SUM(cost_usd) AS estimated_usd
FROM calls GROUP BY job;
```

---

## CLI Reference

| Command | Description |
|---------|-------------|
| `aamf preflight -c <config> [--json] [--skip-index] [--log-level <level>]` | Run deterministic `$0` checks (source dir, Git health, OS confinement fail-closed check, SCIP indexers, agent backend CLI, target toolchain). |
| `aamf run -c <config> [--until <boundary>] [--dry-run] [--log-level <level>]` | Execute Stages 0–5 up to `--until` (`plan`, `skeleton`, `unit:<id>`, `oracle`, `verified`, `final`), or preview with `--dry-run`. |
| `aamf resume -c <config> [--from-safe-point <name>] [--until <boundary>] [--log-level <level>]` | Verify that every object `run.db` references is present and pinned, then resume Ready-DAG from the ledger, or bump generation and rewind cleanly to a named safe point (`init`, `plan`, `skeleton`, `cut-N`, `oracle`, `verified`). |
| `aamf retry <target-id> -c <config> [--guidance <text>] [--model <model>] [--log-level <level>]` | Surgically retry a task or unit with transitive invalidation and preimage-checked delta replay, or report the nearest safe point if rewind is required. |
| `aamf adopt <ref-or-patch> -c <config> [--message <msg>] [--log-level <level>]` | Apply an explicit operator Git commit ref, patch file, or unified diff in an isolated verification worktree, run Tier 0–2 gates, and promote as an `adopted` safe point. |
| `aamf export [source] -c <config> --ref <ref> [--expect <oid>]` | Write a recorded checkpoint to an operator ref. `source` is `head` (default), `safe:<name>`, or `unit:<id>[@vN]`. `--expect` makes the update a compare-and-swap; re-exporting the same commit leaves the ref unchanged. `run.db` journals requests and confirmed outcomes separately from migration state. Export refuses `refs/aamf/*` and checked-out branches. Branches are delivery destinations, not resume inputs. |
| `aamf inspect [view] -c <config> [--json]` | Pure read-only ledger + Git inspection. Views: `overview` (default), `safe-points`, `units`, `tasks`, `obligations`, `cost`, `failures`. |
| `aamf visualize [-c <config>] [--plan <path>] [--port <port>] [--host <host>] [--open] [--output <path>]` | In a separate process, serve a live or historical SSE-updated task & unit dependency graph with agent output inspection; preview a `frozen-plan.json` or `architecture-proposal.json` ahead of starting the migration, or export a static HTML snapshot via `--output`. |

Run `aamf visualize -c <config>` in a separate terminal before or during `run`/`resume` for live updates; the same command reads historical state after exit. `--plan <path>` can be used alone for plan preview.

Before `run.db` exists, the visualizer waits for a run; it does not treat `progress.json` as a run or automatically preview a plan. An uninitialized ledger is distinct from an unreadable or unsupported ledger. The dashboard can reconnect after ledger availability changes. A browser connection proves only that the visualizer is reachable, not that the migration process is alive. Static `--output` exports fail for unreadable and unsupported ledgers.

Live bootstrap reads the current graph and SQL rollups, not the full execution history. Timeline, history, rounds, and inspector activity load scoped pages at a committed revision; all-run totals are independent of page size. Select an entity to inspect the recorded details.

If the run changes while loading more rows, the browser refreshes rather than combining pages from different revisions. This release requires the [current `run.db` layout](architecture.md#run-state); start new runs in a fresh state directory rather than upgrading an older run in place.

`--output` embeds structured graph, convergence, timeline, history and inspector data in one HTML file, collecting scoped pages at one committed revision. It omits migration-log records and transcript contents. Export fails if the run changes while data is collected or if the HTML would exceed 50 MiB; retry when the run is paused or complete, or use the live visualizer.

Planning files and the Stage 0 source summary remain available on disk as intentional outputs. The visualizer no longer scans those files or claims that a stage or verification passed based on file presence.

Run diagnostics are versioned JSONL under `logs/migration.log`, owned by the runtime that holds the run lock. The file threshold defaults to `debug`, independently of `--log-level` for console output. Rotation retains a 2 MiB active segment and three closed segments, up to 8 MiB total. Exact-ID searches read at most 512 KiB of retained data; a search with no match does not establish that no such record was ever written. Runtime shutdown flushes queued diagnostics; a crash, I/O failure, or queue pressure can lose diagnostics without changing the ledger. Invocation transcripts and optional failed-attempt command output are separate evidence files. Operators may remove those files without removing the associated invocation or attempt facts. The inspector reads a bounded 64 KiB tail from a recorded locator, not a filename inferred from an invocation ID.

---

## Development & Coverage

Use Node.js 26 (`nvm use`) and install the locked toolchain with `npm ci`. Builds and type checks use the TypeScript 7 `tsc` from `@typescript/native`. The `typescript` alias supplies the TypeScript 6 API for dependencies such as `ts-node` that still need it.

```bash
npm run lint               # typecheck:prod + typecheck:visualizer + typecheck:test + oxlint --type-aware
npm run build              # tsc + bundle visualizer/src/ -> dist/
npx playwright install chromium --only-shell # once for the real dashboard smoke tests
npm test                   # all lanes, including agent-free integration and browser smoke
npx vitest run --project fast # isolated units and contracts; no browser or migration toolchain
npm test -- --project component --project native
npm run benchmark:quality  # run the deterministic migration quality benchmark corpus
npm run ci:local           # lint + build + CLI help smoke + vitest --coverage
npm run test:coverage:client # separate source-mapped browser and Node-side client reports
```

Choose the smallest lane that proves the contract. Use `fast` for a transform, parser, or request/response contract. Use `component` when production stages, ledger operations, or projections must work together but Git and command responses can be simulated. Use `native` for actual Git, SQLite file durability, subprocesses, or browser interaction; a mixed file belongs to the heavier lane. Use `quality` for cross-stage invariants, escape-rate comparisons, and invocation or repair budgets. [The runner](../vitest.config.ts) assigns each file to one lane. Verify placement with `npx vitest list --filesOnly --project <lane>`; the unfiltered suite includes every lane.

For in-process orchestration use [keyed fake Git](../tests/helpers/fake-git-workspace.ts) with a `memory` directory from [test resources](../tests/helpers/test-resources.ts). Vitest routes `run.db` under that root to a named in-memory SQLite database that can reopen across runtime sessions. Use the existing [source-graph fixture](../tests/helpers/fixture-source-index.ts) for synthetic indexes, and [plan and task builders](../tests/helpers/migration-scheduling.ts) for scheduler inputs. Use a `disk` directory for a native boundary, [hermetic Git](../tests/helpers/native-git.ts) when executing Git directly, and [workspace conformance](../tests/workspace/git-workspace-conformance.test.ts) to test the real and fake adapters against the same contract.

Register cleanup as resources are acquired so leases, databases, children, and servers close before their roots. For new stage cases outside the agent-free harness, register explicit [scripted sandbox replies](../tests/helpers/scripted-sandbox.ts) keyed by request identity and deliberate fixture contents. Unexpected, ambiguous, and unused replies fail. Assert a durable result, not just how many times a double was called. For example, the [combined repair regression](../tests/pipeline/stages/stage3-audit-remediation.test.ts) makes two edits pass individually, then checks the recorded gate failure and unsettled findings and verifies that only the accepted bytes are retained. Run it with `npm test -- tests/pipeline/stages/stage3-audit-remediation.test.ts -t 'retains the first verified repair'`.

Use fake clocks for elapsed-time behavior. For asynchronous progress, subscribe before triggering the operation and await the event, checkpoint, or readiness signal. A [named deadline](../tests/helpers/test-signals.ts) may fail a stuck test; it must never let a passing test advance.

For wall-time comparisons, build once with `npm run pretest`, then run `npx vitest run --exclude '**/agent-free-*.test.ts' --maxWorkers 6 --reporter=dot` three times on each revision, without simultaneous profiling. Report the Vitest durations separately from the build. For scoped filesystem measurements on macOS, use Instruments File Activity on a single-thread runner (`npx vitest run <file> --pool=threads --maxWorkers 1`). Count fixture-path write operations and logical bytes separately from coverage/build output. A Node-only trace does not include child Git writes or represent full-suite I/O.

### Agent-free integration tests

Use the [memory migration harness](../tests/helpers/memory-migration-harness.ts) for new full-flow orchestration tests. Supply a fixture factory that builds the migration spec, source index, and command scripts under the allocated virtual root. The harness creates a new production runtime for every operation and keeps only the fixture filesystem, Git objects and refs, and SQLite store across sessions. The flow, scheduling, launch bookkeeping, output validation, gates, recovery protocol, and graph projection are real. Import the harness before the runtime in a dedicated memory test file so its Vitest guard can block subprocesses and TCP/HTTP access. The [native crash suite](../tests/pipeline/runtime/agent-free-native-crash.test.ts) uses the same scripts with real Git and on-disk SQLite. Both run in the standard Vitest CI job and neither starts an agent CLI.

1. Register agent replies by role and structured request fields (stage, scope, task/unit, generation, semantic attempt, and transport retry when needed). Stage 5 discovery uses `<scope>:discovery:p<pass>:r<round>:<shard>:0`. Separate focused jobs use `<scope>:obligation-verdict:p<pass>:r<round>:<shard>:<batch>` and require one verdict per assigned exact obligation ID, including on an oracle-passing tree. Stage 4 source-parity closures use `confirmed-fixed` with `parity.checkedPaths`, `parity.sourceRefs`, `parity.binaryDigests` (target path to SHA-256 for binary comparisons), and a behavioral explanation in `evidence`. Confirmation of a contested parity obligation uses `<scope>:diff-confirmation:source-parity:r<round>:<batch>`. Supply typed output or raw text for invalid responses. Add explicit file edits under the granted worktree roots; do not make verification pass by writing ledger rows. Register command handlers that evaluate the candidate bytes where behavior matters.
2. Use a barrier to interrupt a concurrent operation at a known event. Git hooks identify publication intent/CAS/projection, recovery intent/fence, saved unit WIP, and recorded safe points. Ledger hooks identify flow checkpoints by flow ID and completed execution IDs, safe-point commits by name, and Stage 4 handoffs by scope. Filesystem, index, worktree, and host faults are also injectable. The harness detects unexpected, ambiguous, or unconsumed scripts and leaked leases. SQLite command hooks are synchronous; pause at asynchronous boundaries.
3. Use the trace to diagnose what was requested and what occurred. Prove the result separately from committed ledger data, the Git tree, or the real projection. An exception is not termination: use the native test pattern to stop a child after an IPC rendezvous and resume in a new process.

For behavioral fixtures, keep the reference implementation and verifier independent of the scripted agent edits. Pair a correct port with a plausible defect that still builds (or passes narrower checks). Check both the behavior of the accepted tree and the recorded evidence; on failure, check which previously accepted tree or safe point remains. These tests establish what the runtime accepts and delivers, not how reliably a live model produces a port.

Run the expanded corpus with `npx vitest run tests/pipeline/runtime/agent-free-coverage-*.test.ts`. Native fixtures use `cc`, `cargo`, `rustc`, and `python3` from the host where required, with Cargo offline. CI checks that those tools are available. Cases that depend on an unavailable tool skip locally; the memory cases do not depend on those tools.

The [target scaffold matrix](../tests/languages/scaffold-toolchains.test.ts) checks single-root and dependent two-unit layouts for every built-in target language. Dedicated scaffolders are checked with npm/Node, the repository's TypeScript compiler, Cargo, Go 1.23+, Python 3.11+ with setuptools 70.1+ (wheel build and import), or the .NET 10 SDK. The fixtures run without downloading project dependencies. Targets using the generic scaffolder are checked for directory placement, accurate dependency notes, and preservation of existing files; they do not get a generated build system.

| Coverage | Scenario suites |
|---|---|
| C-to-Rust binary parity, Python-to-TypeScript CLI parity, public API consumers, build profiles, and exported assets | [Codec](../tests/pipeline/runtime/agent-free-coverage-fixtures-codec.test.ts), [CLI and delivery](../tests/pipeline/runtime/agent-free-coverage-fixtures-cli.test.ts), [native gates](../tests/pipeline/runtime/agent-free-coverage-fixtures-gates.test.ts) |
| Frozen source identity, plan repairs, exact placeholder witnesses, zero-symbol files and source-range ownership | [Planning and scaffold](../tests/pipeline/runtime/agent-free-coverage-fixtures-memory.test.ts), [source coverage](../tests/pipeline/runtime/agent-free-coverage-fixtures-planning.test.ts) |
| Scheduling, API compatibility, and exact-tree verification through retries, recomposition, and policy changes | [DAG integration](../tests/pipeline/runtime/agent-free-coverage-integration-dag.test.ts), [API evolution](../tests/pipeline/runtime/agent-free-coverage-integration-evolution.test.ts), [gates](../tests/pipeline/runtime/agent-free-coverage-integration-gates.test.ts), [oracle](../tests/pipeline/runtime/agent-free-coverage-integration-oracle.test.ts), [locked Cargo dependencies](../tests/pipeline/runtime/agent-free-coverage-integration-cargo.test.ts) |
| Repair convergence, cold verification, private finalization, native fencing, and delivery recovery | [Convergence and finalization](../tests/pipeline/runtime/agent-free-coverage-recovery.test.ts), [native recovery](../tests/pipeline/runtime/agent-free-coverage-recovery-native.test.ts) |
| Stages 0–5, invalid agent replies, incorrect code, target MCP context, physical vs. semantic retries | [Guarded full flow](../tests/pipeline/runtime/agent-free-integration.test.ts), [quality benchmarks](../tests/benchmarks/migration-benchmarks.test.ts) |
| Dry run, before/after Stage 0–5 checkpoint saves, Stage 4 ownership handoff, retry and rewind fences, adopt by ref/file/diff | [Guarded lifecycle](../tests/pipeline/runtime/agent-free-integration.test.ts), [Stage 4 handoff resume](../tests/pipeline/stages/stage4-ownership-handoff-resume.test.ts), [native runtime E2E](../tests/pipeline/runtime/end-to-end-flow.test.ts) |
| Wide-unit integration, interrupted sharded discovery, selective re-audit, and a 129-shard/4-slot concurrency check | [Fanout resume](../tests/pipeline/runtime/agent-free-fanout-resume.test.ts), [sharded audit regressions](../tests/pipeline/stages/stage5-shard-audit.test.ts) |
| Git and patch conformance, worktree isolation, stale locks, on-disk failure and durability | [Workspace conformance](../tests/workspace/git-workspace-conformance.test.ts), [workspace chaos](../tests/workspace/chaos-acceptance.test.ts), [native crash recovery](../tests/pipeline/runtime/agent-free-native-crash.test.ts) |
| Provider JSON and usage via the real adapter, Cadre node deadline and resume, native SCIP and the Node test reporter | [Transport and deadlines](../tests/pipeline/runtime/agent-free-transport.test.ts), [native toolchain](../tests/pipeline/runtime/agent-free-native-toolchain.test.ts) |
| Read-only inspection, revisions, static export, and live invalidation | [Native crash recovery](../tests/pipeline/runtime/agent-free-native-crash.test.ts), [revision and export tests](../tests/observability/revision-invalidation.test.ts) |

The [native crash catalog](../tests/helpers/migration-crash-cuts.ts) covers a unit and an adoption interrupted after their commits are pinned but before the ledger transaction (not accepted; the pin is swept on resume), unit projection and task WIP, a fenced rewind, Stage 4/5 repairs after commit, and Stage 5 after `verified` and before the doc writer completes. An adoption's safe point is recorded in the same transaction that accepts it, so resume never reconstructs it from Git.

Resume uses durable stage outputs, accepted unit work and repair decisions. A proposal or a partially completed discovery pass can replay unaccepted work even if individual invocations have usage receipts. Finalization retains private progress across interruptions; an already accepted final tree does not need another agent pass just because the outer Cadre cursor was lost.

Scenario 30 separates integration progress from certification. Stage 4 can publish individual repairs after deterministic checks, then fail the oracle on the combined tree without recording `oracle` or `verified`. The stronger requirement that a merged oracle failure leave the integration head unchanged is an expected failure; this test expansion does not change Stage 4 publication policy.

The memory ledger uses the production schema with a scenario-owned SQLite connection factory. It proves logical transactions and state transitions, not WAL, disk I/O, shared process locking, or crash durability. The fake Git patch adapter supports ordinary unified text additions, edits, and deletions; use native Git for mode, binary, or rename patches. Cadre's launcher and rate-limit gate accept injected time; Cadre's timers remain native. Tests either send an explicit cancellation at a barrier or observe a real node deadline without asserting wall-clock duration. The shard capacity test asserts request counts and concurrent admission, not a latency or memory SLO.

### Coverage

Vitest (`v8` provider) enforces global coverage floors (**90% lines / 76% branches / 90% functions / 89% statements**) plus per-module thresholds across `src/index.ts`, `src/spec/`, `src/workspace/`, `src/analysis/`, `src/verification/`, `src/agents/`, `src/languages/`, `src/observability/`, and `src/pipeline/` in `vitest.config.ts`.

CI uploads JSON test results and JSON/LCOV coverage even when tests fail. The [client coverage command](../vitest.client.config.ts) reports source-mapped Chromium execution from the [live and offline smoke tests](../tests/observability/visualizer-browser.test.ts) in `coverage/client/browser` and Node-side module coverage in `coverage/client/modules`. Chromium has its own 45% line and 30% branch floors; neither report changes the server thresholds.
