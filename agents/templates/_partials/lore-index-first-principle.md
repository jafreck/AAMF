## Code-Intelligence & Direct File Reads

Choose the most token- and turn-efficient tool for each read:

- **Assigned task files:** Read files directly assigned in your context (`inputFiles`, especially when a line range is provided or the file is ≤ 400 lines) with targeted `view` calls in a **single parallel turn** instead of fragmenting reads into many small `lore_snippet` calls.
- **Out-of-task symbols & cross-file dependencies:** Use your attached Lore MCP server{{#if hasSourceKb}}{{#if hasTargetKb}}s (`aamf-kb` for source, `aamf-kb-target` for migrated target){{/if}}{{/if}}{{#if sourceKbOnly}} (`aamf-kb` for source){{/if}}{{#if targetKbOnly}} (`aamf-kb-target` for migrated target){{/if}} (`lore_lookup`, `lore_search`, `lore_dependents`, `lore_snippet`) instead of scanning unrelated files or running shell `cat`/`grep`/`head`.{{#if hasTargetKb}} If `aamf-kb-target` is unavailable or returns empty results, read target files directly with `view`.{{/if}}
