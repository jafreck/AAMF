# Durable State, Recovery & Observability

AAMF persists all migration state in a **14-table strict SQLite ledger** ([schema.sql](../src/state/sql/schema.sql), `SCHEMA_VERSION = 200`, zero triggers, zero views) paired with content-addressed Git objects pinned under `refs/aamf/runs/<runId>/pins/`.

## 14-Table Ledger Schema

```mermaid
erDiagram
  runs ||--o{ sessions : owns
  runs ||--o{ plans : tracks
  runs ||--o{ checkpoints : records
  runs ||--o{ unit_states : tracks
  unit_states ||--o{ task_states : contains
  sessions ||--o{ steps : executes
  steps ||--o{ invocations : calls
  steps ||--o{ gate_runs : checks
  steps ||--o{ out_of_scope_edits : justifies
  steps ||--o{ findings : reports
  steps ||--o{ checkpoints : produces
  git_objects ||--o{ checkpoints : pins
  git_objects ||--o{ steps : references
  runs ||--o{ exports : audits
```

| Table | Role |
| --- | --- |
| `runs` | Single-row run identity: `id`, canonical `config` digest, active `owner` session, current `generation`, monotonic write `revision`, `profile`, and `planning` digests. |
| `sessions` | Lifecycle log of every CLI invocation (`started`, `ended`, `outcome`, `error`, `settings`, retry overrides `retry_target`/`retry_model`/`retry_guidance`). |
| `sources` | Bound source `fingerprint`, serialized oracle `baseline`, `digest`, canonical `manifest`, and Lore SCIP `overview`. |
| `plans` | Proposed and active plan revisions per generation (`revision`, `parent_revision`, `status`, `plan_json`, `requirements_json`, `guidance_json`, `reason`, `trigger_unit`). |
| `git_objects` | All pinned `(oid, tree)` pairs retained for GC safety, integrity validation, and backup bundling. |
| `checkpoints` | Named boundaries per generation (`init`, `plan`, `skeleton`, `unit:<id>`, `sync:rN`, `oracle`, `verified`, `adopted`, `final`) chained via `parent`. |
| `unit_states` | Per-`(generation, unit_id)` execution phase, `base_oid`, `current_oid`, `merged_oid`, `needs_reverify` flag, `verify_repairs`, and `parity_rounds`. |
| `task_states` | Per-`(generation, unit_id, task_id)` status, `base_oid`, `result_oid`, and `audit_failures` count. |
| `steps` | Unified execution log covering all 17 step kinds (`init`, `plan`, `scaffold`, `implement`, `task-audit`, `task-repair`, `verify`, `verify-repair`, `parity-audit`, `parity-repair`, `merge`, `reverify`, `replan`, `finalize-test`, `finalize-docs`, `finalize-verify`, `adopt`). |
| `invocations` | Individual LLM calls linked to `step_id`: role, job, model, prompt/prefix hashes, JSON input/output, token counts, cost, and provider diagnostics. |
| `out_of_scope_edits` | Every spillover edit outside declared scope: `path`, implementer `justification` (nullable), and post-audit `audit_status` (`pending` \| `confirmed` \| `rejected`) + `audit_note`. |
| `gate_runs` | Deterministic gate executions linked to `step_id`: `scope`, `gate_name`, `severity` (`hard` \| `advisory`), `passed`, `skipped`, `exit_code`, `duration_ms`, `diagnostics`, `waiver`, structured findings, and test attribution. |
| `findings` | Unified defect & debt lifecycle (`open` -> `repaired` -> `confirmed`, or `deferred` / `waived`), carrying `repair_group`, `paths_json`, `obligations_json`, `deferred_to_stage`, and `resolved_step_id`. |
| `exports` | Audit trail of all explicit operator actions (`export`, `rewind`, `retry`, `adopt`) with ref, expected OID, boundary, and error details. |

## Unit & Task State Machines

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> tasks: Unit starts on DAG
  tasks --> verifying: All tasks done/escalated
  tasks --> paused: TaskBudgetPausedError
  verifying --> auditing: Hard gates pass
  verifying --> paused: VerificationBudgetPausedError
  auditing --> done: Parity passes & merged
  auditing --> escalated: Parity escalated & merged
  auditing --> paused: ParityBudgetPausedError
  paused --> tasks: Resume with incomplete tasks
  paused --> verifying: Resume after Phase B/C pause
```

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> running: FileLockManager granted
  running --> done: auditor.task passes & committed
  running --> paused: maxTaskAuditFailures (pause policy)
  running --> escalated: maxTaskAuditFailures (escalate policy)
  paused --> running: Resume or retry
```

## Recovery, Generations & Explicit Delivery

```mermaid
flowchart TD
  Op{"Operator Action"}
  Op -->|"resume"| Res["Same generation: skip existing checkpoints, done units, and done tasks; continue from saved unit phase"]
  Op -->|"rewind checkpoint"| Rew["generation + 1: copy plan, checkpoints up to target, and preserved units; record rewind row"]
  Op -->|"retry unit or task"| Ret["generation + 1: keep unaffected units/tasks; reset target + transitive dependents; attach --model / --guidance"]
  Op -->|"adopt patch or commit"| Ado["Verify patch with workspace + cold gates -> generation + 1 -> record adopted checkpoint"]
  Op -->|"export source --ref ..."| Exp["Compare-and-swap Git ref update (head, safe:name, unit:id); never touches checked-out branch"]
```

- **Crash & interrupt safety**: Every ledger mutation runs in an atomic SQLite transaction (`write()`) that verifies active session ownership and bumps `runs.revision`. On startup after a hard crash, `claim()` marks any still-open prior session `interrupted`, sweeps unpinned Git objects, and verifies all pinned objects in `git_objects`.
- **Budget pauses vs. escalation**: Under default `escalationPolicy: "pause"`, hitting `maxTaskAuditFailures`, `maxUnitVerifyRepairs`, or `maxUnitParityRounds` closes the session with outcome `paused` while preserving all committed tasks and the unit branch tip. Running `aamf resume` (or `aamf retry ... --guidance "..."`) continues cleanly without repeating finished work.
- **Backup & restore**: `aamf backup <dir>` bundles all pinned Git commits (`git.bundle`), copies `run.db` and `lore.db`, and writes a verified `manifest.json`. `aamf restore <dir>` validates hashes and restores the bundle and ledger into a fresh host/directory.

## Read Model & Live Observability

All visualizer, inspection, and report reads go strictly through [read-model.ts](../src/state/read-model.ts) backed by 16 declarative SQL queries in `src/state/sql/read-model/` (bundled via `npm run sql` into `src/state/sql.generated.ts`):

```mermaid
flowchart LR
  DB["run.db (14 strict tables)"] --> SQL["src/state/sql/read-model/*.sql (16 queries)"]
  SQL --> RM["src/state/read-model.ts (openRunReader / queryRun / readFacts / readReportFacts)"]
  Live["Live session heartbeat (live.ts)"] --> Proj["src/observability/projection.ts"]
  RM --> Proj
  RM --> Rep["src/reporting/index.ts (aamf report / session JSON + Markdown)"]
  Proj --> Inspect["aamf inspect (--view overview|units|tasks|obligations|safe-points|cost|failures|diagnostics|invocation)"]
  Proj --> Viz["aamf visualize (HTTP + SSE live DAG, timeline, gate/finding/spillover inspector)"]
```

- `runs.revision` acts as an O(1) change marker (`read-unchanged.sql`), so `aamf visualize` SSE polling skips full projection whenever no writes have occurred.
- The inspector exposes per-step invocations, token/cost usage by model and session, `hard` vs `advisory` gate diagnostics, finding `repairGroup` clusters, and every `out_of_scope_edits` justification with its auditor `spilloverReview` status.
