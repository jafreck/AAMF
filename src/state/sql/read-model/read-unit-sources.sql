SELECT id AS unit_id, sources_json, ranges_json
FROM units
WHERE sources_json != '[]'
UNION ALL
SELECT t.unit_id, t.sources_json, t.ranges_json
FROM tasks t
JOIN units u ON u.id = t.unit_id
WHERE u.sources_json = '[]'
ORDER BY unit_id
