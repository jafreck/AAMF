CREATE TABLE plan_revisions(
  revision INTEGER PRIMARY KEY,
  parent_revision INTEGER REFERENCES plan_revisions(revision),
  plan_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  trigger_unit TEXT,
  created_at INTEGER NOT NULL
);
