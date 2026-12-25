# Recorded FakeIntegration Suites

Each subdirectory under `tests/fake-integration/recordings/` is a self-contained suite captured from a live migration or authored explicitly:

```text
<suite-name>/
  suite.json
  steps/
    001-architect-proposal.json
    002-implementer-task.json
```

`suite.json` defaults to `"matching": "semantic"`, matching by `role`, `job`, `stage`, `scope`, and sequence order so prompt wording edits do not invalidate behavioral migration suites. Set `"matching": "promptHash"` when a suite intentionally verifies exact rendered prompt hashes.

Load a suite in a FakeIntegration test with `loadRecordingSuite(dir)`, or write one with `writeRecordingSuite(dir, manifest, steps)`.
