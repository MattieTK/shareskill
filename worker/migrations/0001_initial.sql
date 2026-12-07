-- shareskill v1 schema (docs/SPEC.md §5).
-- Conventions: all timestamps are ISO 8601 text (UTC, from Date#toISOString),
-- all ids are random text (UUIDv7), all emails are stored normalized
-- (lowercased and trimmed). D1 always enforces foreign keys.

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE CHECK (email = lower(trim(email)) AND email LIKE '%_@_%'),
  handle        TEXT NOT NULL UNIQUE CHECK (length(handle) BETWEEN 1 AND 64 AND handle NOT GLOB '*[^a-z0-9-]*'),
  display_name  TEXT,
  created_at    TEXT NOT NULL,
  last_seen_at  TEXT
);

CREATE TABLE skills (
  id               TEXT PRIMARY KEY,
  owner_id         TEXT NOT NULL REFERENCES users(id),
  name             TEXT NOT NULL,
  -- Full id = @namespace_handle/name. Stays the original owner's handle after a
  -- transfer, so ids stay stable.
  namespace_handle TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  visibility       TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'people', 'company')),
  latest_version   INTEGER,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  deleted_at       TEXT,
  UNIQUE (namespace_handle, name)
);
CREATE INDEX skills_owner_idx ON skills (owner_id) WHERE deleted_at IS NULL;
CREATE INDEX skills_company_idx ON skills (visibility, updated_at) WHERE deleted_at IS NULL;

CREATE TABLE skill_versions (
  skill_id          TEXT NOT NULL REFERENCES skills(id),
  version           INTEGER NOT NULL CHECK (version >= 1),
  sha256            TEXT NOT NULL,
  size_bytes        INTEGER NOT NULL,
  file_count        INTEGER NOT NULL,
  manifest_json     TEXT NOT NULL,  -- [{path, sha256, size, executable}]
  frontmatter_json  TEXT NOT NULL,
  r2_key            TEXT NOT NULL,
  changelog         TEXT,
  published_by      TEXT NOT NULL REFERENCES users(id),
  created_at        TEXT NOT NULL,
  PRIMARY KEY (skill_id, version)
);

-- Keyed by email, so sharing with someone who has not signed up yet needs no
-- extra resolution step. Rows survive a switch to 'private' and apply again
-- when visibility returns to 'people'.
CREATE TABLE grants (
  skill_id    TEXT NOT NULL REFERENCES skills(id),
  email       TEXT NOT NULL CHECK (email = lower(trim(email))),
  granted_by  TEXT NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL,
  PRIMARY KEY (skill_id, email)
);
CREATE INDEX grants_email_idx ON grants (email);

CREATE TABLE invites (
  email             TEXT PRIMARY KEY CHECK (email = lower(trim(email))),
  first_invited_at  TEXT NOT NULL,
  last_sent_at      TEXT NOT NULL,
  sent_count        INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE transfers (
  id          TEXT PRIMARY KEY,
  skill_id    TEXT NOT NULL REFERENCES skills(id),
  from_user   TEXT NOT NULL REFERENCES users(id),
  to_email    TEXT NOT NULL CHECK (to_email = lower(trim(to_email))),
  status      TEXT NOT NULL CHECK (status IN ('awaiting_sender', 'awaiting_recipient', 'accepted', 'declined', 'cancelled', 'expired')),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);
CREATE INDEX transfers_skill_idx ON transfers (skill_id, status);
CREATE INDEX transfers_to_email_idx ON transfers (to_email, status);
CREATE INDEX transfers_from_user_idx ON transfers (from_user, status);

CREATE TABLE installs (
  user_id       TEXT NOT NULL REFERENCES users(id),
  skill_id      TEXT NOT NULL REFERENCES skills(id),
  client        TEXT NOT NULL,
  version       INTEGER NOT NULL,
  installed_at  TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, skill_id, client)
);
CREATE INDEX installs_skill_idx ON installs (skill_id);

CREATE TABLE confirmations (
  token_hash    TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  action        TEXT NOT NULL,
  payload_json  TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  used_at       TEXT
);
CREATE INDEX confirmations_user_idx ON confirmations (user_id, created_at);

CREATE TABLE audit_log (
  id            TEXT PRIMARY KEY,
  at            TEXT NOT NULL,
  actor_id      TEXT REFERENCES users(id),
  action        TEXT NOT NULL,
  skill_id      TEXT,
  target_email  TEXT,
  detail_json   TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_log_at_idx ON audit_log (at);
CREATE INDEX audit_log_actor_idx ON audit_log (actor_id, at);
CREATE INDEX audit_log_skill_idx ON audit_log (skill_id, at);

-- Full-text search over live skills. The spec allows "an equivalent kept in sync
-- by triggers" instead of an external-content table: skills.id is TEXT, so the
-- only integer key an external-content table could use is the implicit rowid,
-- which SQLite may renumber on VACUUM or dump/restore and silently desync the
-- index. This table carries skill_id instead and is maintained by the triggers
-- below. Soft-deleted skills are removed from the index.
-- Query: SELECT s.* FROM skills_fts f JOIN skills s ON s.id = f.skill_id
--        WHERE skills_fts MATCH ? ORDER BY bm25(skills_fts) ...
CREATE VIRTUAL TABLE skills_fts USING fts5(
  skill_id UNINDEXED,
  name,
  description,
  namespace_handle,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);

CREATE TRIGGER skills_fts_after_insert AFTER INSERT ON skills
WHEN new.deleted_at IS NULL
BEGIN
  INSERT INTO skills_fts (skill_id, name, description, namespace_handle)
  VALUES (new.id, new.name, new.description, new.namespace_handle);
END;

CREATE TRIGGER skills_fts_after_update AFTER UPDATE OF name, description, namespace_handle, deleted_at ON skills
BEGIN
  DELETE FROM skills_fts WHERE skill_id = old.id;
  INSERT INTO skills_fts (skill_id, name, description, namespace_handle)
  SELECT new.id, new.name, new.description, new.namespace_handle
  WHERE new.deleted_at IS NULL;
END;

CREATE TRIGGER skills_fts_after_delete AFTER DELETE ON skills
BEGIN
  DELETE FROM skills_fts WHERE skill_id = old.id;
END;
