SELECT name, stage, repo, commit_sha, tree_sha, unit_id, created_at
FROM checkpoints ORDER BY stage, created_at, name
