# AAMF: durable migration facts

This is a standalone implementation. Run the commands below **from this directory**, not from the original checkout's package. It neither imports the original implementation nor reads its checkpoints. Use a fresh state directory. Older runs need the AAMF release that created them.

## Run

Use Node 26+, Git, a Lore SCIP provider for the source, a target toolchain, and an authenticated Copilot or Claude Code CLI. Check toolchain availability in the same environment in which you run AAMF. Confinement is enabled by default.

```sh
npm ci
npm run lint
npm run build
npm test
node dist/index.js --help
```

Example `migration.config.json` for a TypeScript to JavaScript migration:

```json
{
  "projectName": "arithmetic",
  "source": { "path": "./source", "language": "typescript" },
  "target": {
    "outputPath": "./target",
    "language": "javascript",
    "commands": { "build": "node --check src/index.js", "test": "node --test", "testRunner": "node" }
  },
  "pipeline": { "stateDir": "./.aamf-new" },
  "agents": { "runtime": "copilot", "concurrency": 4 }
}
```

Paths resolve relative to the config. [The schema](src/spec.ts) lists all accepted keys and defaults. It is strict: this is not a compatibility parser. To compare behavior against a source baseline, configure `oracle.captureCommand` to write files under `$AAMF_ORACLE_DIR` and `oracle.verifyCommand` to compare the target to those files. Commands get disposable input trees. Include necessary source fixtures in `source.assets`. Without an oracle, a successful run does **not** establish differential equivalence.

```sh
node dist/index.js -c migration.config.json run --until plan
node dist/index.js inspect
node dist/index.js resume --until skeleton
node dist/index.js resume
node dist/index.js report
node dist/index.js report --html > report.html
node dist/index.js visualize --port 5000
node dist/index.js export refs/heads/migrated --from safe:final
```

`-c` defaults to `migration.config.json`. Stop at `init`, `plan`, `skeleton`, `unit:<id>`, `oracle`, `verified`, or `final` (default). The target checkout is **not** the delivery destination. Export creates a branch or tag; supply `--expected <old-oid>` to replace a different existing value. Exporting the same object again is a no-op at the ref. Checked-out branches are rejected. Interrupted exports are not retried by resume.

```sh
node dist/index.js rewind verified --until verified
node dist/index.js retry library
node dist/index.js retry task:parse
```

`rewind` selects an applicable boundary, including `cut:<unit>`, and then runs toward `--until`. `retry` invalidates a unit or task and its Cadre-reported dependents. Eligible independent deltas are applied only against matching preimages and checked again. These commands advance the generation, not Git branches. Historical evidence remains inspectable. Resume refuses changed config, source bytes, corrupt baseline bindings, incompatible schemas, and missing or mismatched pins.

## Ownership and recovery

* [Lore](src/knowledge/index.ts) indexes source declarations and relationships. A content fingerprint binds each plan. Agent source views contain pinned bytes, not a live checkout.
* [Cadre graphs](src/migration/stages.ts) execute the six stages. Sibling nodes use explicit dependencies, with a shared Cadre worker pool for agent and verification work. No saved execution cursor is needed. [Operations](src/migration/operations.ts) edit, compose, verify, audit and accept; [policy](src/migration/policy.ts) selects evidence requirements.
* [SQLite](src/state/schema.ts) records immutable inputs, attempts, evidence and decisions. `current` selects applicable decisions; `tips` selects a stream's latest applicable effect. A run lock and a canonical target lock protect the session claim. A new claim fences prior writers and marks unfinished attempts interrupted. A missing end time is not a measured duration.
* [Git](src/workspace/index.ts) stores content. Preparation and OID pinning precede [the acceptance transaction](src/state/accept.ts). Private, published and certified decisions consume the pure tree, never temporary wiring. The transaction compares owner, generation, base, dependencies and evidence, records acceptance and effects, attaches witnesses and boundary membership, and increments the observable revision once. A package is accepted by its attempt's decision, not a separately updated status. Repeating the same acceptance does not increment the revision.
* Serial tasks advance a private unit stream. Wide leaves share a fork; composition uses recorded preimages in Cadre plan order. A plan can name direct upstream APIs in `evolves`; coordinated publication rechecks affected published dependents and advances those version pointers together.
* Stage 4 checks workspace commands and configured oracles. Stage 5 adds independent parity review and per-finding confirmation. The plan reserves disjoint E2E and documentation paths. Final edits are private; their checks, witnesses and failed attempts cannot replace the verified head. A fresh cold verification and audit precede final publication.
* [Operator projections](src/observability/projection.ts) read one committed revision at a time. The local visualizer serves `/api/snapshot`, `/events` and `/report.md`. The database itself contains assignment inputs and diagnostics; keep it private. Preserve the database **and** target repository, including `refs/aamf/`, when backing up a run.

## Agents and verification

Each [role](src/agents/roles.ts) has a response schema, tool permissions and prompt contract. The stable prefix includes architecture agreements. The suffix identifies the exact source, plan, work, attempt, tree, scope, obligations and findings. Physical dispatches record prompt and prefix hashes and available usage. Missing provider measurements are not substituted with estimates. Token limits are checked against recorded usage before launch, not reserved for concurrent in-flight requests.

`agents.runtime` accepts `copilot`, `claude-code` or `replay`. For replay, put `<SHA256-of-exact-prompt>.json` files in `agents.replayDir`. Each contains `result` matching the role's schema and optionally `files` (relative path to UTF-8 contents, or `null` for deletion) and `usage` (`input`, `output`, `cacheRead`, `cacheWrite`, `cost`). Replay does not run a provider.

[Language packs](src/languages/index.ts) describe extensions, commands and guidance. Not all recognized source languages supply target defaults. Configure commands and a [structured reporter](src/languages/reporters.ts) when required. Rust's default JSON test command needs nightly. Restricted resolved-dependency policies have lock evidence for Cargo and npm; unsupported policies require an explicit waiver. Submodules, special files and links in verification inputs are not supported.

## Validation scope

[Recovery tests](tests/recovery.test.ts) use real processes, SQLite and Git with controlled agent and gate implementations. They kill workers around pinning and publication, discard materializations after each acceptance, exercise private finalization and retry, and check overlap and exact commit reproduction. [The migration test](tests/migration.test.ts) uses real Lore indexing, Cadre transport with a fixture executable, Node tests, an oracle and Git export. It is not a live-provider quality benchmark. Large-repository throughput, the full language/toolchain matrix and production provider behavior require separate validation before cutover.
