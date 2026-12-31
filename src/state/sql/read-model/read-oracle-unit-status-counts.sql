SELECT status, COUNT(*) AS count
FROM units
WHERE stage = 'oracle'
GROUP BY status
