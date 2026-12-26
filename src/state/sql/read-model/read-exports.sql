SELECT id, kind, generation, session, source, ref, expected, oid, boundary, detail_json, started_at, ended_at, error
FROM exports
ORDER BY id
