INSERT INTO units(
  id, root, package_name, contract, sources_json, source_symbols_json, source_lines, plan_state, atomic_reason,
  status, base_commit, branch_commit, branch_tree, merged_commit,
  needs_reverify, repair_attempts, review_rounds, order_index, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
