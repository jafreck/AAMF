SELECT generation, unit_id, task_id, status, base_oid, result_oid, audit_failures, updated_at
FROM task_states
ORDER BY generation, unit_id, task_id
