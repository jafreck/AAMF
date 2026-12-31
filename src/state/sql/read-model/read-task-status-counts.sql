SELECT t.status, COUNT(*) AS count
FROM tasks t
JOIN units u ON u.id = t.unit_id
WHERE u.stage = 'migration'
GROUP BY t.status
