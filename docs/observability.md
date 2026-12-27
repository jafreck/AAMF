# Observability, React Flow Dashboard & Reporting

All observability surfaces—the live React Flow dashboard, CLI `inspect`/`status`, and Markdown/JSON reports—read exclusively through a single read-only projection layer (`src/state/read-model.ts` -> `src/observability/observations.ts`). Observers never acquire write locks or mutate `run.db`.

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
    LoreRead["readLoreOverview(lore.db)"]
  end

  RunDB --> ReadModel
  SessLock --> ReadModel
  LiveJSON --> ReadModel
  ReadModel --> Obs
  LoreDB --> LoreRead

  subgraph Consumers["Interfaces"]
    HTTP["HTTP + SSE Server\n127.0.0.1 (src/observability/server.ts)"]
    ReactApp["React 19 + React Flow Client\n(esbuild bundle, zero runtime deps)"]
    CLI["CLI: aamf inspect / report"]
    SessionRpt["{stateDir}/reports/{session}.{json,md}"]
  end

  Obs --> HTTP
  LoreRead --> HTTP
  HTTP -- "SSE /api/events (500ms poll)\nGET /api/snapshot, /api/lore" --> ReactApp
  Obs --> CLI
  Obs --> SessionRpt
```

### Live Session Detection (`src/state/live.ts`)
While a session runs, `openLiveSession()` atomically writes `<stateDir>/live.json` with the active `phase` (`starting`, `indexing`, `planning`, `scaffolding`, `executing`, `finalizing`, `recovery`, `finishing`), `detail`, `runId`, `session`, and `pid`. Observers combine `probeSessionLock()` on `session.lock` with `live.json` and `runs.owner` to distinguish an actively running process from a crashed or idle run.

## React Flow Dashboard (`aamf visualize`)

Launch locally with:

```bash
aamf visualize -c migration.config.json --port 0 --open
```

The server binds strictly to `127.0.0.1` and serves an `esbuild`-bundled React 19 + `@xyflow/react` + ELK client with four workspace views and a synchronized Inspector side pane:

| View | Mode / Tabs | What It Shows |
|---|---|---|
| **Graph** (`FlowGraph`) | Unified compound graph | Interactive ELK left-to-right compound DAG of units with per-unit expand/collapse to inspect nested tasks and intra-/cross-unit edges, color-coded by status (`pending`, `running`, `verifying`, `reviewing`, `done`, `paused`, `failed`), with status filter chips, search, repair/reverify badges, controls, and minimap |
| **Lore** (`LoreGraph`) | `Modules` · `Mapping` | Source codebase module dependency graph (highlighting entry-point modules and cyclic groups) and source-file-to-target-unit ownership mapping |
| **Timeline** (`TimelineView`) | Zoomable DOM timeline | Multi-lane HTML/CSS Gantt timeline of every attempt (`plan`, `replan`, `scaffold`, `task`, `check`, `repair`, `review`, `conflict`, `merge`, `finalize`) grouped by unit/task lane with zoom (`0.5x`–`12x`) and click-to-inspect |
| **Ledger** (`Ledger`) | `Attempts` · `Events & Undo History` · `Guidance` | Filterable tables of all attempts (model, duration, commit, summary), recovery/checkpoint/export events (including `fromCommit`, `toCommit`, and `archiveRef`), and global/unit/task guidance entries |
| **Inspector** (`Inspector`) | Context-sensitive side pane | Shows Run Overview (status, head commit, checkpoints, active guidance, last error), selected Unit (contract, commits, tasks, guidance, recent attempts), selected Task (description, sources, target paths, commits), or selected Attempt (tokens, cost, check results, review findings, diagnostics) |

### HTTP & SSE Endpoints (`src/observability/server.ts`)

| Endpoint | Method | Response |
|---|---|---|
| `/` | `GET` | Server-rendered HTML shell hydrated with initial snapshot, Lore overview, and bundled React Flow app |
| `/api/snapshot` | `GET` | Full `DashboardSnapshot` JSON (run, live state, units, tasks, guidance, attempts, checkpoints, events, cost totals) |
| `/api/lore` | `GET` | `SourceOverview` JSON from `lore.db` (or `null` before indexing completes) |
| `/api/events` | `GET` | Server-Sent Events stream (`event: invalidation`) polled every `500ms`; emits only when `(availability, runId, revision, liveActive, livePhase)` changes |
| `/api/attempt/:id` | `GET` | Detailed `AttemptRecord` JSON for a single attempt |

## CLI Inspection & Reports

### `aamf inspect [view] [id]` (alias: `aamf status`)
- With no arguments, prints the full `DashboardSnapshot` JSON.
- With a view name (or `--view <name>`):
  - `overview` — JSON summary report (`ReportJson`)
  - `units` — All `units` rows with dependencies, commits, and repair/review counters
  - `tasks` — All `tasks` rows with sources, paths, dependencies, and commit SHAs
  - `guidance` — All stored guidance entries (active and disabled)
  - `checkpoints` — All recorded stage and unit checkpoints
  - `cost` — Aggregated call count, input/output/cache tokens, and USD cost
  - `failures` — Attempts with status `failed` or `paused`
  - `events` — Audit log of sessions, checkpoints, undos, rewinds, retries, replans, guidance changes, and exports
  - `attempts` — Full attempt history
  - `attempt <id>` — Single attempt record by numeric ID

### `aamf report` & Session Reports
- `aamf report` prints a concise Markdown summary (run status, head commit, unit/task counts, agent calls/tokens/cost, checkpoints, and active guidance); pass `--json` for `ReportJson`.
- Every completed, paused, cancelled, or failed session automatically writes atomic `<stateDir>/reports/<session>.md` and `<stateDir>/reports/<session>.json` files.
