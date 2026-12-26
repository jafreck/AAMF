UPDATE invocations
SET ended_at=?, input_tokens=?, output_tokens=?, cache_read=?, cache_write=?,
    cost=?, error=?, usage_json=?, diagnostics_json=?
WHERE id=? AND step_id=? AND ended_at IS NULL
