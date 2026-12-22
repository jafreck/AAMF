# Migration integration test bed

`npm run test:testbed` is the default zero-model-cost suite. Its scripted provider runs through the real agent protocol, validators, correction loop, stage policy, Git/SQLite state and verification commands.

## Live calls

Live calls are opt-in and require explicit confirmation:

```sh
npm run test:testbed:live -- --authorize --runtime copilot --model <model> --max-calls 2 \
  --role implementer --job serial --scope src/foundations/dates.js
```

This starts with a scripted prefix, routes only invocations matching every supplied selector through the real provider, and keeps all other invocations scripted. `--until` stops at the usual migration boundary and `--from` changes the scripted prefix boundary. The runner fails if the selector matches nothing.

Every CLI process, including schema and transport retries, consumes one unit of `--max-calls` before it can start. A call beyond the limit is refused. The runner reports routed assignments, attempted invocations, launched calls, token totals, and provider cost when available. Keep the world with `--keep`; failed runs keep it automatically.

The live runner refuses to start when `CI` is set. CI does not invoke this script; the default scripts contain no real-provider entry point.

To use the real provider for every agent invocation in the migration:

```sh
npm run test:testbed:live -- --authorize --runtime copilot --model <model> --max-calls 60 --all
```

`--from <boundary>` keeps the prefix scripted, and `--until <boundary>` stops early. `--cli <executable>` selects the provider executable. The provider CLI must already be authenticated; `--max-calls` is required in both modes.

For the DeepSeek Harness, use `--runtime deepseek --model deepseek-flash`, optionally with
`--deepseek-auth account` and `--dsh-home <path>` to select an account-backed, isolated harness home.
