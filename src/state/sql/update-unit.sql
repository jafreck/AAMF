UPDATE units
SET status = ?,
    base_commit = ?,
    branch_commit = ?,
    branch_tree = ?,
    merged_commit = ?,
    needs_reverify = ?,
    repair_attempts = ?,
    review_rounds = ?,
    updated_at = ?
WHERE id = ?
