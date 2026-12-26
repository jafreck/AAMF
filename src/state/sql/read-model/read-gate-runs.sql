SELECT id, step_id, scope, unit_id, gate_name, severity, passed, skipped, exit_code, duration_ms, diagnostics, waiver, findings_json, attribution_json, created_at
FROM gate_runs
ORDER BY id
