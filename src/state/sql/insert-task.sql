INSERT INTO tasks(
  id, unit_id, description, sources_json, paths_json, ranges_json, estimated_lines,
  status, base_commit, commit_sha, attempts, order_index, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
