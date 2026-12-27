INSERT INTO attempts(
  session_id, unit_id, task_id, scope, kind, role, model, prompt_hash, base_commit, status, started_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
