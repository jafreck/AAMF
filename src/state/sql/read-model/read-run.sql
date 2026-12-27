SELECT id, name, identity, owner, revision, status, head_commit, head_tree,
       source_fingerprint, source_manifest, architecture,
       skipped_sources_json, has_oracle, review_mode, error, created_at, updated_at
FROM runs LIMIT 1
