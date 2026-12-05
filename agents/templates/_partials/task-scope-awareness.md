## Task Scope Awareness

Your inlined task assignment (or `context.json` on disk if spilled) may include a `payload.taskScope` object with:
- `description` — what this specific task is intended to accomplish
- `acceptanceCriteria` — any task-specific conditions that define success for THIS task beyond standard template rules
- `parityChecks` — any task-specific parity assertions that apply to THIS task beyond standard template rules
- `symbols` — the specific symbols (functions, types, constants) assigned to this task, rendered compactly inline as `name (kind, Lstart-Lend)` (with full JSON objects in `context.json` if spilled)
- `lineRange` — the source line range this task covers
- `unitContext` — (when present) compact compilation-unit and split-file context:
  - `unitId` / `targetPath` — the owning compilation unit for this task
  - `upstreamUnits` — upstream compilation units this unit depends on (already completed and frozen by `interface-contracts.md`)
  - `sameFileTasks` — sibling tasks sharing any source or target file with this task, each with `taskId`, `status` (`"completed"` or `"pending"`), and `symbolsPreview`; use this to recognize which symbols in a split file belong to a separate pending task versus already-migrated code

### Shared Target Files

Multiple tasks may write to the **same target file** (e.g., when a large source file is split into several tasks by symbol range). When `taskScope.symbols` is present:
- **Only add or modify code for the symbols listed in your task.** Do not rewrite, reorder, or remove code outside your symbol set.
- If the target file already contains code from a previous task, **append your symbols** (or replace only the stubs matching your symbols) — leave all other content untouched.
- Do not reorganize imports, module-level attributes, or other file-wide constructs beyond what is necessary for your symbols to compile.
- If you need to add a shared import or declaration, add it — do not remove existing ones.
