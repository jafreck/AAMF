SELECT id, session_id, unit_id, task_id, scope, kind, role, model, prompt_hash,
       base_commit, result_commit, status, summary,
       input_tokens, output_tokens, cache_read, cache_write, cost, duration_ms, started_at, ended_at
FROM attempts
WHERE (? IS NULL OR unit_id = ?)
  AND (? IS NULL OR task_id = ?)
  AND (? IS NULL OR status = ?)
ORDER BY id DESC
LIMIT ? OFFSET ?
