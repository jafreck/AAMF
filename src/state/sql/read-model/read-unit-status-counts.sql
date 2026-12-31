SELECT status, COUNT(*) AS count
FROM units
WHERE stage = 'migration'
GROUP BY status
