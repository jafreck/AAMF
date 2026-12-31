SELECT id, scope, target_id, body, active, origin, created_at
FROM guidance
WHERE active = 1
ORDER BY id
