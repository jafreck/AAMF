# Planning and Decomposition (Stages 0–2)

Stages 0 through 2 establish an immutable source identity, derive validated Unit and Task DAGs from structural SCIP facts, and produce a compiling target scaffold before any unit implementation begins.

## Stage 0 — Source Binding & Lore SCIP Indexing (`init`)

```mermaid
flowchart TD
  Start["Configured source path, globs, assets & language packs"] --> Select["Walk & validate regular files + entry points"]
  Select --> Snap["Copy immutable read-only source snapshot & compute SHA-256 digests"]
  Snap --> Lore["Build or reuse Lore SCIP database (lore.db)"]
  Lore --> Extract["Extract top-level declarations, call/type seams, modules, cycles & line counts"]
  Extract --> Baseline{"Oracle configured?"}
  Baseline -->|"Yes"| Capture["Capture immutable oracle baseline on disposable source copy"]
  Baseline -->|"No"| Pin["Pin initial target Git revision"]
  Capture --> Pin
  Pin --> Record["Record source binding + init checkpoint"]
```

- **Deterministic source identity**: AAMF hashes the selected file list, file contents, executable modes, build profiles, deliverable assets, indexer config, and SCIP structure into a canonical `manifest` and `fingerprint`. On `resume`, `reuseSource` validates the existing `lore.db` against this manifest so Stage 0 does not re-index unchanged sources.
- **Lore MCP retrieval**: During later stages, agents receive `lore_snippet` retrieval access against the read-only `lore.db` alongside pre-sliced source snippets for their assigned ranges.

## Stage 1 — Structural Proposal & DAG Validation (`plan`)

```mermaid
flowchart TD
  Overview["Source overview (files, declarations, seams, modules, cycles) + spec policy"] --> Planner["planner.proposal (read-only)"]
  Planner --> Validate["validatePlan (src/knowledge/plan.ts)"]
  Validate -->|"Invalid (SemanticCorrection)"| Retry{"Attempts remaining?"}
  Retry -->|"Yes (feedback + previous proposal)"| Planner
  Retry -->|"No"| Fail["Fail planning"]
  Validate -->|"Valid"| Decompose["Split oversized tasks & coalesce small connected tasks"]
  Decompose --> Record["Record proposal revision + plan checkpoint"]
```

### Ownership & Coverage Rules

Every selected source file must be accounted for with zero gaps and zero overlapping ownership:

| Mechanism | When Used | Validation Invariant |
| --- | --- | --- |
| `fileMappings` | Whole-file 1:1 port into a unit | Mapped target path must lie inside the owning task's `paths`; unit owns the entire file. |
| `unit.symbolOwnership` | Splitting one source file across multiple units | Either disjoint top-level SCIP `symbols` + a single `includeRemainder` owner across units, or disjoint explicit line `ranges` covering lines `1..N`. |
| `retiredSources` | Language/runtime-specific code intentionally omitted (no dead shims) | Whole file `{ path, reason }` or single SCIP symbol `{ path, symbolId, reason }`. Cannot retire configured entry-point files or retire every symbol in a file individually. Automatically attaches review obligations. |
| `seamBreaks` | Replacing a source cross-file seam with a target-native design | Names `{ from, to, obligation, seams[] }` matching real Lore seam IDs; `obligation` must be assigned to the consuming unit. |

### Automatic Dependency Derivation & Task Decomposition

```mermaid
flowchart LR
  Seams["Lore call & type seams"] --> Check{"Named in seamBreaks?"}
  Check -->|"Yes"| Ob["Tracked via consumer obligation"]
  Check -->|"No"| Edge["Add consumer -> provider edge in unit.dependsOn"]
  Edge --> DAGCheck["Verify acyclic Unit DAG & intra-unit Task DAGs"]
  DAGCheck --> Split["Split tasks > maxLinesPerTask at declaration boundaries"]
  Split --> Coalesce["Coalesce connected small tasks (when coalesceSmallTasks = true)"]
  Coalesce --> Frozen["Validated Unit DAG + Task DAG"]
```

- **Seam-derived unit edges**: Any cross-unit SCIP call or type reference not listed in `seamBreaks` automatically becomes a `dependsOn` edge on the consuming unit. An inverted dependency without a `seamBreak` fails validation with the exact seam ID and source line.
- **Declaration-aware task splitting**: Tasks exceeding `pipeline.maxLinesPerTask` (default `1500`) are split along SCIP declaration start lines into ordered parts (`<taskId>.part-1`, ..., `<taskId>`), chaining parts that touch overlapping target paths.
- **Small task coalescing**: When `pipeline.coalesceSmallTasks` is enabled (default `true`), single-parent connected tasks whose combined line estimate fits within `maxLinesPerTask` are merged to reduce unnecessary agent round-trips.
- **Disjoint boundaries**: Unit roots must be strictly disjoint, and finalization paths (`plan.finalization.tests`, `plan.finalization.documentation`) plus deliverable assets must not overlap unit task paths.

## Stage 2 — Target Scaffolding (`skeleton`)

```mermaid
flowchart TD
  Approved["Proposed plan from Stage 1"] --> Assets{"Deliverable assets configured?"}
  Assets -->|"Yes"| Copy["Copy deliverable assets & mark protectedPaths"]
  Assets -->|"No"| Scaffold["implementer.scaffold (shell, workspace scope)"]
  Copy --> Scaffold
  Scaffold --> Protect["Verify protected deliverable paths unchanged"]
  Protect --> Format["Auto-format + language pack reconcile"]
  Format --> Gates["Run deterministic scaffold gates (manifest-policy + build + unitBuild)"]
  Gates -->|"Hard failure & attempts remain"| Scaffold
  Gates -->|"Pass"| Activate["Activate plan revision + record skeleton checkpoint"]
```

- **Minimal compiling target**: `implementer.scaffold` creates workspace manifests, lockfiles, and compiling unit roots matching the language pack's commands and policy constraints (`prohibitedDependencies`, `allowedDependencies`, `allowExternalDependencies`, `offlineVerify`).
- **Build-only verification**: Scaffold checks verify `manifest-policy` and configured build commands (`build` / `unitBuild`) without requiring completed implementations or passing unit tests yet.
- **Plan activation**: Passing scaffold verification marks the plan revision `active` in the `plans` table and records the `skeleton` checkpoint, unlocking Stage 3.
