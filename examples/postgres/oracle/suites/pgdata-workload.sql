DROP TABLE IF EXISTS pgdata_items;
DROP SEQUENCE IF EXISTS pgdata_seq;
CREATE SEQUENCE pgdata_seq START 100;
CREATE TABLE pgdata_items (
  id INT PRIMARY KEY,
  seq_no BIGINT NOT NULL DEFAULT nextval('pgdata_seq'),
  code TEXT NOT NULL,
  payload TEXT NOT NULL,
  tags TEXT[] NOT NULL,
  loc POINT NOT NULL
);
CREATE INDEX pgdata_items_code_idx ON pgdata_items (code);
CREATE INDEX pgdata_items_hash_idx ON pgdata_items USING hash (code);
CREATE INDEX pgdata_items_tags_gin ON pgdata_items USING gin (tags);
CREATE INDEX pgdata_items_loc_gist ON pgdata_items USING gist (loc);
CREATE INDEX pgdata_items_id_brin ON pgdata_items USING brin (id);
INSERT INTO pgdata_items (id, code, payload, tags, loc) VALUES
  (1, 'alpha', repeat('A', 4096), ARRAY['core', 'toast'], point(1.0, 2.0)),
  (2, 'beta', repeat('B', 6000), ARRAY['core', 'index'], point(3.0, 4.0)),
  (3, 'gamma', 'short-value', ARRAY['wal', 'durable'], point(5.0, 6.0));
BEGIN;
INSERT INTO pgdata_items (id, code, payload, tags, loc) VALUES
  (4, 'delta', repeat('D', 5000), ARRAY['subxact', 'toast'], point(7.0, 8.0));
SAVEPOINT sp_discard;
INSERT INTO pgdata_items (id, code, payload, tags, loc) VALUES
  (99, 'rolled-back', 'never-persisted', ARRAY['aborted'], point(9.0, 9.0));
ROLLBACK TO SAVEPOINT sp_discard;
COMMIT;
UPDATE pgdata_items SET code = 'beta-v2' WHERE id = 2;
VACUUM pgdata_items;
CHECKPOINT;
INSERT INTO pgdata_items (id, code, payload, tags, loc) VALUES
  (5, 'epsilon-post-ckpt', repeat('E', 4500), ARRAY['post-ckpt', 'wal'], point(10.0, 11.0));
UPDATE pgdata_items SET code = 'gamma-post-ckpt' WHERE id = 3;
