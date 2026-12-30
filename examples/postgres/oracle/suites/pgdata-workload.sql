DROP TABLE IF EXISTS pgdata_items;
DROP SEQUENCE IF EXISTS pgdata_seq;
CREATE SEQUENCE pgdata_seq START 100;
CREATE TABLE pgdata_items (
  id INT PRIMARY KEY,
  seq_no BIGINT NOT NULL DEFAULT nextval('pgdata_seq'),
  code TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  brin_key INT NOT NULL,
  payload TEXT NOT NULL,
  tags TEXT[] NOT NULL,
  loc POINT NOT NULL,
  loc2 POINT NOT NULL
);
CREATE INDEX pgdata_items_code_idx ON pgdata_items (code);
CREATE INDEX pgdata_items_hash_idx ON pgdata_items USING hash (code_hash);
CREATE INDEX pgdata_items_tags_gin ON pgdata_items USING gin (tags);
CREATE INDEX pgdata_items_loc_gist ON pgdata_items USING gist (loc);
CREATE INDEX pgdata_items_loc2_spgist ON pgdata_items USING spgist (loc2);
CREATE INDEX pgdata_items_brin_idx ON pgdata_items USING brin (brin_key) WITH (pages_per_range = 1);
INSERT INTO pgdata_items (id, code, code_hash, brin_key, payload, tags, loc, loc2)
SELECT
  g,
  CASE
    WHEN g = 1 THEN 'alpha'
    WHEN g = 2 THEN 'beta'
    WHEN g = 3 THEN 'gamma'
    ELSE 'item-' || g::text
  END,
  CASE
    WHEN g = 3 THEN 'hash-gamma'
    ELSE 'hash-' || g::text
  END,
  g,
  CASE
    WHEN g % 20 = 0 OR g IN (1, 2) THEN repeat(chr(65 + (g % 26)), 4500)
    ELSE 'payload-' || g::text
  END,
  CASE
    WHEN g % 10 = 0 OR g = 1 THEN ARRAY['core', 'toast', 'grp-' || (g % 5)::text]
    ELSE ARRAY['wal', 'durable', 'grp-' || (g % 5)::text]
  END,
  point((g % 37)::float8, (g % 29)::float8),
  point(((g + 3) % 37)::float8, ((g + 5) % 29)::float8)
FROM generate_series(1, 360) AS g;
BEGIN;
INSERT INTO pgdata_items (id, code, code_hash, brin_key, payload, tags, loc, loc2) VALUES
  (400, 'delta', 'hash-delta', 400, repeat('D', 5000), ARRAY['subxact', 'toast'], point(7.0, 8.0), point(7.0, 8.0));
SAVEPOINT sp_discard;
INSERT INTO pgdata_items (id, code, code_hash, brin_key, payload, tags, loc, loc2) VALUES
  (999, 'rolled-back', 'hash-rolled-back', 999, 'never-persisted', ARRAY['aborted'], point(9.0, 9.0), point(9.0, 9.0));
ROLLBACK TO SAVEPOINT sp_discard;
COMMIT;
UPDATE pgdata_items SET code = 'beta-v2' WHERE id = 2;
DELETE FROM pgdata_items WHERE id BETWEEN 351 AND 360;
VACUUM pgdata_items;
CHECKPOINT;
INSERT INTO pgdata_items (id, code, code_hash, brin_key, payload, tags, loc, loc2) VALUES
  (401, 'epsilon-post-ckpt', 'hash-epsilon', 401, repeat('E', 4500), ARRAY['post-ckpt', 'wal'], point(10.0, 11.0), point(10.0, 11.0));
UPDATE pgdata_items SET code = 'gamma-post-ckpt', code_hash = 'hash-gamma-post-ckpt' WHERE id = 3;
