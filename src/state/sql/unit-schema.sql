CREATE TABLE unit_forks(generation INTEGER, unit TEXT, plan_revision INTEGER NOT NULL DEFAULT 1,
  plan TEXT NOT NULL REFERENCES plans, base INTEGER NOT NULL REFERENCES acceptances,
  PRIMARY KEY(generation,unit,plan_revision)) STRICT;
CREATE TABLE fork_dependencies(generation INTEGER, unit TEXT, plan_revision INTEGER NOT NULL DEFAULT 1,
  dependency TEXT, certificate INTEGER NOT NULL,
  PRIMARY KEY(generation,unit,plan_revision,dependency),
  FOREIGN KEY(generation,unit,plan_revision) REFERENCES unit_forks,
  FOREIGN KEY(certificate,dependency) REFERENCES certificates) STRICT;
CREATE TABLE api_requests(id INTEGER PRIMARY KEY, generation INTEGER NOT NULL, requester TEXT NOT NULL,
  plan_revision INTEGER NOT NULL DEFAULT 1, upstream TEXT NOT NULL, reason TEXT NOT NULL,
  origin INTEGER UNIQUE REFERENCES attempts,
  FOREIGN KEY(generation,requester,plan_revision) REFERENCES unit_forks) STRICT;
CREATE UNIQUE INDEX planned_api ON api_requests(generation,requester,plan_revision,upstream) WHERE origin IS NULL;
CREATE INDEX api_by_unit ON api_requests(generation,requester,id);
CREATE INDEX api_by_upstream ON api_requests(generation,upstream);
CREATE TABLE api_reservations(request INTEGER PRIMARY KEY REFERENCES api_requests,
  base INTEGER NOT NULL REFERENCES acceptances, certificate INTEGER NOT NULL REFERENCES acceptances) STRICT;
CREATE TABLE api_coalesced(request INTEGER PRIMARY KEY REFERENCES api_requests,
  primary_request INTEGER NOT NULL REFERENCES api_requests) STRICT;
