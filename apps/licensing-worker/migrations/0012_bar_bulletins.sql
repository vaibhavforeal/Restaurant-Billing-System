-- An immutable submission gets one final decision. Corrections use a new version.
CREATE TABLE bar_bulletins (
  id TEXT PRIMARY KEY,
  state_code TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  source_url TEXT NOT NULL,
  author_id TEXT NOT NULL REFERENCES staff_users(id),
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','published','rejected')),
  reviewer_id TEXT REFERENCES staff_users(id),
  decided_at INTEGER,
  reason TEXT,
  signature TEXT,
  fingerprint TEXT,
  UNIQUE(state_code, version),
  CHECK(json_extract(payload,'$.stateCode') = state_code AND json_extract(payload,'$.version') = version),
  CHECK((status = 'pending') = (reviewer_id IS NULL)),
  CHECK((status = 'published') = (signature IS NOT NULL)),
  CHECK(status <> 'published' OR author_id <> reviewer_id)
);
CREATE UNIQUE INDEX bar_one_review ON bar_bulletins(state_code) WHERE status = 'pending';
CREATE INDEX bar_distribution ON bar_bulletins(state_code, status, version DESC);

CREATE TRIGGER bar_bulletin_immutable BEFORE UPDATE ON bar_bulletins
WHEN OLD.status <> 'pending' OR NEW.status = 'pending' OR NEW.payload <> OLD.payload
  OR NEW.id <> OLD.id OR NEW.source_url <> OLD.source_url OR NEW.author_id <> OLD.author_id
  OR NEW.created_at <> OLD.created_at OR NEW.state_code <> OLD.state_code OR NEW.version <> OLD.version
BEGIN SELECT RAISE(ABORT, 'Create a new bulletin version'); END;
CREATE TRIGGER bar_bulletin_history BEFORE DELETE ON bar_bulletins
BEGIN SELECT RAISE(ABORT, 'Keep regulatory history'); END;

CREATE TRIGGER bar_bulletin_submitted AFTER INSERT ON bar_bulletins BEGIN
  INSERT INTO activity_log(at, actor_id, action, entity_type, entity_id, summary)
    VALUES(NEW.created_at, NEW.author_id, 'regulation.submitted', 'regulation', NEW.id,
      'Submitted bar bulletin ' || NEW.state_code || ' v' || NEW.version || ' for review');
END;
CREATE TRIGGER bar_bulletin_reviewed AFTER UPDATE ON bar_bulletins BEGIN
  INSERT INTO activity_log(at, actor_id, action, entity_type, entity_id, summary)
    VALUES(NEW.decided_at, NEW.reviewer_id, 'regulation.' || NEW.status, 'regulation', NEW.id,
      'Bar bulletin ' || NEW.state_code || ' v' || NEW.version || ' ' || NEW.status);
END;
