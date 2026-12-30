SELECT count(*)::int AS total_rows, sum(length(payload))::bigint AS total_payload_bytes, md5(string_agg(id::text || ':' || code || ':' || code_hash || ':' || md5(payload), ',' ORDER BY id)) AS table_digest FROM pgdata_items;
SET enable_seqscan = off;
SELECT count(*)::int AS btree_hits FROM pgdata_items WHERE code = 'beta-v2';
SELECT count(*)::int AS hash_hits FROM pgdata_items WHERE code_hash = 'hash-gamma-post-ckpt';
SELECT count(*)::int AS gin_hits FROM pgdata_items WHERE tags @> ARRAY['toast'];
SELECT count(*)::int AS gist_hits FROM pgdata_items WHERE loc <@ box(point(0.0, 0.0), point(12.0, 12.0));
SELECT count(*)::int AS spgist_hits FROM pgdata_items WHERE loc2 <@ box(point(0.0, 0.0), point(12.0, 12.0));
SELECT count(*)::int AS brin_hits FROM pgdata_items WHERE brin_key >= 300;
SELECT pg_control_version, catalog_version_no FROM pg_control_system();
