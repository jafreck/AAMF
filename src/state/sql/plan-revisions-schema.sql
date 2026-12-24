CREATE TABLE plan_revisions(
  revision INTEGER PRIMARY KEY,
  generation INTEGER NOT NULL,
  plan_id TEXT NOT NULL,
  parent_revision INTEGER REFERENCES plan_revisions(revision),
  plan_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  trigger_unit TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX plan_revisions_scope ON plan_revisions(generation, plan_id, revision);
