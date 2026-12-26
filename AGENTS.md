# AAMF contributor rules

- Keep changes scoped. Do not write documentation, source comments (including JSDoc), or slow tests. Use clear names, types, and structure.
- Do not add compatibility shims, speculative abstractions, unchecked casts, silent catches, or lint suppressions. Fix the contract or shared mechanism, not the fixture.
- Keep orchestration deterministic. Cadre owns scheduling, subprocesses, worktrees, and cancellation; Lore owns structural indexing and queries; `FileLockManager` and `CommitQueue` own exclusive file-write locking and serialized merges across concurrent DAG work; native Git commits/refs/trailers own state and selective undo replay. Delegate model reasoning to registered agent roles (`planner`, `worker`, `reviewer`).
- Use typed capabilities, `LanguageAdapter` packs, or explicit configuration instead of branching on repository, fixture, language, toolchain, model, or provider identity. Keep all language-specific commands, manifests, lockfile reconciliation, offline/cache env, and indexing hooks inside `src/languages/packs/`.
- Prefer live standard tools and exit-code invariants over regexes or hand-rolled output parsers.
- Use typed state operations against the 9-table strict SQLite ledger (`src/state/sql/schema.sql`) and bind SQL values. Keep inline SQL to at most 240 characters and four lines. Put longer statements in separate `.sql` files under `src/state/sql/` or `tests/sql/`; do not split them to evade the limit. Keep all visualizer reads behind `src/state/read-model.ts` with queries in `src/state/sql/read-model/`. `npm run sql` generates named exports from unique kebab-case filenames.
- Test suite boundaries are enforced by folder:
  - `tests/unit/` (`npm run test:unit`): single class/function/module tests with in-memory fakes only; no `child_process`, network, `src/run.ts`, or imports from other suites.
  - `tests/fake-integration/` (`npm run test:fake-integration`): end-to-end migrations with inline fake agents and `FakeGit`. No live providers or network.
  - `tests/system/` (`npm run test:system`): non-migration tests that exercise real OS subprocesses, Git, on-disk SQLite, sandboxes, or sockets.
  - `tests/shared/`: shared test doubles and helpers.
- Test assertion and design rules:
  - Assert state through `readFacts` or `queryRun`; reserve raw `db.prepare()` for `tests/unit/state/`, `tests/system/state/`, and `tests/shared/`.
  - Assert prompts structurally (parsed sections, hashes, attachments, routing), never brittle prose checks.
  - Assert typed error classes/codes where available instead of full prose error messages.
  - Write lint and architecture rules using TypeScript AST, compiler, or linter checks rather than regexes hunting for anti-patterns in source text.
- Do not add sleeps, network calls, browser launches, or focused or disabled tests.
- Run `npm run lint` and targeted tests. `npm run lint:changes` defaults to comparing against HEAD; set `AAMF_LINT_BASE` to the branch base to check committed changes.
