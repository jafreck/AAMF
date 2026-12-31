SELECT status, COUNT(*) AS count
FROM units
GROUP BY status
