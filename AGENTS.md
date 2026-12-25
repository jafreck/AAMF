# AAMF contributor rules

- Keep changes scoped. Do not write documentation, source comments (including JSDoc), or slow tests. Use clear names, types, and structure.
- Do not add compatibility shims, speculative abstractions, unchecked casts, silent catches, or lint suppressions. Fix the contract or shared mechanism, not the fixture.
- Keep orchestration deterministic. Cadre owns scheduling, subprocesses, worktrees, and cancellation; Lore owns structural indexing and queries. Delegate model reasoning to registered agent roles.
- Use typed capabilities, Language Packs, or explicit configuration instead of branching on repository, fixture, language, toolchain, model, or provider identity. Keep all language-specific scaffolding, manifests, reporters, checks, offline/cache env, and indexing hooks inside `src/languages/packs/`.
- Prefer live standard tools and compiler/linter config over regexes or hand-rolled syntax checks. Drop checks that cannot be made deterministically.
- Use typed state operations and bind SQL values. Keep inline SQL to at most 240 characters and four lines. Put longer statements in separate `.sql` files under `src/state/sql/` or `tests/sql/`; do not split them to evade the limit. Keep all visualizer reads behind `src/state/read-model.ts` with queries in `src/state/sql/read-model/`. `npm run sql` generates named exports from unique kebab-case filenames.
- Test suite boundaries are enforced by folder:
  - `tests/unit/` (`npm run test:unit`): single class/function/module tests with in-memory fakes only; no `child_process`, network, `src/run.ts`, or imports from other suites.
  - `tests/fake-integration/` (`npm run test:fake-integration`): end-to-end migrations with inline fake agents or recorded suites under `tests/fake-integration/recordings/`; strict `promptHash` matching is the default, `"matching": "semantic"` is opt-in per `suite.json`. No live providers or network.
  - `tests/system/` (`npm run test:system`): non-migration tests that exercise real OS subprocesses, Git, on-disk SQLite, sandboxes, or sockets.
  - `tests/scale/` (`npm run test:scale`): scale and round-count tests.
  - `tests/live-agent/` (`npm run test:live-agent`): opt-in `FakeIntegration` scenarios with selected invocation(s) routed to a real agent launch; always guarded by `liveModeBlocked(process.env)` and never run in CI.
  - `tests/shared/`: shared test doubles and helpers.
- Do not add sleeps, network calls, browser launches, or focused or disabled tests.
- Run `npm run lint` and targeted tests. `npm run lint:changes` defaults to comparing against HEAD; set `AAMF_LINT_BASE` to the branch base to check committed changes.
