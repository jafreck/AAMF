CREATE TABLE convergence_rounds(
  id INTEGER PRIMARY KEY, generation INTEGER NOT NULL, session TEXT NOT NULL REFERENCES sessions,
  boundary TEXT NOT NULL CHECK(boundary IN ('oracle','verified','final')),
  base INTEGER NOT NULL REFERENCES acceptances, pass INTEGER NOT NULL,
  subject TEXT NOT NULL REFERENCES objects, manifest TEXT NOT NULL, fingerprint TEXT NOT NULL,
  UNIQUE(generation,boundary,base,pass,subject,manifest)
) STRICT;
CREATE INDEX convergence_by_session ON convergence_rounds(session,boundary,id);
CREATE TABLE workspace_failures(
  round INTEGER PRIMARY KEY REFERENCES convergence_rounds,
  verification INTEGER NOT NULL UNIQUE REFERENCES verifications, signature TEXT NOT NULL,
  conclusion TEXT CHECK(conclusion IN ('edited','expanded','stalled','blocked'))
) STRICT;
CREATE TABLE workspace_packages(
  round INTEGER REFERENCES workspace_failures, ordinal INTEGER, assignment INTEGER NOT NULL UNIQUE REFERENCES repair_packages,
  PRIMARY KEY(round,ordinal)
) STRICT;
CREATE TABLE workspace_admissions(
  attempt INTEGER PRIMARY KEY REFERENCES candidates, assignment INTEGER NOT NULL REFERENCES workspace_packages(assignment),
  verification INTEGER NOT NULL UNIQUE REFERENCES verifications, admitted INTEGER NOT NULL CHECK(admitted IN (0,1))
) STRICT;
CREATE TABLE shard_reviews(
  round INTEGER REFERENCES convergence_rounds, shard TEXT, assignment INTEGER NOT NULL UNIQUE REFERENCES assignments,
  blockers INTEGER NOT NULL CHECK(blockers>=0), PRIMARY KEY(round,shard)
) STRICT;
CREATE TABLE shard_uses(
  round INTEGER REFERENCES convergence_rounds, shard TEXT, assignment INTEGER NOT NULL REFERENCES shard_reviews(assignment),
  PRIMARY KEY(round,shard)
) STRICT;
CREATE TABLE shard_settlements(
  attempt INTEGER REFERENCES candidates, round INTEGER NOT NULL, obligation TEXT, shard TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('provisional','routed','review')),
  status TEXT NOT NULL CHECK(status IN ('open','waived','satisfied')), waiver TEXT,
  PRIMARY KEY(attempt,obligation,shard), FOREIGN KEY(round,shard) REFERENCES shard_uses
) STRICT;
CREATE TABLE convergence_limits(
  session TEXT REFERENCES sessions, boundary TEXT, reason TEXT NOT NULL, subject INTEGER NOT NULL REFERENCES acceptances,
  PRIMARY KEY(session,boundary)
) STRICT;
