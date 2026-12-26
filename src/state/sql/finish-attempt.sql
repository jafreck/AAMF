UPDATE attempts
SET status = ?, result_commit = ?, summary = ?, diagnostics = ?, findings_json = ?, checks_json = ?,
    input_tokens = ?, output_tokens = ?, cache_read = ?, cache_write = ?, cost = ?, duration_ms = ?, ended_at = ?
WHERE id = ?
