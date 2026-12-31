SELECT id AS unit_id, sources_json, ranges_json
FROM units
WHERE stage = 'migration'
ORDER BY order_index, id
