SELECT body
FROM guidance
WHERE active = 1
  AND (
    scope = 'global'
    OR (? IS NOT NULL AND scope = 'unit' AND target_id = ?)
    OR (? IS NOT NULL AND scope = 'task' AND target_id = ?)
  )
ORDER BY id
