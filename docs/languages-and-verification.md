# Language Adapters, Sandboxing & Verification

RAA replaces language-specific test output parsers and custom build probes with a single opt-in `LanguageAdapter` contract and exit-code invariant checks executed inside an OS-confined sandbox.

## Opt-In `LanguageAdapter` Contract (`src/languages/`)

Every language pack implements `LanguageAdapter` (`src/languages/contract.ts`), opting in only to the capabilities that apply to its ecosystem:

- **`build`, `test`, `lint`**: Scoped commands (`{ workspace, unit? }`) supporting `{unit}` (validated package name or unit ID) and `{unitPath}` (`unit.root`) placeholders.
- **`format`**: Optional `{ fix?, check? }` commands for auto-formatting changed files and workspace format checks.
- **`scip`**: Optional SCIP source indexer command, project metadata filenames/matchers, compilation database hook (`compile_commands.json`), and mirror preparation hook (JVM conflict exclusions).
- **`lockfile`**: Lockfile filenames plus optional `reconcile(cwd, files, run, offline)` hook (used automatically after edits and when a 3-way merge conflicts only on lockfiles).
- **`dependencies`**: Manifest matcher and parser (`ParsedPackageManifest`) enforcing `policy.allowExternalDependencies`, `allowedDependencies`, and `prohibitedDependencies`.
- **`env`**: Isolated per-sandbox `cache` env vars, optional `sharedCache` env vars (cloned CoW into check sandboxes when online), `offline` flags, `localBinDirs` prepended to `PATH`, and optional `resolveHostPaths` hooks (for host toolchains such as macOS `JAVA_HOME` inside confined oracles).

### Command Resolution & Customization
1. Built-in adapters live in `src/languages/packs/`.
2. `config.languages.<id>` can define a new language (requires `extensions`) or extend/override a built-in adapter (`aliases`, `ignorePatterns`, `build`, `test`, `lint`, `format`, `scipCommand`, `lockfiles`, `cacheEnv`).
3. `config.target.commands.{build,test,lint,format}` overrides the target adapter per migration: pass a command string, `{ workspace, unit? }`, or `false` to disable a check entirely.

## Built-In Language Adapters (21)

| ID | Aliases | Build / Test | Lint / Format | SCIP Indexer | Lockfile / Dep Policy |
|---|---|---|---|---|---|
| `rust` | `rs` | `cargo build` / `cargo test` (ws + unit) | `cargo clippy` / `cargo fmt` | `rust-analyzer` | `Cargo.lock` (reconcile) · `Cargo.toml` |
| `typescript` | `ts`, `tsx` | `npm run build` / `npm test` | - | `scip-typescript` | npm/yarn/pnpm locks · `package.json` |
| `javascript` | `js`, `jsx`, `node`, `nodejs` | - / `node --test` | - | `scip-typescript` | npm/yarn/pnpm locks · `package.json` |
| `python` | `py`, `python3` | `compileall` / `pytest` (ws + unit) | - | `scip-python` | poetry/uv/pipfile locks · `pyproject.toml`, `requirements*.txt` |
| `go` | `golang` | `go build` / `go test` (ws + unit) | `go vet` / `gofmt -w .` | `scip-go` | `go.sum`, `go.work.sum` · `go.mod` |
| `java` | `jvm` | `mvn compile` / `mvn test` | - | `scip-java` | `pom.xml` |
| `kotlin` | `kt` | `mvn compile` / `mvn test` | - | `scip-java` | `pom.xml` |
| `scala` | - | `mvn compile` / `mvn test` | - | `scip-java` | `pom.xml` |
| `csharp` | `c#`, `cs`, `dotnet`, `.net` | `dotnet build` / `dotnet test` | - | `scip-dotnet` | `packages.lock.json` · `*.csproj` |
| `c` | - | `cmake` / `ctest` | - | `scip-clang` | - |
| `cpp` | `c++`, `cxx` | `cmake` / `ctest` | - | `scip-clang` | - |
| `objective-c` | `objc`, `objectivec` | `cmake` / `ctest` | - | - | - |
| `php` | - | - / `phpunit` | - | `scip-php` | `composer.lock` · `composer.json` |
| `dart` | - | `dart analyze` / `dart test` | - / `dart format` | `scip-dart` | `pubspec.lock` |
| `ruby` | `rb` | - / `rspec` | - | `scip-ruby` | `Gemfile.lock` |
| `zig` | - | `zig build` / `zig build test` | - / `zig fmt` | - | - |
| `elixir` | `ex` | `mix compile` / `mix test` | - / `mix format` | - | `mix.lock` |
| `haskell` | `hs` | `cabal build all` / `cabal test all` | - | - | `cabal.project.freeze` |
| `swift` | - | `swift build` / `swift test` | - | - | `Package.resolved` |
| `lua` | - | - / `busted` | - | - | - |
| `r` | `rscript` | `Rscript` parse / `testthat` | - | - | `renv.lock` |

## Confined Sandbox Execution (`src/verification/sandbox.ts`)

Every verification check, auto-format, and lockfile reconciliation runs inside an ephemeral Copy-on-Write sandbox under `<stateDir>/checks/` using Cadre's `SandboxService` (`profile: "offline-verify"`).

```mermaid
flowchart LR
  WT["Leased Git Worktree\n(target checkout)"] -- "CoW clone\n(excludes .git, stateDir;\nrejects symlinks)" --> Tree["{stateDir}/checks/check-*/tree\n(RAA_TARGET_PATH)"]
  Shared["{stateDir}/sandbox/shared-cache\n(optional, online only)"] -- "CoW clone" --> Scratch["{stateDir}/checks/check-*/scratch\n(adapter cache env)"]

  subgraph Confined["OS-Confined Sandbox (offline-verify)"]
    Tree --> Exec["Direct exec or shell\nCI=1 + adapter cache/offline env\n+ RAA_SCOPE / RAA_UNIT_*"]
    Scratch --> Exec
    Src["Immutable Source Snapshot\n(read-only: RAA_SOURCE_PATH)"] -.-> Exec
    OracleAssets["oracle.assetsPath\n(read-only: RAA_ORACLE_ASSETS)"] -.-> Exec
    Net["Optional Oracle IPC\nunix-socket dir or loopbackListeners"] -.-> Exec
  end

  Exec --> Result["CheckResult\n(exitCode, durationMs, max 32 KiB output)"]
  Result --> Cleanup["Remove ephemeral check-* dir"]
```

- **Environment variables exposed to checks:** `RAA_SCOPE` (`scaffold` | `unit` | `workspace`), `RAA_SOURCE_PATH`, `RAA_TARGET_PATH`, and when unit-scoped: `RAA_UNIT_ID`, `RAA_UNIT_PATH`, `RAA_UNIT_PACKAGE`.
- **Oracle configuration (`target.oracle`):** Runs at `workspace` scope during `finalize`. Supports `command`, custom `timeoutMs`, read-only `assetsPath` (`$RAA_ORACLE_ASSETS`) and extra `readablePaths`, `confinement: "confined" | "none"`, `network: "none" | "loopback" | "unix-socket"` (`$RAA_ORACLE_SOCKET_DIR`), `loopbackListeners` (inherited loopback FDs managed by Cadre), and host-managed sidecar `services` (matched via `matchFilters` when filtering oracle runs). Untruncated oracle stdout/stderr logs are streamed to disk via pre-opened file descriptors under `<stateDir>/oracle-logs/` and exposed to confined repair agents through the host-side `raa-verify` HTTP MCP server (`verify_workspace`, `list_oracle_logs`, `read_oracle_log`).
- **Formatting & reconciliation write-back:** `formatInSandbox` and `reconcileInSandbox` execute in an isolated clone and copy back only changed regular files within the allowed target paths before committing.

## Cohesive Check, Repair & Review Loops

RAA verifies invariants via exit codes, passing bounded raw diagnostics (up to 32 KiB, head + tail preserved) directly to a `worker` repair agent instead of parsing tool-specific JSON or XML schemas.

```mermaid
flowchart TD
  Entry["Candidate Revision\n(scaffold | unit | workspace)"] --> Format["If files changed:\nautoFormat + lockfile reconcile -> commit"]
  Format --> Checks

  subgraph Checks["Invariant Check Pipeline (createChecker)"]
    direction LR
    C1["1. dependencies\n(hard, if policy set)"] --> C2["2. build\n(hard; short-circuits on fail)"]
    C2 --> Scaf{"scope ==\nscaffold?"}
    Scaf -- Yes --> DoneC["Return results"]
    Scaf -- No --> C3["3. test\n(hard)"]
    C3 --> C4["4. lint\n(hard or advisory)"]
    C4 --> C5["5. format check\n(advisory, finalize)"]
    C5 --> C6["6. oracle\n(hard, finalize)"]
  end

  Checks --> HardFail{"Any hard check\nfailed?"}
  HardFail -- No --> CheckPass["Checks Passed"]
  HardFail -- Yes --> Budget{"round <\nmaxRepairAttempts?"}
  Budget -- Yes --> Repair["worker (job: repair)\nReceives raw diagnostics, diff,\nsourceContext, active guidance -> commit"] --> Format
  Budget -- No --> Exhaust{"budgets.onExhausted?"}
  Exhaust -- "pause" --> Pause(["Mark paused & throw\nMigrationPausedError"])
  Exhaust -- "continue" --> ReturnFail["Return failed result"]

  CheckPass --> NeedRev{"Review enabled\nfor scope?"}
  NeedRev -- No --> Verified(["Verified Revision"])
  NeedRev -- Yes --> Reviewer["reviewer (job: review)\nInspects diff, source, contract & guidance"]
  Reviewer --> Blocking{"Any critical/major\nfindings?"}
  Blocking -- No --> Verified
  Blocking -- Yes --> RevBudget{"round <\nmaxReviewRounds?"}
  RevBudget -- Yes --> Fix["worker (job: repair)\nScoped to finding paths -> commit"] --> Recheck["Re-run Check & Repair Loop"] --> Reviewer
  RevBudget -- No --> RevExhaust{"budgets.onExhausted?"}
  RevExhaust -- "pause" --> Pause
  RevExhaust -- "continue" --> Verified
```

### Severity Rules
- **Checks:** `dependencies`, `build`, `test`, and `oracle` are always `hard`. `lint` follows `checks.lint` (`"advisory"` default, `"hard"`, or `"off"`). `format` check is `advisory`. Only `hard` failures trigger repair loops or block advancement.
- **Reviews:** Only findings with severity `critical` or `major` are blocking (`minor` and `info` are recorded without forcing another round). If a reviewer returns `status: "failed"` with no blocking findings, RAA synthesizes a `major` finding from its summary.
