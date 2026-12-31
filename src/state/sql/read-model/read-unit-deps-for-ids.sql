SELECT unit_id, depends_on
FROM unit_deps
WHERE unit_id IN (SELECT value FROM json_each(?))
ORDER BY unit_id, depends_on
