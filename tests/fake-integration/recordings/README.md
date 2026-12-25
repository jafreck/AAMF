# Recorded FakeIntegration Suites

Each subdirectory under `tests/fake-integration/recordings/` is a self-contained suite captured from a live migration or authored explicitly:

```text
<suite-name>/
  suite.json
  steps/
    001-architect-proposal.json
    002-implementer-serial.json
```

`suite.json` defaults to `"matching": "promptHash"` so any change to rendered prompt text fails until the suite is updated or re-recorded. Set `"matching": "semantic"` only when a suite intentionally opts in to matching by `role`, `job`, `stage`, `scope`, and sequence order.

Load a suite in a FakeIntegration test with `loadRecordingSuite(dir)`, or write one with `writeRecordingSuite(dir, manifest, steps)`.
