# Observability, React Flow Workbench & Reporting

All observability reads (the live React Flow workbench, CLI `inspect`, and Markdown/JSON reports) go through a single read-only projection layer (`src/state/read-model.ts` -> `src/observability/observations.ts`). Observers never acquire write locks or mutate `run.db`; optional control-plane actions in `raa ui` delegate to the CLI/backend via authenticated `POST` endpoints.

## End-to-End Observability Data Flow

```mermaid
flowchart LR
  subgraph Writer["Migration Session (Writer)"]
    RunDB[("run.db\n(SQLite WAL)")]
    SessLock["session.lock\n(advisory lock)"]
    LiveJSON["live.json\n(atomic phase & detail)"]
    LoreDB[("lore.db\n(SCIP index)")]
  end

  subgraph ReadLayer["Read-Only Layer"]
    ReadModel["src/state/read-model.ts\nqueryRun() snapshot + lock probe\nSQL in src/state/sql/read-model/"]
    Obs["RunObservations\nsnapshot() · invalidation()\ninspect(view) · report()"]
    LoreRead["readLoreCommunityGraph(lore.db)\nreadLoreCommunityDetail(lore.db)"]
  end

  RunDB --> ReadModel
  SessLock --> ReadModel
  LiveJSON --> ReadModel
  ReadModel --> Obs
  LoreDB --> LoreRead

  subgraph Consumers["Interfaces"]
    HTTP["HTTP + SSE Server\n127.0.0.1 (src/observability/server.ts)"]
    ReactApp["React 19 + React Flow Client\n(esbuild bundle, zero runtime deps)"]
    CLI["CLI: raa inspect / report"]
    SessionRpt["{stateDir}/reports/{session}.{json,md}"]
  end

  Obs --> HTTP
  LoreRead --> HTTP
  HTTP -- "SSE /api/events (500ms poll)\nGET /api/snapshot, /api/lore, /api/config" --> ReactApp
  Obs --> CLI
  Obs --> SessionRpt
```

### Live Session Detection (`src/state/live.ts`)
While a session runs, `openLiveSession()` atomically writes `<stateDir>/live.json` with the active `phase` (`starting`, `indexing`, `planning`, `scaffolding`, `executing`, `finalizing`, `recovery`, `finishing`), `detail`, `runId`, `session`, and `pid`. Observers combine `probeSessionLock()` on `session.lock` with `live.json` and `runs.owner` to distinguish an actively running process from a crashed or idle run.

## React Flow Workbench (`raa ui`)

Launch locally with:

```bash
raa ui -c migration.config.json --port 0 --open
```

Pass `--read-only` to disable control-plane mutations while keeping read-only task code diffs available, or attach an in-process read-only dashboard directly to a CLI run with `raa run --ui --open` (also supported on `resume` and `retry`).

The server binds strictly to `127.0.0.1`, validates `Host`/`Origin` headers, protects mutating `POST` routes with a per-session `x-raa-token`, and serves an `esbuild`-bundled React 19 + `@xyflow/react` + ELK client with four workspace views, a resizable Inspector side pane, a Live Workers bar, and modals for Config inspection, Task Code diffs, and Git export:

| View | Mode / Tabs | What It Shows |
|---|---|---|
| **Graph** (`FlowGraph`) | Unified stage & compound DAG | Interactive ELK left-to-right graph showing the Setup stage, collapsible unit containers with nested tasks and intra-/cross-unit edges, and the growing Finalization / Oracle stage, color-coded by status (`pending`, `running`, `verifying`, `reviewing`, `done`, `paused`, `failed`), with status filter chips, search highlighting, repair/reverify badges, controls, and minimap |
| **Index** (`LoreGraph` / `LoreCoverageView`) | `Architecture` · `Coverage` | Hierarchical Lore community dependency graph with interactive drill-down (highlighting entry points, split files, and cycles) and source-to-unit coverage audit (`all`, `unmapped`, `split`, `skipped`) |
| **Timeline** (`TimelineView`) | Zoomable DOM timeline | Multi-lane HTML/CSS Gantt timeline of every attempt (`plan`, `plan-unit`, `replan`, `scaffold`, `task`, `check`, `repair`, `review`, `conflict`, `merge`) grouped by stage/unit/task lane with live advancing progress, zoom (`0.5x`-`12x`), and click-to-inspect |
| **Ledger** (`Ledger`) | `Attempts` · `Events & Undo History` · `Guidance` | Filterable tables of all attempts (model, duration, commit, summary), recovery/checkpoint/export events (including `fromCommit`, `toCommit`, and `archiveRef`), and global/unit/task guidance entries |
| **Inspector** (`Inspector`) | Context-sensitive resizable side pane | Shows Run Overview (status, head commit, checkpoints, active guidance, last error), Setup/Finalization steps, selected Unit (contract, commits, tasks, guidance, recent attempts, retry/replan actions), selected Task (description, sources, target paths, commits, side-by-side code viewer), or selected Attempt (tokens, cost, check results, review findings, diagnostics) |

### HTTP & SSE Endpoints (`src/observability/server.ts`)

| Endpoint | Method | Purpose |
|---|---|---|
| `/` | `GET` | Server-rendered HTML shell hydrated with initial snapshot, Lore community graph, control state, and bundled React Flow app |
| `/api/snapshot` | `GET` | Full `DashboardSnapshot` JSON (run, live state, setup/finalization stages, units, tasks, guidance, attempts, checkpoints, events, cost totals) |
| `/api/lore` | `GET` | `DashboardLoreGraph` JSON from `lore.db` (supports `?parent=<communityId>` drill-down; returns `null` before indexing completes) |
| `/api/lore/community` | `GET` | Detailed files, symbols, and unit ownership for `?id=<communityId>` |
| `/api/control` | `GET` | Control-plane status and redacted config summary |
| `/api/config` | `GET` | Full redacted `migration.config.json` document (`agents.env` and indexer `env` values redacted) |
| `/api/events` | `GET` | Server-Sent Events stream (`invalidation` and `control` events) polled every `500ms` |
| `/api/attempt/:id` | `GET` | Detailed `AttemptRecord` JSON for a single attempt |
| `/api/task/:id/code`, `/api/task/:id/file` | `GET` | Task source/target file list and side-by-side file content/diff (available whenever a `codeReader` or `control` is configured, including `--read-only` and `--ui`) |
| `/api/preflight`, `/api/run`, `/api/resume`, `/api/cancel`, `/api/retry/preview`, `/api/retry`, `/api/replan`, `/api/guidance`, `/api/guidance/:id/toggle`, `/api/export` | `POST` | Token-authenticated control-plane operations (disabled in `--read-only` mode) |

## CLI Inspection & Reports

### `raa inspect [view] [id]`
Prints concise human-readable summaries in interactive terminals and JSON when `--json` is passed or stdout is non-TTY.
- With no arguments, prints the `DashboardSnapshot`.
- With a view name:
  - `units`: All `units` rows with dependencies, commits, and repair/review counters
  - `tasks`: All `tasks` rows with sources, paths, dependencies, and commit SHAs
  - `guidance`: All stored guidance entries (active and disabled)
  - `checkpoints`: All recorded stage and unit checkpoints
  - `cost`: Aggregated call count, input/output/cache tokens, and USD cost
  - `failures`: Attempts with status `failed` or `paused`
  - `events`: Audit log of sessions, checkpoints, undos, rewinds, retries, replans, guidance changes, and exports
  - `attempts`: Full attempt history
  - `attempt <id>`: Single attempt record by numeric ID

### `raa report` & Session Reports
- `raa report` prints a concise Markdown summary (run status, head commit, unit/task counts, agent calls/tokens/cost, checkpoints, and active guidance); pass `--json` for `ReportJson`.
- Every completed, paused, cancelled, or failed session automatically writes atomic `<stateDir>/reports/<session>.md` and `<stateDir>/reports/<session>.json` files.
