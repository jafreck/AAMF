# Ledger sample

This is the source repository used by AAMF's integration test bed. It is a
dependency-free TypeScript library for exact decimal arithmetic, currencies,
calendar periods, CSV tables, chart-of-accounts validation, double-entry
journals, classification rules and small reports.

The modules under `src/foundations` are the primitives. `src/documents` uses
them to represent and validate business records, and `src/analysis` turns those
records into rules and reports while also exposing the public package surface.

Each module has a colocated test file. The tests use only Node's built-in test
runner and assertion library.
