SELECT id, name, identity, owner, revision, status, head_commit, head_tree,
       source_fingerprint, source_manifest, architecture,
       skipped_sources_json, skipped_scopes_json, skipped_symbols_json, dependency_breaks_json,
       error, created_at, updated_at
FROM runs LIMIT 1
