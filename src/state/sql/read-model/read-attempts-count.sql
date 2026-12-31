SELECT COUNT(*) AS total
FROM attempts
WHERE (? IS NULL OR unit_id = ?)
  AND (? IS NULL OR task_id = ?)
  AND (? IS NULL OR status = ?)
