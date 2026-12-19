export const operatorSchema = `
CREATE TABLE retry_options(session TEXT PRIMARY KEY REFERENCES sessions, target TEXT NOT NULL, model TEXT,
  guidance TEXT NOT NULL CHECK(json_valid(guidance))) STRICT;
CREATE TABLE adoptions(id INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions, generation INTEGER NOT NULL,
  name TEXT NOT NULL UNIQUE, base INTEGER NOT NULL REFERENCES acceptances, oid TEXT NOT NULL REFERENCES objects,
  message TEXT NOT NULL, acceptance INTEGER UNIQUE REFERENCES acceptances, error TEXT,
  CHECK(acceptance IS NULL OR error IS NULL)) STRICT;
CREATE UNIQUE INDEX pending_adoption ON adoptions((1)) WHERE acceptance IS NULL AND error IS NULL;
CREATE TRIGGER settle_adoption AFTER INSERT ON acceptances
WHEN EXISTS(SELECT 1 FROM adoptions WHERE oid=NEW.oid AND acceptance IS NULL AND error IS NULL)
BEGIN
  UPDATE adoptions SET acceptance=NEW.id WHERE oid=NEW.oid AND acceptance IS NULL AND error IS NULL
    AND name=(SELECT name FROM decisions WHERE id=NEW.id);
END;
CREATE INDEX versions_by_unit ON unit_versions(unit,acceptance);
`;
