# Verification command contracts

Verification runs through Cadre in a fresh copy of the requested Git tree. The copy does not expose Git metadata. Commands must leave all deliverable bytes, paths and file modes intact. Write generated files to the pack's build directories, the supplied cache locations, or `$TMPDIR`; a command that adds source files, changes a manifest or regenerates a tracked lockfile fails. Cold checks start without a cache seed.

## Gates and scopes

- Manifest policy precedes every build. Scaffolding (`scaffold`) requires the build gates, not completed implementations or tests. Individual tasks are edit-only plus semantic audit and do not run build, lint, or test commands. Unit (`unit`), workspace (`workspace`), and cold (`cold`) scopes run builds, structured tests, configured boundary checks, lint, and format checks. Applicable build profiles run separately, with `AAMF_BUILD_PROFILE` and newline-separated `AAMF_BUILD_PROFILE_DEFINES`. `AAMF_SCOPE` is `scaffold`, `unit`, `workspace`, or `cold`.
- Before running deterministic gates in a verification cycle, AAMF runs the language pack's auto-formatter (excluding protected reproducer paths) and manifest/lockfile reconciler so formatting drift and lockfile updates do not waste repair turns.
- Unit selectors supply `AAMF_UNIT_ID`, `AAMF_UNIT_PACKAGE`, and `AAMF_UNIT_PATH`. The `{unit}` selector uses the parsed manifest name, then the unit's `packageName`, then its ID. Public boundaries and external contracts require `unitBoundaryCheck` in addition to the build. Workspace and cold checks rerun these boundaries on the current tree. They run lint once per unit when `lint` contains `{unit}`, otherwise once for the workspace. A configured format check runs once.
- Test adapters require a complete, consistent machine report. For a custom `json` runner, emit `{"total":1,"passed":1,"failed":0,"skipped":0}` with the actual counts on stdout. File reporters use the newly allocated `$AAMF_TEST_REPORT_DIR`. An exact `zero-tests:unit-test`, `zero-tests:stage4`, or `zero-tests:stage5` waiver permits a **verified empty** suite, never a skipped, failed, or unparseable suite.
- Gate failures are classified into **`hard`** and **`advisory`** severities. Compile errors, failing tests, and policy violations are `hard` and drive the cohesive repair loop (`runVerifyCycle`). Non-blocking warnings (such as `minor`/`info` or stage-deferred findings) are recorded as `advisory` / `deferred` so deterministic gates identify issues without blocking progress prematurely.
- Evidence binds the exact tree, verification profile, stage, scope, unit, and oracle baseline. Without an oracle, verification provides tests-only assurance; with an oracle configured, `oracle-verify` (and optional `oracle-differential`) run in `workspace` and `cold` scopes.
- Finalization requires every path declared in `plan.finalization.tests` and `plan.finalization.documentation` to exist in the final tree; missing planned artifacts fail finalization while `verified` remains the active checkpoint. End-to-end tests that reproduce a defect are pinned and protected from repair and auto-formatting.

## Findings and repair routing

A failed command may print one line on stdout beginning with `AAMF_GATE_FINDINGS_V1 `, or `AAMF_ORACLE_FINDINGS_V1 ` for oracle commands:

```text
AAMF_GATE_FINDINGS_V1 {"findings":[{"id":"wrong-sign","severity":"major","category":"behavior","message":"Negative inputs return a negative remainder","repairPaths":["src/index.js"]}]}
```

Use unique, stable IDs consisting of letters, digits, `.`, `_` and `-`, starting with a letter or digit. Severity is `critical`, `major`, `minor` or `info`. `filePath`, positive `line`, `repairGroup`, and `deferredToStage` (`4` or `5` for `minor`/`info`) are optional.

- Reported `repairPaths` and `repairGroup` values guide AAMF's cohesive finding partitioner (`partitionFindings`), which groups coupled findings and merges overlapping paths into at most `maxParallelRepairs` (default `3`) file-disjoint clusters executed concurrently under `FileLockManager`.
- A hard gate failure that emits no structured findings envelope routes to a unit- or workspace-scoped fallback repair package rather than aborting with zero authority.
- Repair agents and task implementers are not blocked from touching files outside their assigned paths when a genuine fix requires it: out-of-scope changes are captured with structured `outOfScopeEdits` justifications (`{ path, reason }`), 3-way merged safely, and confirmed by post-audit.

## Source checks

Each language pack owns its source checks. AAMF supplies the pack with the files in scope, active profiles, active rules, the FFI policy, and the prohibited dependency names; the pack returns findings per rule. Rules are `stub` (placeholder implementations), `ffi` (unsafe or native linkage, prohibited crate references, and crate-root unsafe policy where the pack defines one), and `lint-suppression` when strict lint is enabled.

The Node/TypeScript pack uses its built-in syntax analyzer for placeholder exceptions and calls, explicit native delegation, and suppression directives in comments; nonliteral module resolution can make `ffi` checking unavailable. The Rust pack scans comment- and string-masked source for placeholders, unsafe/FFI/native linkage, prohibited crate references, and crate-root `#![forbid(unsafe_code)]`, plus lint suppression. These checks are lexical/structural, not full parsing or macro expansion, and do not prove semantic equivalence.

Rules a pack does not support, and checks a pack marks unavailable, require exact `source-checks-unavailable:<rule>` waivers. A waiver does not excuse a reported violation, a missing result, or a stale response. Findings need unique stable IDs, a covered path, a message, and optionally a positive line.

## Resolved dependencies

Manifest declarations are always inspected. A prohibited dependency or disabled external dependencies require resolved evidence. Supported Cargo and npm manifests can use the pack's lockfile checks. A `resolved-dependencies` waiver covers unavailable built-in evidence, not a known prohibited dependency.

An explicit `target.commands.dependencyGraph` replaces the built-in resolved provider. It receives `AAMF_DEPENDENCY_COMMANDS` (JSON command array), `AAMF_DEPENDENCY_TREE_OID`, `AAMF_DEPENDENCY_PROFILE_ID`, and `AAMF_DEPENDENCY_LOCK_DIGEST`. Inspect the pinned resolution, including transitive edges. Print one JSON object, echoing those three identity values:

```json
{
  "schemaVersion": 1, "complete": true,
  "treeOid": "<tree>", "profileId": "<profile>", "lockDigest": "<digest>",
  "manifests": ["package.json"], "roots": ["app"],
  "packages": [
    {"id":"app","name":"app","version":"1","manifestPath":"package.json","dependencies":["lib@2"]},
    {"id":"lib@2","name":"lib","version":"2","source":"registry","dependencies":[]}
  ]
}
```

Report every tracked project manifest exactly once. Roots must be local package IDs. Each package has either a tracked local `manifestPath` or an external `source`. External packages require a tracked lockfile. Dependency IDs must resolve, direct declarations must have matching edges, and every reported package must be reachable. Unsupported cyclic graphs block verification.

## Behavioral comparisons

Capture immutable, nonempty files beneath `$AAMF_ORACLE_DIR` using `oracle.captureCommand`. The command runs on a disposable copy of the source. Subsequent commands (`oracle.verifyCommand` and optional `oracle.differentialCommand`) run in `workspace` and `cold` scopes against the target with the read-only baseline, `$AAMF_SOURCE_PATH`, and `$AAMF_TARGET_PATH`. Return **0** for a match, **1** for a behavioral mismatch, and **2 or higher** for setup or execution failure. Translate tool failures to exit 2 explicitly rather than forwarding an ambiguous exit 1. Timeout, setup failure, verifier edits, or baseline drift fail the gate.

`oracle.loopbackListeners` is supported on macOS, Linux (in-namespace `bwrap` binding with `LISTEN_FDS`/`LISTEN_FDNAMES`/`CADRE_LOOPBACK_PORTS`), and Windows (AppContainer launcher binding on `127.0.0.1` with `CADRE_LOOPBACK_PORTS` and `CADRE_LOOPBACK_HANDLES`).

The shipped Celeborn oracle (`examples/celeborn-worker/oracle/oracle.mjs`) emits `AAMF_ORACLE_FINDINGS_V1` on a behavioral mismatch (exit 1) with concrete target repair paths; setup or execution errors exit 2 and emit no findings. It honors `CARGO_TARGET_DIR` (and `CARGO_BUILD_TARGET_DIR`) when locating the built Worker.
