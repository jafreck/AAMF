CREATE TABLE repair_seeds(work TEXT PRIMARY KEY REFERENCES work, attempt INTEGER NOT NULL REFERENCES attempts,
  definition TEXT NOT NULL CHECK(json_valid(definition))) STRICT;
CREATE TABLE repair_manifest(attempt INTEGER REFERENCES attempts, ordinal INTEGER, base TEXT NOT NULL REFERENCES objects,
  definition TEXT NOT NULL, assignment INTEGER REFERENCES repair_packages, PRIMARY KEY(attempt,ordinal)) STRICT;
CREATE TABLE repair_scopes(assignment INTEGER REFERENCES repair_packages, finding INTEGER REFERENCES findings,
  paths TEXT NOT NULL, reason TEXT NOT NULL, approved INTEGER NOT NULL, PRIMARY KEY(assignment,finding)) STRICT;
CREATE TABLE repair_inputs(attempt INTEGER REFERENCES attempts, assignment INTEGER REFERENCES repair_packages,
  PRIMARY KEY(attempt,assignment)) STRICT;
CREATE TABLE repair_probes(id INTEGER PRIMARY KEY, attempt INTEGER NOT NULL REFERENCES attempts, kind TEXT NOT NULL,
  subject TEXT NOT NULL REFERENCES objects, profile TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, gates TEXT) STRICT;
CREATE TABLE repair_rebuilds(attempt INTEGER PRIMARY KEY REFERENCES attempts, subject TEXT NOT NULL REFERENCES objects) STRICT;
CREATE TABLE repair_exclusions(attempt INTEGER REFERENCES repair_rebuilds, assignment INTEGER REFERENCES repair_packages,
  PRIMARY KEY(attempt,assignment)) STRICT;
CREATE TABLE repair_recurrences(assignment INTEGER, finding INTEGER, PRIMARY KEY(assignment,finding),
  FOREIGN KEY(assignment,finding) REFERENCES package_findings) STRICT;
CREATE TABLE repair_retentions(attempt INTEGER PRIMARY KEY REFERENCES candidates, retained INTEGER NOT NULL,
  checks TEXT NOT NULL CHECK(json_valid(checks))) STRICT;
CREATE TABLE repair_proof_inputs(attempt INTEGER REFERENCES candidates, verification INTEGER REFERENCES verifications,
  PRIMARY KEY(attempt,verification)) STRICT;
CREATE VIEW applicable_verifications AS SELECT v.*,v.attempt consumer FROM verifications v
  UNION ALL SELECT v.*,i.attempt consumer FROM repair_proof_inputs i JOIN verifications v ON v.id=i.verification
  JOIN candidates t ON t.attempt=i.attempt JOIN candidates p ON t.prior=p.attempt AND t.oid=p.oid AND t.wired=p.wired
  JOIN candidates o ON o.attempt=v.attempt AND o.oid=t.oid AND o.wired=t.wired
  JOIN attempts a ON a.id=t.attempt JOIN attempts b ON b.id=o.attempt AND b.work=a.work
  JOIN work w ON w.id=a.work AND w.profile=v.profile JOIN objects pure ON pure.oid=t.oid AND pure.tree=v.subject
  JOIN objects actual ON actual.oid=t.wired AND actual.tree=v.actual JOIN repair_retentions r ON r.attempt=p.attempt
  WHERE v.kind NOT IN ('cold','audit') AND v.audit IS NULL AND v.ended IS NOT NULL
    AND (v.attempt=p.attempt OR EXISTS(SELECT 1 FROM repair_proof_inputs j WHERE j.attempt=p.attempt AND j.verification=v.id))
    AND NOT EXISTS(SELECT 1 FROM verifications newer WHERE newer.kind=v.kind
      AND newer.attempt IN (p.attempt,v.attempt,t.attempt) AND newer.id>v.id);
CREATE TABLE repair_causes(attempt INTEGER REFERENCES repair_retentions, finding INTEGER REFERENCES findings,
  assignment INTEGER NOT NULL, path TEXT, preimage TEXT, postimage TEXT,
  PRIMARY KEY(attempt,finding,path), FOREIGN KEY(assignment,finding) REFERENCES package_findings,
  FOREIGN KEY(attempt,assignment) REFERENCES repair_inputs, CHECK(preimage IS NOT postimage)) STRICT;
CREATE TABLE audit_files(verification INTEGER REFERENCES verifications, path TEXT, entry TEXT,
  PRIMARY KEY(verification,path)) STRICT;
CREATE TABLE limits(id INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions,
  kind TEXT NOT NULL CHECK(kind IN ('repair','convergence')), name TEXT NOT NULL,
  reason TEXT NOT NULL, remaining TEXT NOT NULL, UNIQUE(session,kind,name)) STRICT;
CREATE VIEW pending_confirmations AS SELECT DISTINCT a.work,c.attempt,c.finding,t.oid
  FROM repair_causes c JOIN attempts a ON a.id=c.attempt JOIN candidates t ON t.attempt=a.id
  JOIN work w ON w.id=a.work JOIN run r ON w.generation=r.generation
  WHERE NOT EXISTS(SELECT 1 FROM confirmations x WHERE x.finding=c.finding)
    AND a.id=(SELECT max(b.id) FROM attempts b JOIN repair_retentions h ON h.attempt=b.id WHERE b.work=a.work);
CREATE VIEW repair_dispositions AS SELECT s.attempt,p.assignment,p.base,p.authored,CASE
  WHEN EXISTS(SELECT 1 FROM repair_scopes r WHERE r.assignment=p.assignment) THEN 'scope-request'
  WHEN EXISTS(SELECT 1 FROM repair_exclusions e WHERE e.assignment=p.assignment) THEN 'excluded'
  WHEN p.outcome='no-edit' THEN 'no-edit'
  WHEN p.outcome='edited' THEN 'edited'
  WHEN t.outcome='interrupted' THEN 'cancelled'
  WHEN s.result IS NULL THEN 'unanswered'
  WHEN json_extract(s.result,'$.status')='failed' THEN 'rejected'
  ELSE 'invalid-edit' END disposition
  FROM repair_packages p JOIN assignments s ON s.id=p.assignment JOIN attempts t ON t.id=s.attempt;
