SELECT id, stage, root, package_name, contract, sources_json, ranges_json, source_lines,
       status, base_commit, branch_commit,
       merged_commit, needs_reverify, repair_attempts, review_rounds, order_index, updated_at
FROM units
WHERE stage = 'migration'
  AND (? IS NULL OR status = ?)
ORDER BY order_index, id
LIMIT ? OFFSET ?
