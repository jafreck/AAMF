## Lore Code-Intelligence Servers & Direct File Reads

You have access to **Lore** MCP servers (`aamf-kb` for the source codebase, and `aamf-kb-target` for the migrated target codebase once target files have been indexed) alongside direct file-read tools (`view`). Choose the most token- and turn-efficient tool for each read:

- **Assigned task files:** For files directly assigned to your task in your context (`inputFiles`, especially when a line range is provided or the file is ≤ 400 lines), read them directly with targeted `view` calls in a **single parallel turn** instead of fragmenting reads into many small `lore_snippet` calls.
- **Out-of-task symbols, call graphs, and cross-file dependencies:** Use the Lore MCP tools below (`lore_lookup`, `lore_search`, `lore_graph`, `lore_dependents`, `lore_trace`, `lore_architecture`, `lore_snippet`) instead of scanning unrelated files or running `bash` with `cat`/`grep`/`head`.

### Source KB — `aamf-kb`

Query the **source** codebase index. All tools accept either repo-relative or absolute paths. Tool names (use these exact names):

| Tool | Purpose |
|------|---------|
| `aamf-kb(lore_architecture)` | High-level codebase map: modules, hubs (highest fan-in), entry points, symbol cycles, and connected components |
| `aamf-kb(lore_search)` | Search symbols by name, camelCase/snake_case tokens, doc comments, or semantics |
| `aamf-kb(lore_lookup)` | Look up a symbol or file by name/path — returns definitions, export status, and metadata |
| `aamf-kb(lore_dependents)` | Reverse blast-radius query: callers, importers, subclasses (with `depth`/`hop` and `path` disambiguation), and type references |
| `aamf-kb(lore_graph)` | Forward/inbound call, import, inheritance, or type-dependency edges by ID or `source_name`/`target_name` with configurable `depth` |
| `aamf-kb(lore_trace)` | Trace forward or point-to-point call chains with inlined source snippets |
| `aamf-kb(lore_snippet)` | Extract exact source lines from out-of-task files by file path (repo-relative or absolute), symbol name, or `symbol_id` |
| `aamf-kb(lore_metrics)` | Rank callable symbols by cyclomatic complexity, line count, nesting depth, or parameter count |

### Target KB — `aamf-kb-target`

Query the **migrated target** codebase index (attached automatically once at least one target file has been indexed). Use it to discover how dependency symbols were ported by prior tasks and check existing target code structure.

| Tool | Purpose |
|------|---------|
| `aamf-kb-target(lore_architecture)` | Overview of migrated target modules, hubs, entry points, and dependency cycles |
| `aamf-kb-target(lore_search)` | Search the migrated codebase for symbols by name, tokens, or doc comments |
| `aamf-kb-target(lore_lookup)` | Look up a specific migrated symbol or file by name/path |
| `aamf-kb-target(lore_dependents)` | Find migrated callers, importers, subclasses, and type references for a symbol or file |
| `aamf-kb-target(lore_graph)` | Query forward/inbound dependency relationships in the migrated code by name or ID |
| `aamf-kb-target(lore_snippet)` | Extract a specific migrated code section by file path or `symbol_id` |

> **Note:** If `aamf-kb-target` is not available yet or returns empty results, read target files directly with `view`. Do not use `bash` with `cat`, `grep`, or `head` to read code.
