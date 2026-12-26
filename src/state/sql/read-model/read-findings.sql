SELECT id, generation, unit_id, task_id, origin_step_id, code, severity, category, repair_group, message, paths_json, obligations_json, evidence_json, test_json, status, deferred_to_stage, resolved_step_id, created_at, updated_at
FROM findings
ORDER BY id
