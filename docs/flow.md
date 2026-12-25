# Migration flow

This guide describes the migration pipeline. It is a six-stage migration, from source indexing through final assurance. Reaching `final` does not change the user's branch; delivery is an explicit `export`.

## At a glance

```text
Preflight
   |
   v
0 Source --> 1 Proposal --> 2 Scaffold --> 3 Units --> 4 Functional checks --> 5 Parity --> Finalization
  init         plan          skeleton      unit:<id>      oracle             verified     final
                                                                                             |
                                                                                             v
                                                                                     explicit export
```

Each named boundary can be used to pause a run with `--until <boundary>`. On resume, AAMF continues from accepted state rather than treating unfinished work as successful. A requested boundary that is already behind the current head is an error; rewind first.

| Stage | Boundary | Result |
| --- | --- | --- |
| 0 · Source | `init` | Bound source inputs, SCIP index and optional behavioral baseline. |
| 1 · Proposal | `plan` | Validated architecture proposal: ownership, mappings, dependencies and obligations. |
| 2 · Scaffold | `skeleton` | Generated target scaffold and frozen executable task plan. |
| 3 · Units | `unit:<id>` | Implemented, integrated and published units and their prerequisites. |
| 4 · Functional checks | `oracle` | Combined workspace passes workspace and cold checks, including configured behavioral comparisons. |
| 5 · Parity | `verified` | Audit findings resolved and required evidence obligations settled. |
| 5 · Finalization | `final` | E2E tests and documentation included, then final checks and audit pass. |

## Stage 0 — Source

```text
Selected source + assets
          |
          v
    Lore / SCIP index ------> Source identity and relationships
          |
          +---------------> Optional oracle baseline
          |
          v
   Pin initial target revision
          |
          v
         init
```

AAMF snapshots the selected source and assets, runs SCIP indexing through Lore, and binds the resulting source identity to the run. If an oracle is configured, its baseline is captured from the source. It also pins the initial target revision. This stage does not ask an agent to migrate code.

## Stage 1 — Proposal

```text
Source knowledge + policy
          |
          v
   Architect proposes
  units, tasks, mappings,
  contracts, obligations
          |
          v
 Runtime validates coverage,
 ownership, dependencies,
 scopes and contracts
       /       \
 invalid       valid
   |             |
 feedback       plan
 to architect
```

The architect proposes how the target is organized. Runtime validation checks that every selected source file is owned, mappings stay within task scopes, dependencies are valid, and obligations and contracts are accounted for. The accepted proposal is not yet a runnable schedule; the runtime derives that in Stage 2.

## Stage 2 — Scaffold and freeze

```text
Validated proposal
       |
       +--> Split large tasks; optionally coalesce small serial tasks
       +--> Derive task ranges, scopes and dependency graph
       +--> Select serial or wide mode for each unit
       |
       +--> Language pack generates scaffold and copies deliverable assets
       |
       v
 Scaffold checks pass --> frozen plan --> skeleton
```

The language pack generates the target scaffold. The runtime decomposes work using indexed source ranges, then freezes the plan so later execution follows validated ownership and dependencies. Scaffold verification requires the configured build checks; full implementation tests come later.

By default, a unit is eligible for wide mode when its task graph has effective parallel width of at least 3 and at least 10,000 estimated lines, and no task writes a shared path. Otherwise it is serial. These thresholds are configurable.

## Stage 3 — Units

Units have dependencies. Independent units can prepare concurrently, but their publication is ordered. Each publication is composed onto the current integrated revision and rechecked.

```text
Unit dependency DAG:

       core
      /    \
   parser  runtime       <- may prepare concurrently
      \    /
   application

Publication advances in a deterministic order after dependencies are ready.
```

Within a unit, the frozen mode controls task execution:

```text
Serial unit                              Wide unit
------------                             ----------
Accepted prerequisites                  Accepted prerequisites
          |                                        |
 Task A -> verify -> accept           Shared private base (if needed)
          |                                   /     |     \
 Task B -> verify -> accept                Task A  Task B  Task C
          |                                   \     |     /
 Integrate and audit complete unit         Compose contributions
          |                                        |
 Recheck and publish                      Integrate and audit complete unit
                                                   |
                                           Recheck and publish
```

Serial tasks build on a private revision advanced one accepted task at a time. Wide tasks produce isolated contributions; task dependencies determine which contributions are inputs to later tasks. Their combined integration is verified before publication, so passing individual tasks alone is not enough.

`wiring` is a temporary verification override, not deliverable content. Keep its text distinct from the intended final content: publication rejects a delivered file whose bytes equal its wiring value.

If implementation reveals a needed upstream API change, the integrator coordinates it within the declared dependency and evolution limits. Affected units are rechecked before the coordinated revision is published.

## Stage 4 — Functional checks

```text
Integrated workspace
        |
        v
 Workspace checks --> Cold checks
        |                  |
        +--------+---------+
                 |
           all pass?
           /       \
         no         yes
         |           |
 authorized         oracle
 repairs             |
         |           |
 sequential admission |
 and rechecks         |
         +--> repeat -+
```

AAMF checks the combined workspace, then repeats required checks in a fresh cold environment. Depending on configuration, checks include dependency and source policy, build, public boundaries, structured tests, lint, formatting and oracle comparisons.

When findings grant explicit repair paths, resolver work can run concurrently in disjoint path groups; repair paths cannot expand the frozen scope. A gate failure that reports no repair paths authorizes a local retry inside the frozen scope. AAMF admits repairs in order and rechecks each against the current baseline. A change that introduces a new regression is not admitted. If no repair authority exists, repairs stall, or the configured convergence limit is reached, the `oracle` boundary is not accepted.

## Stage 5 — Parity and finalization

### Parity review: `verified`

```text
Passing functional revision
            |
            v
 Partition files and obligations into review shards
            |
            v
       Independent auditors
            |
       blockers found?
        /         \
      yes          no
       |            |
 Repair, verify   Cold evidence +
 and confirm      obligation settlement
       |            |
       +-- repeat   v
                  verified
```

Auditors review assigned files and obligations, cite the relevant target evidence, and report findings. Blocking findings go through repair, verification and independent confirmation. A passing test suite is not by itself proof of behavioral equivalence: when no oracle is configured, assurance is tests-based. If unit evidence is provisional under a configured oracle, outstanding obligations require matching full behavioral evidence or an applicable explicit waiver. Settlement is per shard and obligation: when a requirement or other obligation is owned by tasks in several units, each owning unit's shard must witness it; a witness from one shard does not settle the rest.

### Finalization: `final`

```text
verified revision
       |
       v
 E2E tester adds tests (private)
       |
       v
 Doc writer adds documentation (private)
       |
       v
 Cold checks + final parity audit
      /                 \
 failure                pass
   |                      |
 keep verified head      final
```

Finalization is private until its checks and audit pass. Every path declared in `plan.finalization.tests` and `plan.finalization.documentation` must exist in the final tree; a missing planned artifact, including a deleted plan-listed test, fails finalization. Only end-to-end tests actually retained as reproducers are pinned and protected from repair; other e2e-authored tests can be repaired. A repair that targets or replaces a pinned reproducer is a failed attempt, not an unrecoverable error. If finalization fails, the verified revision remains the accepted boundary.

## What persists, and what gets delivered

```text
Disposable agent / verification workspaces
                    |
            candidate content
               /          \
              v            v
        Git revisions    SQLite ledger
        stores trees     stores attempts,
                         evidence, decisions
               \          /
                acceptance checks
                       |
                       v
              accepted boundary
                       |
                 explicit export
                       |
                 Git branch or tag
```

Git retains immutable content; the SQLite ledger records attempts, evidence, decisions and accepted boundaries. Acceptance checks bind work to its generation, base revision, dependencies and evidence. A candidate or private edit is not accepted merely because it exists in Git.

`resume`, `retry`, `rewind` and `adopt` operate on recorded migration state. Export is a separate operation: choose a source such as `head`, `safe:<name>` or `unit:<id>`, then explicitly name the destination Git ref.

See the [operator guide](../README.md#operate-and-recover) for lifecycle commands and recovery procedures.

## Seeing the flow in the visualizer

`aamf visualize` draws every stage of this flow from the ledger. The mapping is exact: nothing is inferred.

| Stage | Graph groups | Nodes |
| --- | --- | --- |
| 0–2 Setup | One group, `setup`, which leads to every unit with no prerequisite unit | A `source`, `proposal` and `scaffold` node, one per decision (`init`, `plan`, `skeleton`), chained in that order. A rejected proposal that is tried again adds to the proposal's `↻` count. Indexing and baseline capture run before any attempt and record no time, so they have no node; the source node lists the indexed sources. |
| 3 Units | One group per unit | A node per planned task, then the unit's `integrate` and `publish` steps. Edges follow the plan's task dependencies. |
| 4 Functional checks | One group, `stage:4` | A `check` per oracle attempt, a `resolve` per repair package, and an `admit` per progress attempt, chained check → resolve → admit → next check |
| 5 Parity and finalization | One group, `stage:5` | A `round` hub per audit round fanning out to a shard node per auditor, then `verified`, the final tests and docs, and `final`. Each parity pass shows its discovery round, which is pending until its shards are recorded, and the pass's `repair` once that round records a blocking finding. Steps are chained in their fixed order. |

A failed attempt that is tried again adds a `↻` count to its node, and each repair package a `⑂` count. Edges come from the plan's dependencies and from the fixed order of the steps. Once the latest session exhausts a stage's convergence budget or a decision's attempts, the step it could not run is labelled `budget exhausted` and the stage shows `exhausted`. Stage 1 proposal attempts (`plan`), decision attempts (`skeleton`, Stage 3 `inputs`, `task`, `integrate`, `api`, `replan`, `sync` and `publish` decisions, and `final:e2e-tester` and `final:doc-writer`), and the convergence budgets (`oracle`, `parity`, `verified` and `final`) reset for a later session (including `maxAuditRounds` and blocker-stall counters) while preserving prior attempts and spend history. Cadre's concurrency width and which repair packages ran in parallel are not recorded, so the graph shows neither.

The layout draws the transitive reduction: an edge that a longer path already implies is left out, because it adds a long route without adding reachability. An edge that closes a cycle is always drawn. Steps or groups with the same drawn prerequisites and dependents are siblings; a run of them wider than a fixed width is packed into a dashed **N siblings** grid block, which is laid out as one box joined by one edge to each prerequisite and each dependent. Being siblings says nothing about whether they ran at the same time.

Groups and stages are laid out left to right, and the steps inside a group top to bottom. Below half scale, nodes show only their titles, enlarged in powers of two so they stay legible; at the farthest zoom, edges inside a group are drawn only when they are on the selected chain.

Selecting a node or group highlights its dependency chain, followed transitively in both directions. Within the selection's own group, the chain follows that group's edges. A group edge makes every step of the later group wait for the whole earlier group, so beyond its own group, each unit or stage on the chain is highlighted as a whole rather than step by step. Everything off the chain fades.

The timeline starts with a **Sessions** lane: one row per session of the run, from its start to its end, colored by how it ended. A session that a later session found open has no recorded end; its bar runs to its last attempt. A session that started a generation by a `rewind`, `retry` or adoption is marked, and its row names that generation, the boundary it returned to, and the units and tasks it kept. The header's generation links to that session.
