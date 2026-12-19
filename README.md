# AAMF operator guide

AAMF migrates a selected source tree into a Git repository. You supply a source checkout, target conventions, migration policy and checks. AAMF proposes work, verifies changes in isolated directories and retains accepted revisions in Git. **Delivery is explicit:** neither a successful migration nor a restart checks out the result on your branch. Use `export` to name the revision you want to review.

## Install and prepare a host

Run these commands from the repository root. Use Node.js 26 with npm, Git 2.36 or newer, and a local filesystem that supports SQLite WAL, file locking and Git worktrees. Cadre requires working OS confinement: `/usr/bin/sandbox-exec` on macOS or `/usr/bin/bwrap` (bubblewrap with usable namespaces) on Linux. Do not disable confinement to bypass a failed probe.

```sh
node --version
git --version
npm ci
npm run build
node dist/index.js --help
./node_modules/.bin/lore install-scip --list
```

`node dist/index.js` is the source-build spelling of the installed `aamf` command. To test a local installation without adding a global package:

```sh
archive=$(npm pack --silent)
npm install --prefix ./tools "./$archive"
./tools/node_modules/.bin/aamf --help
```

* Install the [source indexer and target tools](#language-packs) for your migration. Lore bundles the TypeScript/JavaScript and Python indexers. For others, check `./node_modules/.bin/lore install-scip --help` and make required executables visible on the invoking user's `PATH`. Provision compilers, test adapters, locked dependencies and any offline caches before verification.
* Install **one** provider CLI, `copilot` (default) or `claude` (`agents.runtime: "claude-code"`). Sign in with that CLI as the account that will run AAMF. Confirm its `--version` and `--help` work noninteractively. Preflight probes capabilities, not your subscription or remaining allowance. [Replay](#provider-routing-and-replay) uses local fixtures instead.
* Use a dedicated, trusted checkout with no secrets in the selected inputs. Review commands and fixtures before running them. Live agents may send source and target context to the chosen provider. Keep credentials out of the config and guidance. Protect the state directory and backups as you would the code.
* Keep the source, target and state in separate directories on one host. Use a new state directory for each run. Allow room for the ledger, retained Git objects, indexes and several simultaneous workspaces. Keep the target and its parent writable. If reusing a target, use a non-shallow repository and commit its starting content: AAMF starts from `HEAD`, not local edits. Only one writer may use a run or canonical target repository at a time.

## First migration: TypeScript to JavaScript

Copy the [weekday example](examples/weekday/migration.config.json) to a **new** directory. It ports [one function](examples/weekday/source/weekday.ts), checks its public API, runs Node tests and compares ten offsets, including negative values, against a [source-derived baseline](examples/weekday/source/oracle.mjs). The source assets include the verifier and project metadata so Node can resolve TypeScript inside the sandbox. Change `agents.runtime` before starting if using Claude Code.

```sh
cp -R examples/weekday weekday-run
demo() { node dist/index.js -c weekday-run/migration.config.json "$@"; }
demo preflight
demo run --dry-run
```

Preflight checks the local configuration, paths, Git, selected files, indexer, tools, confinement and provider without initializing the target or dispatching model work. `preflight --skip-index` skips the executable probe, **not** the actual index required at `init`. A dry run is a projection, not evidence. A fresh `run` repeats full preflight; `resume` does not.

The following commands **use the live provider** and may incur charges. Stop on a nonzero exit. Each `--until` returns after reaching the requested boundary; it is fine to pause between commands.

```sh
demo run --until plan
demo resume --until skeleton
demo resume --until verified
demo resume
demo export safe:final --ref refs/heads/weekday
```

Check the delivered branch independently, not the target working directory:

```sh
git clone --no-local --single-branch --branch weekday weekday-run/target weekday-run/review
git -C weekday-run/review rev-parse HEAD
(cd weekday-run/review && node --test)
mkdir weekday-run/expected
AAMF_ORACLE_DIR="$PWD/weekday-run/expected" node weekday-run/source/oracle.mjs capture
AAMF_ORACLE_DIR="$PWD/weekday-run/expected" node weekday-run/source/oracle.mjs verify weekday-run/review
```

Compare `HEAD` with the exported commit. The two standalone oracle commands use a separate directory and do not alter the run's baseline. A port returning `offset % 7` would fail for negative offsets. A passing comparison covers these cases, not every possible input.

## What a stop means

The [CLI](src/index.ts) loads the spec and selects a run. [Lore](src/knowledge/index.ts) supplies source declarations and relationships. [Cadre](src/migration/stages.ts) schedules dependent work; [operations](src/migration/operations.ts) use [roles](src/agents/roles.ts), Git workspaces and verification, while [policy](src/migration/policy.ts) decides what evidence is required.

[Flow guide](docs/flow.md) gives a stage-by-stage overview with diagrams of unit execution, convergence, parity review and finalization.

| Stage | `--until` | What has been accepted |
| --- | --- | --- |
| 0 · Source | `init` | Selected source and asset identities, SCIP index inputs, initial target and optional captured baseline. |
| 1 · Proposal | `plan` | The architect's proposal: ownership, mappings, dependencies, contracts and obligations. Not yet an executable plan. |
| 2 · Scaffold | `skeleton` | The language scaffold together with the frozen tasks, source ranges, scopes and unit modes. |
| 3 · Units | `unit:<id>` | Publication of the named unit with its prerequisites. Other units may remain. Serial tasks advance a private revision; wide units compose isolated contributions and recheck the result. |
| 4 · Functional checks | `oracle` | Workspace checks and the configured behavioral comparisons have passed on the combined result. An accepted repair alone is not this boundary. |
| 5 · Parity and finalization | `verified`, then `final` | `verified` follows parity review, repair confirmation and settlement of required evidence. E2E tests and documentation are prepared privately; final audit and cold checks precede `final` (the default stop). |

[Git](src/workspace/index.ts) retains immutable content under `refs/aamf/`. The [SQLite ledger](src/state/schema.ts) at `pipeline.stateDir/run.db` records inputs, attempts, decisions, evidence and applicable boundaries. [Acceptance](src/state/accept.ts) checks ownership, generation, base and proof before advancing pointers. A private edit, current integration, verified revision, final revision and exported ref can all differ. Disposable directories and scheduler progress are not recovery inputs.

## Configuration reference

Use `-c <file>` or `--config <file>`; the default is `migration.config.json` in the invoking directory. The [version 1 JSON schema](src/configuration.ts) is strict. Unknown keys and unsupported combinations are errors. [Loading and binding](src/spec.ts) resolve root paths relative to the **config file**, not the shell directory. Use `preflight` to check effective settings.

| Key | Meaning |
| --- | --- |
| `version`, `projectName` | Version defaults to `1`. Required project ID starts with a letter or digit; remaining characters may also include `.`, `_`, `-`. |
| `source.path`, `source.language` | Required checkout directory and language ID or ordered nonempty list. `source.languages` appends additional IDs. `branch` (default `main`) labels the checkout; check out the intended revision yourself. |
| `source.include`, `source.exclude`, `source.entryPoints` | Relative POSIX globs (include defaults to `**/*`, exclude to `.git` and `node_modules`). Entry points are literal selected paths, not globs. Select files that the indexer can analyze; declare other inputs as assets. |
| `source.assets` | Array of `{path, role, kind?, targetPath?, notes?}`. `fixture`, `reference` and `schema` make source-side inputs available; `deliverable` requires a distinct target path. Paths are relative to their respective trees. Use regular files, not links or submodules. |
| `source.buildProfiles` | Array of `{name, defines?, platform?, notes?}`. `defines` is a list of strings; `platform` selects the host (e.g. `linux`, `darwin`). Ensure build commands actually consume the profile. |
| `target.outputPath`, `target.language` | Required repository root and target pack. Optional `framework` supplies framework context. `target.git.autoInit` defaults to `true`; use `false` to require an existing repository. `authorName` and `authorEmail` in `target.git` set commit identity. |
| `target.commands` | Override pack commands by name. See [checks](#checks-and-behavioral-evidence). |
| `guidance` | One instruction or an ordered array of instructions for future assignments. Put mandatory rules in policy and checks, not just prompts. |
| `pipeline` | `stateDir` defaults to `.aamf`, `confinement.enabled` must be `true`. `maxLinesPerTask` defaults to 1,500; `coalesceSmallTasks` to `true`. `wideUnit.minParallelWidth` (3) and `wideUnit.minEstimatedLines` (10,000) inform decomposition. `assignedSourceInlineBytes` (12,288) and `assignedSourceChunkLines` (300) bound source presentation. |

### Policy

`policy.style` determines native delegation (`ffi`). `native-rewrite` (default), `idiomatic-redesign` and `framework-upgrade` use `forbid`; `safe-bindings` uses `allow-internal`; `incremental-strangler` uses `allow`. Omit `ffi` to derive it. Set `apiCompatibility` to `idiomatic` (default), `strict` or `contract-defined`. Record design constraints in `charter`, list `nonFunctionalRequirements`, and supply a check or review criterion for each requirement.

`allowExternalDependencies` defaults to `true`. Set it to `false` and list explicit exceptions in `allowedDependencies` for an allowlist. `prohibitedDependencies` must not overlap the exceptions. Restrictions may require lockfile evidence or `target.commands.dependencyGraph`. `strictDeadCodeLint` defaults to `true`. Configure `sourcePolicyCommand` for policies without a built-in analyzer. `waivers` are explicit `{id, scope, reason, approvedBy}` decisions, not evidence of a pass. Use only the precise scope recognized by the relevant gate.

### Language packs

The [pack registry](src/languages/packs.ts) separates source indexing from target support. These are **defaults**, not a guarantee that a given project builds. A dash in the indexer column means no built-in source support. “Configure” means provide a command that emits a supported machine report **and** its `testRunner` before using that target. Only JavaScript and TypeScript have built-in source-policy analysis. Other targets need `policy.sourcePolicyCommand` or explicit, rule-specific waivers for unavailable checks.

| Pack IDs | Source SCIP tool | Target toolchain / test runner |
| --- | --- | --- |
| `c`, `cpp` | scip-clang | CMake and CTest / `junit` |
| `objective-c` | — | CMake and CTest / `junit` |
| `rust` | rust-analyzer | Cargo / `cargo` (nightly JSON tests, Clippy, rustfmt) |
| `zig` | — | Zig / configure |
| `csharp` | scip-dotnet | .NET SDK / `dotnet` |
| `java`, `kotlin`, `scala` | scip-java | Maven / `junit` |
| `elixir`, `haskell` | — | Mix, Cabal / configure |
| `dart` | scip-dart | Dart / configure |
| `go` | scip-go | Go / `go` |
| `typescript`, `javascript` | scip-typescript | npm and TypeScript / `vitest`; Node.js / `node` |
| `python` | scip-python | Python 3 / `pytest` |
| `swift` | — | Swift Package Manager / `junit` |
| `ruby`, `php` | scip-ruby, scip-php | RSpec with JUnit formatter, PHPUnit / `junit` |
| `lua`, `r` | — | Busted, testthat / `junit` |

`languages.<id>` customizes a pack:

* Set `aliases`, `sourceExtension`, `sourceExtensions` and `promptHints`. For a new target pack supply `sourceExtension`, `scaffoldFiles` (relative paths to text templates, with `{project}` for the sanitized project name) and `defaultCommands`. Explicit target commands override pack defaults.
* Configure `manifest`, `lockfiles`, `unitRootBarrels`, `moduleEntryNames`, `testPatterns` and `gitignore` to describe the layout. `cacheEnv` maps environment names to relative scratch paths. `cacheSeed` copies selected vendored paths into scratch for non-cold checks only.
* Declaring extensions does not install an indexer, analyzer, manifest parser or test adapter. Check the [capability rules](src/languages/index.ts) and [verification protocols](verification.md) before adding a pack.

### Provider routing and replay

`agents.runtime` is `copilot`, `claude-code` or `replay`. For a live provider, `cliCommand` overrides the executable. `concurrency` defaults to 4; start lower on small hosts. `timeoutMs` defaults to 600,000. Optional `inactivityTimeoutMs` and Copilot-only `progressTimeoutMs` bound stalled work. `transportRetries` and `schemaRetries` default to one each, separate from semantic retries.

`tiers` maps `fast`, `balanced` or `frontier` to `{model, effort?, context?}`. `byRole` routes `architect`, `implementer`, `integrator`, `resolver`, `auditor`, `e2e-tester` and `doc-writer` by tier or model. `retryEscalation` adds `onAttempt` to a route. Use provider-supported settings; `long_context` is not a Claude Code override. `tokenBudget` limits admission, **not** simultaneous in-flight consumption. Incomplete metering can block a capped run. `costOverrides` maps model names to per-million-token rates `{input, output, cacheRead?, cacheWrite?}`.

For a controlled replay, set `"agents": {"runtime":"replay","replayDir":"./fixtures"}`. Omit `cliCommand`. Supply one `<sha256-of-exact-prompt>.json` per assignment, not one per role. For example, a writer granted `src/index.js` could receive:

```json
{
  "result": {
    "status": "pass",
    "summary": "Ported the weekday calculation",
    "outputFiles": ["src/index.js"]
  },
  "files": { "src/index.js": "export const weekday = n => n - Math.floor(n / 7) * 7;\n" },
  "usage": { "input": 120, "output": 24 }
}
```

This illustrates **one** response, not a complete migration recording. [Replay](src/agents/replay.ts) applies UTF-8 contents or `null` for deletion within the granted scope. Read-only roles cannot edit files. Each result must satisfy its [role contract](src/agents/roles.ts). Prompt changes require matching fixtures. Replay replaces the model, not Git, indexing or verification.

### Checks and behavioral evidence

* Configure workspace `build`, `test` and `testRunner`, plus optional `lint` and `format` in check-only mode. Use `unitBuild`, `unitTest` and `unitTestRunner` for scoped overrides. Public or external contracts need `unitBoundaryCheck`; compilation alone is insufficient. Unit commands can use `{unit}` for the selected package, or `$AAMF_UNIT_ID`, `$AAMF_UNIT_PACKAGE` and `$AAMF_UNIT_PATH`. Profile builds receive `$AAMF_BUILD_PROFILE` and newline-separated `$AAMF_BUILD_PROFILE_DEFINES`.
* [Test adapters](src/languages/reporters.ts) accept `node`, `cargo`, `go`, `vitest`, `jest`, `pytest`, `dotnet`, `json` or `junit`. Use the pack's simple invocation or explicitly emit the expected structured output. Put report files under `$AAMF_TEST_REPORT_DIR`. Exit zero with no valid passing tests is not sufficient. Commands must not rewrite the deliverables.
* `verification.commandTimeoutMs` defaults to 300,000. `offlineVerify` (default `false`) selects offline settings for supported package managers; do not assume network access during verification. `auditMode` is `risk-gated` (default, `sampleRate` 0.15) or `every-task`. Deferred review is not a pass.
* `verification.maxTaskRetries` (3), `maxUnitRetries` (2) and `maxFinalRetries` (3) count retries after the first attempt. `maxAuditRounds` defaults to 2, `maxApiEvolutionsPerUnit` to 1. `maxConvergenceRounds` (15, range 1–50) includes the initial check; one allows no further repair round. `stage4ParallelWidth` (3, range 1–8) controls concurrent repair work, not acceptance order.
* `oracle` is optional. If present, `captureCommand` must create nonempty evidence in `$AAMF_ORACLE_DIR` from the bound source. `verifyCommand` compares the candidate against those read-only artifacts. `$AAMF_SOURCE_PATH` and `$AAMF_TARGET_PATH` identify the source snapshot and disposable tree. Return 0 for a match, 1 for a behavioral mismatch, 2 or higher for setup or execution failure. Optional fields are `timeoutMs`, `differentialCommand`, `policyCommand`, `unitCommand`, `sliceCommands` keyed by unit ID, and `mutationCommand`. See [external command contracts](verification.md).

Without a full behavioral comparison, passing tests, unit slices and review do **not** establish differential equivalence. A mutation check should reject a runnable incorrect implementation, not merely fail to build or launch.

## Operate and recover

Use the same config for each command. The examples below assume `aamf` is on `PATH` and `migration.config.json` is in the current directory. Replace sample IDs with IDs from your plan. Use `aamf <command> --help` for the installed syntax. Lifecycle results use JSON on stdout, with diagnostics on stderr. Exit 0 includes a requested pause, not just final acceptance. Failures are nonzero. Send SIGINT (130) or SIGTERM (143) to cancel migration work and let children drain before restarting.

| Situation | Action |
| --- | --- |
| New run | `aamf run --until plan`. Do not reuse an existing run directory. |
| Paused, cancelled or interrupted | After the previous writer is gone, `aamf resume` or `aamf resume --until unit:library`. Committed work remains; unfinished attempts are not successful evidence. |
| Return to a known boundary | `aamf resume --from-safe-point skeleton --until skeleton` selects retained work and retires later applicability. `aamf rewind skeleton --until skeleton` is the explicit rewind form. |
| Redo a task or unit | Preview with `aamf retry task:parse --dry-run`, then `aamf retry task:parse` or `aamf retry unit:library`. Use qualified IDs to avoid ambiguity. Retry includes affected dependents; independent changes require matching preimages and revalidation. A conflict may require an earlier rewind. |
| Change future retry instructions | `aamf retry task:parse --guidance "Preserve invalid input errors"`; use `--model` for a model override. Previously consumed attempts and usage are not erased. |
| Incorporate a reviewed fix | After all units publish, `aamf adopt ./fix.patch --message "Preserve invalid input errors"` or supply a target commit. Only permitted task/spine paths are eligible. Workspace and cold checks precede `adopted`; run `aamf resume` to regain final assurance. Local unstaged edits are not imported. |

Rewind and retry change which work is current, not your Git branches. `run`, `resume`, `rewind` and `retry` support `--dry-run`. To rewind to a unit publication, use `cut:<unit-id>` or the one-based `cut-N` in the active history, not the `unit:<id>` stop syntax. If an adoption or invalidation was interrupted, use plain `resume` before requesting another transition.

Preserve the original inputs. Source selection, asset bytes, target identity, capture inputs and frozen structural choices are not ordinary runtime overrides. For changed commands, toolchains, analyzers, comparisons or waivers, restore the prior verification profile or rewind to `init` or `plan` if permitted. Otherwise start a new run. Provider, routing, guidance and resource changes apply to future assignments, not existing evidence.

Verification binds literal executables and external script contents. For `python -m` commands the selected interpreter also resolves the installed module in a confined probe; changing the module bytes invalidates the proof. Use a literal interpreter path for a virtual environment. Keep target-local scripts and dependency locks in the target tree. Put shell logic with dynamic command selection into an explicitly versioned verifier and declare its inputs; AAMF cannot infer arbitrary tools launched inside that verifier.

### Watch a run

`aamf visualize --port 4817` serves a read-only view of the ledger on `127.0.0.1` and updates every second, including while a writer is running. `aamf report --html > run.html` writes a static snapshot, and `aamf report` writes Markdown.

* **Graph.** Stages 3, 4 and 5 are drawn from the ledger. **Units** shows one card per unit and stage group; double-click a card to switch to **Tasks** with that group open, and double-click a group there to open or close it. A flow of more than 600 tasks starts with every group closed except those running, failed or interrupted; **Expand all** and **Collapse all** override this. Wheel zooms, drag pans, and the minimap jumps.
* **Fan-out and retries.** Stage 4 repairs are drawn as check → resolve → admit chains. A node with `↻n` was retried; `⑂n` counts its repair packages. Select a node and open **Attempts** for each try, its outcome and its feedback. The ledger does not record how many repair packages ran in parallel, so the graph does not show it.
* **Timeline.** Every attempt on a shared wall-clock axis, with retries as red then green bars.
* **Inspector.** Click any node, group or stage. **Overview** shows the current state and totals, **Attempts** each try with its outcome and feedback, **Agents** each call's brief, result, usage and error, and **Checks** each gate's build, lint and test output and exit code.
* **Cost and timing.** Totals are summed only from calls that reported usage, and the page says how many reported. A missing value shows `—`, never zero.

The ledger stores each agent's brief and structured result, errors and usage, but **not** raw model transcripts. That private text, and gate output, is sent only by the live `visualize` server on demand. The snapshot, the report and the static HTML never contain it, and say so.

To try the views without a provider, run `node tests/qualification/demo.ts /tmp/demo`. It writes a synthetic ledger with retries and repair fan-out and prints the path of its `run.db`.

### Deliver without losing another writer's work

`aamf export safe:final --ref refs/heads/migrated` publishes a local branch. Sources include `head` (current integration, possibly unverified), `safe:<name>` and `unit:<id>[@vN]`. Use a fully qualified branch or tag, not a checked-out branch, symbolic alias or internal pin. Export does not push to a remote.

By default the expected destination is the value observed at request creation, **not** a promise to create only. Use `--expect <old-oid>` to require a reviewed old value. If interrupted, inspect the exact ref with `git -C <target> rev-parse refs/heads/migrated` and compare with the intended commit. Resolve any competing change, then explicitly retry delivery with the expected value. `resume` does not replay an export. Delivery does not confer verification.

### Backup and restore

1. Pause the writer at or after `init`. Preserve the exact source checkout, external fixtures, config, executable and toolchain versions. Run `aamf backup ./run-backup` to a **nonexistent** directory under an existing parent outside the source, target and state roots. Keep `run.db`, `git.bundle` and `manifest.json` together and private.
2. The [backup](src/backup.ts) covers SQLite facts, retained baseline and pinned Git objects. Preserve the operator's target repository separately, including branches and uncommitted work. A branch clone alone omits AAMF's private pins; copying only a live `run.db` can omit WAL data. Do not edit the database, remove locks or prune `refs/aamf/`.
3. Rehearse on an isolated host with matching paths and inputs. Restore the matching configuration and source, then use `aamf restore ./run-backup` with **empty or absent** target and state directories. Run `aamf preflight` before resuming. Confirm a known boundary by exporting it to a new review ref and comparing its commit and behavior with the expected result.

### Troubleshooting

| Symptom | Next step |
| --- | --- |
| No selected files, missing indexer or declarations | Check globs, extensions, entry points and the source project's build metadata. Install the indicated SCIP binary and rerun full preflight. A fixture belongs in `source.assets`, not in code selection. |
| Provider probe or confinement failure | Check executable resolution and CLI flags as the service account. Test OS sandbox availability and permissions. Upgrade the CLI or move to a supported host. |
| Writer busy / target locked | Check for another session, including one using a linked worktree. Wait for it to drain. Do not unlink lock files to force entry. |
| Input, profile or baseline mismatch | Restore the exact inputs and verifier. Do not recapture a baseline from changed source to continue an existing run. |
| Unsupported ledger, missing pin or corrupt object | Stop mutation. Recover the matched database and Git objects from backup with the matching executable. Do not substitute a checkout or export for missing evidence. |
| Build succeeds but tests or a boundary fail | Check reporter format, nonempty test discovery, selected package, public API check, profile defines and offline dependencies. Use the [findings protocol](verification.md) for specific repair paths. A diagnostic filename alone is not write permission. |
| Retry or budget exhausted | Identify the failed scope and unmet requirement. Correct the input or authorized scope, adjust future limits if appropriate, and preview a targeted retry. Repeated resume does not refund spend. |

## Validate a build

From the repository root run `npm run lint`, `npm run build` and `npm test`. The visualizer's browser client is bundled from `src/observability/client/` into the gitignored `client.generated.ts` by `npm run client`; `build`, `typecheck` and the test run do this first. Use `npm run test:coverage` for coverage, `npm run test:native` for native Git and recovery, `npm run test:replay` for controlled agent execution, `npm run test:quality` for migration and verification, `npm run test:scale` for scale fixtures and `npm run test:package` for the packaged CLI. [Migration](tests/migration.test.ts) and [recovery](tests/recovery.test.ts) tests exercise controlled scenarios, not live model quality.

`npm run test:cross` exercises the [packaged TypeScript-to-C migration](tests/qualification/cross.ts) with a local fixture agent. Install CMake 3.21+, CTest with JUnit output and `cc`. Only the TypeScript source needs SCIP. The test checks the oracle, clones the export and confirms independent C checks reject a faulty implementation. It waives unavailable C analysis for `stub`, `ffi` and `lint-suppression` **only for this synthetic fixture**.

### Paired offline qualification

Run `npm run test:paired -- /path/to/built-baseline /path/to/workload` with a clean, separately built checkout of `8b54c5b506ba8f70510f0c1fbdb137022df4bdbc`. Supply trusted `source/`, equivalent `baseline/` and `candidate/` recordings in each engine’s replay format, and **one** shared `migration.config.json` using `source.path: "source"`, `target.outputPath: "target"`, explicit build/test/testRunner commands, `pipeline.stateDir: "state"`, `verification.offlineVerify: true`, and `agents: {"runtime":"replay","replayDir":"replay","concurrency":1}`. Provide independently reviewed `expected.json`, for example `{"tree":"<40-hex Git tree>","assurance":"differentially-verified","tasks":["port"],"units":["math"],"dispatches":{"architect":1,"implementer":1,"auditor":5,"e2e-tester":1,"doc-writer":1}}`. Use `built-and-audited` for tests-only runs.

The [runner](tests/qualification/paired.ts) alternates execution order for 16 pairs **each** with an empty Node compile cache and a cache primed by `--help`. Every sample uses fresh state, source, target and HOME. It rejects discrepancies in independently cloned Git delivery, completed ledger, cold proof, settled obligations, accepted work or dispatch counts. JSON reports separate run/export times, medians, dispersion and post-exit storage sizes; a median runtime slowdown over 5% fails. These are replay-only timings, not provider costs, provider cache hits or OS cache measurements.

The [live qualification command](tests/qualification/providers.ts) charges **both** providers. Only with explicit approval, set the model, version (exact CLI version line) and per-run token budget variables, then run:

```sh
npm run test:providers -- --authorize --runs 1 --budget "$TOKENS_PER_RUN" \
  --copilot-model "$COPILOT_MODEL" --copilot-version "$COPILOT_VERSION" \
  --claude-model "$CLAUDE_MODEL" --claude-version "$CLAUDE_VERSION"
```
