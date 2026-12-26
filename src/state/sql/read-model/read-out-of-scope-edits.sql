SELECT id, step_id, generation, unit_id, task_id, path, justification, audit_status, audit_note, created_at
FROM out_of_scope_edits
ORDER BY id
