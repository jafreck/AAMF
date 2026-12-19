# AAMF contributor rules

- Keep changes scoped. Do not write documentation, source comments (including JSDoc), or slow tests. Use clear names, types, and structure.
- Do not add compatibility shims, speculative abstractions, unchecked casts, silent catches, or lint suppressions. Fix the contract or shared mechanism, not the fixture.
- Keep orchestration deterministic. Cadre owns scheduling, subprocesses, worktrees, and cancellation; Lore owns structural indexing and queries. Delegate model reasoning to registered agent roles.
- Use typed capabilities, Language Packs, or explicit configuration instead of branching on repository, fixture, language, toolchain, model, or provider identity.
- Use typed state operations and bind SQL values. Keep inline SQL to at most 240 characters and four lines. Move longer statements into a module that only exports SQL constants; do not split them to evade the limit. Keep visualizer SQL in the state read-model API, with SQL constants in `src/state/read-model-queries.ts`.
- Add only fast behavioral tests for changed behavior. Prefer in-memory fakes, fake clocks, and explicit synchronization. Do not add sleeps, network calls, native subprocesses, browser launches, timeout overrides, or focused or disabled tests.
- Run `npm run lint` and targeted tests. `npm run lint:changes` defaults to comparing against HEAD; set `AAMF_LINT_BASE` to the branch base to check committed changes.
