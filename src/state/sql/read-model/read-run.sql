SELECT id, name, identity, owner, revision, status, head_commit, head_tree,
       oracle_head_commit, oracle_head_tree, source_fingerprint, architecture,
       oracle_architecture, oracle_digest, skipped_sources_json, error, created_at, updated_at
FROM runs LIMIT 1
