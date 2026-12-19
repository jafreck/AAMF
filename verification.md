# Verification command contracts

Verification runs through Cadre in a fresh copy of the requested Git tree. The copy does not expose Git metadata. Commands must leave all deliverable bytes, paths and file modes intact. Write generated files to the pack's build directories, the supplied cache locations, or `$TMPDIR`; a command that adds source files, changes a manifest or regenerates a tracked lockfile fails. Cold checks start without a cache seed.

## Gates and proof

- Manifest policy precedes every build. Scaffolding requires the builds, not completed implementations or tests. Other scopes require source policy and structured tests. Applicable build profiles run separately, with `AAMF_BUILD_PROFILE` and newline-separated `AAMF_BUILD_PROFILE_DEFINES`. `AAMF_SCOPE` is `scaffold`, `task`, `unit`, `workspace` or `cold`.
- Unit selectors supply `AAMF_UNIT_ID`, `AAMF_UNIT_PACKAGE` and `AAMF_UNIT_PATH`. The `{unit}` selector uses the parsed manifest name, then the unit's `packageName`, then its ID. Public boundaries and external contracts require `unitBoundaryCheck` in addition to the build. Workspace and cold checks rerun these boundaries on the current tree. They run lint once per unit when `lint` contains `{unit}`, otherwise once for the workspace. A configured format check runs once.
- Test adapters require a complete, consistent machine report. For a custom `json` runner, emit just `{"total":1,"passed":1,"failed":0,"skipped":0}` with the actual counts on stdout. File reporters use the newly allocated `$AAMF_TEST_REPORT_DIR`. An exact `zero-tests:task-test`, `zero-tests:unit-test`, `zero-tests:stage4` or `zero-tests:stage5` waiver permits a **verified empty** suite, never a skipped, failed or unparseable suite.
- Evidence binds the exact tree, verification profile, stage, scope, unit and oracle baseline. A unit with tests but no applicable unit comparison is provisional when a workspace oracle is configured. Unwaived provisional obligations require a passing full cold comparison and individual verdicts on the certified tree. A `provisional:<obligation-id>` waiver is not a behavioral pass. Without an oracle, verification provides tests-only assurance.

## Findings and repair authority

A failed command may print one line on stdout beginning with `AAMF_GATE_FINDINGS_V1 `, or `AAMF_ORACLE_FINDINGS_V1 ` for oracle commands:

```text
AAMF_GATE_FINDINGS_V1 {"findings":[{"id":"wrong-sign","severity":"major","category":"behavior","message":"Negative inputs return a negative remainder","repairPaths":["src/index.js"]}]}
```

Use unique, stable IDs consisting of letters, digits, `.`, `_` and `-`, starting with a letter or digit. Severity is `critical`, `major`, `minor` or `info`. `filePath` and a positive `line` are optional diagnostic locations. Only explicit repository-relative `repairPaths` request repair authority; they cannot expand an assignment. Logs, stack traces and malformed envelopes grant no paths.

## Source policy

JavaScript and TypeScript use the built-in syntax analyzer by default. It checks placeholder exceptions and calls, explicit native delegation and suppression directives in comments. Nonliteral module resolution can make FFI checking unavailable. These checks do not prove semantic equivalence. Other packs need a trusted `policy.sourcePolicyCommand` or exact `source-policy-unavailable:<rule>` waivers for unsupported checks.

The analyzer reads a single JSON request on stdin. It includes `version: 1`, `requestId`, `treeOid`, `profileId`, `language`, `ffi`, effective `commands`, repository-relative `paths`, `profiles` (each with `id` and `defines`) and `rules`. The default profile ID is `default`. Rules are `stub`, `ffi` unless unrestricted, and `lint-suppression` when strict lint is enabled. Pin the analyzer version in the command or tree.

Write one JSON object to stdout. Echo the four identity fields exactly. Return a nonempty `analyzer` name and one check per requested profile/rule pair. Example for one rule and one file:

```json
{
  "version": 1, "requestId": "<requestId>", "treeOid": "<treeOid>", "profileId": "<profileId>",
  "analyzer": "company-check/2",
  "checks": [
    {"profile":"default","rule":"stub","status":"complete","coveredPaths":["src/index.js"],"findings":[]}
  ]
}
```

Every complete check must cover exactly the requested paths. Each finding needs a unique `id`, a covered `path`, a `message` and optionally a positive `line`. For missing capability use `status: "unavailable"` with a nonempty `reason`. An unavailable-check waiver does not excuse a reported violation, a missing check or a stale response.

## Resolved dependencies

Manifest declarations are always inspected. A prohibited dependency or disabled external dependencies require resolved evidence. Supported Cargo and npm manifests can use the pack's lockfile checks. A `resolved-dependencies` waiver covers unavailable built-in evidence, not a known prohibited dependency.

An explicit `target.commands.dependencyGraph` replaces the built-in resolved provider. It receives `AAMF_DEPENDENCY_COMMANDS` (JSON command array), `AAMF_DEPENDENCY_TREE_OID`, `AAMF_DEPENDENCY_PROFILE_ID` and `AAMF_DEPENDENCY_LOCK_DIGEST`. Inspect the pinned resolution, including transitive edges. Print one JSON object, echoing those three identity values:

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

Capture immutable, nonempty files beneath `$AAMF_ORACLE_DIR` using `oracle.captureCommand`. The command runs on a disposable copy of the source. Subsequent commands run in the target with the read-only baseline, `$AAMF_SOURCE_PATH` and `$AAMF_TARGET_PATH`. Return **0** for a match, **1** for a behavioral mismatch and **2 or higher** for setup or execution failure. Translate tool failures to exit 2 explicitly, rather than forwarding an ambiguous exit 1.

`verifyCommand` and optional `differentialCommand` are behavioral comparisons. `policyCommand`, `unitCommand` and per-unit `sliceCommands` cannot substitute for full comparisons. Optional `mutationCommand` must alter an existing deliverable on an isolated copy. Both copies must build. Every comparison must pass on a fresh clean control, and at least one comparison must return 1 on the changed copy. Timeout, setup failure, verifier edits or baseline drift invalidate the result.
