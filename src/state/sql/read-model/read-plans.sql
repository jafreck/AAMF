SELECT revision, generation, plan_id, parent_revision, status, plan_json, requirements_json, guidance_json, reason, trigger_unit, created_at
FROM plans
ORDER BY revision
