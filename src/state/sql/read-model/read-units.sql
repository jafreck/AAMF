SELECT id, root, package_name, contract, status, base_commit, branch_commit, branch_tree,
       merged_commit, needs_reverify, repair_attempts, review_rounds, order_index, updated_at
FROM units ORDER BY order_index, id
