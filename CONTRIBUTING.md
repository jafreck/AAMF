# Contributing to Rewrite Almost Anything

Thank you for your interest in contributing to Rewrite Almost Anything (RAA).

## Prerequisites

- **Node.js** `>= 26` (see [.nvmrc](.nvmrc))
- **Git** `>= 2.38`
- **OS confinement** (`sandbox-exec` on macOS, `bubblewrap` on Linux) for system tests

## Local Setup

```bash
npm ci
npm run build
```

## Development Workflow

Before opening a pull request, run the linter and relevant test suites:

```bash
npm run lint           # Typecheck (app, tests, client) + oxlint + AST change-lint
npm test               # Unit + fake-integration tests (fast, in-memory)
npm run test:system    # Real Git, OS sandbox, HTTP/SSE server, and CLI tests
```

To check only your changes against a base commit with the AST change linter:

```bash
RAA_LINT_BASE=origin/main npm run lint:changes
```

## Contributor Standards

See [AGENTS.md](AGENTS.md) for architecture boundaries, SQLite ledger conventions, language adapter rules, and test suite boundaries enforced by CI.

## Pull Requests

- Keep pull requests focused and scoped to a single change.
- Include targeted tests covering new behavior or bug fixes.
- Ensure `npm run lint` and `npm test` pass cleanly.
