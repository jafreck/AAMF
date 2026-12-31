SELECT COUNT(*) AS total
FROM units
WHERE stage = 'migration'
  AND (? IS NULL OR status = ?)
