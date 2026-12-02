## Lore Code-Intelligence Servers

You have access to two **Lore** MCP servers for querying indexed codebases. **You MUST use these tools instead of `view` or `bash` for reading source and target code.** They return structured, precise results that consume far less context than raw file reads.

> **IMPORTANT:** Do NOT use `view` to read source or target files. Do NOT use `bash` with `cat`, `grep`, or `head` to read code. Use the Lore MCP tools below — they are faster, return only the relevant code, and avoid exhausting your turn budget on large file reads.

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
| `aamf-kb(lore_snippet)` | Extract exact source lines by file path (repo-relative or absolute), symbol name, or `symbol_id` |
| `aamf-kb(lore_metrics)` | Rank callable symbols by cyclomatic complexity, line count, nesting depth, or parameter count |

### Target KB — `aamf-kb-target`

Query the **migrated target** codebase index. Updated incrementally as tasks and epochs are accepted, so it reflects code migrated by prior tasks. Use it to discover how dependency symbols were ported and check existing target code structure.

| Tool | Purpose |
|------|---------|
| `aamf-kb-target(lore_architecture)` | Overview of migrated target modules, hubs, entry points, and dependency cycles |
| `aamf-kb-target(lore_search)` | Search the migrated codebase for symbols by name, tokens, or doc comments |
| `aamf-kb-target(lore_lookup)` | Look up a specific migrated symbol or file by name/path |
| `aamf-kb-target(lore_dependents)` | Find migrated callers, importers, subclasses, and type references for a symbol or file |
| `aamf-kb-target(lore_graph)` | Query forward/inbound dependency relationships in the migrated code by name or ID |
| `aamf-kb-target(lore_snippet)` | Extract a specific migrated code section by file path or `symbol_id` |

> **Note:** The target KB is only available after the first task or epoch has been accepted and indexed. If tools return empty results, the target index may not yet contain relevant code — fall back to reading target files directly with `view`.

Fall back to `view` only when: (1) Lore cannot answer the query, (2) you are reading files you are actively writing in this session, or (3) the target KB has not yet indexed the file.
