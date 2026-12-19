# Configuration and development

See the [quick start](../README.md#quick-start) for prerequisites and an example migration config.
The [schema](../src/configuration.ts) defines accepted fields, defaults and validation.
The [flow guide](flow.md) describes the stages and durable boundaries.

## Tests and coverage

Use Node 26+ and `npm ci`. From the repository root:

```sh
npm test                                      # fast project
npm test -- tests/migration/units.test.ts      # one fast file
npm run test:slow                             # native integrations
npm run test:slow -- tests/workspace           # native Git tests
npm run test:all                              # both projects in one run
npm run test:coverage                         # both projects, V8 thresholds
npm run lint                                  # typecheck, then type-aware oxlint
```

Match `src/<module>.ts` with `tests/<module>.test.ts`. The **fast** project runs
files in parallel forks to isolate module mocks and avoid contention between
native SQLite connections in worker threads.
Use `tests/helpers/` for shared fixtures. Scripted migrations exercise the real
scheduler and acceptance logic with per-run in-memory SQLite, memfs checkouts,
a fake Git object store and scripted dispatch and verification. The workspace
contract runs against both fake and native Git. `tests/e2e/migration.test.ts`
drives the pipeline through `final` without a model, provider CLI or indexer.

Use `tests/<module>.slow.test.ts` for behavior that needs real processes or
OS semantics. The **slow** project uses isolated parallel forks. It covers
Git objects, patches and private checkouts; WAL, locks and crash recovery;
SCIP and tool discovery; process confinement and cancellation; and CLI,
reporting and verification integrations. These need the [host prerequisites](../README.md#prerequisites)
and Python 3. `tests/e2e/` includes a native migration that uses a scripted
provider executable and checks actual Node tests, oracle evidence and export.
Neither Vitest project needs live model credentials.

CI and release run both projects. CI also checks that the combined JSON report
contains passing positive and negative evidence for each entry in
`tests/capabilities.ts`. Update those module paths and test names when moving
evidence. The standalone package, cross-language and paired CLI checks in
`tests/qualification/` have separate npm commands.

Coverage gates are **90% lines, 76% branches, 90% functions and 89% statements**,
both globally and for each subsystem listed in [vitest.config.ts](../vitest.config.ts).
The visualizer's browser client (`src/observability/client/`) and its generated
bundle are excluded from Node coverage; both projects build the bundle first
in a shared global setup. Use the combined
coverage command rather than applying these gates to one project alone.
