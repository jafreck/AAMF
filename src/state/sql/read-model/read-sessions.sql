SELECT id, started, ended, outcome, error, interrupted_at, settings, profile, planning, retry_target, retry_model, retry_guidance
FROM sessions
ORDER BY started, rowid
