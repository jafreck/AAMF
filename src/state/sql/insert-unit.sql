INSERT INTO units(
  id, stage, root, package_name, contract, sources_json, ranges_json, source_lines,
  status, base_commit, branch_commit, branch_tree, merged_commit,
  needs_reverify, repair_attempts, review_rounds, order_index, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
