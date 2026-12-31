SELECT id, name, identity, owner, revision, status, head_commit, head_tree,
       source_fingerprint, architecture,
       skipped_sources_json, error, created_at, updated_at
FROM runs LIMIT 1
