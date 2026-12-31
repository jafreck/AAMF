SELECT id, session_id, unit_id, task_id, scope, kind, role, model, prompt_hash, base_commit, result_commit,
       status, summary, diagnostics, findings_json, checks_json,
       input_tokens, output_tokens, cache_read, cache_write, cost, duration_ms, started_at, ended_at
FROM attempts
WHERE status IN ('failed', 'paused')
ORDER BY id
