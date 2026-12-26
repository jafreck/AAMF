SELECT id, generation, session, stage, unit_id, task_id, kind, name, attempt_no, base_oid, result_oid, outcome, summary, error, started_at, ended_at
FROM steps
ORDER BY id
