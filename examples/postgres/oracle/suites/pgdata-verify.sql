SELECT id, seq_no, code, length(payload) AS payload_len, md5(payload) AS payload_md5, tags, loc::text AS loc_txt FROM pgdata_items ORDER BY id;
SELECT count(*)::int AS gin_hits FROM pgdata_items WHERE tags @> ARRAY['toast'];
SELECT count(*)::int AS btree_hits FROM pgdata_items WHERE code = 'beta-v2';
SELECT pg_control_version, catalog_version_no FROM pg_control_system();
