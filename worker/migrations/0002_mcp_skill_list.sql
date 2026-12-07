-- skillshare v1.1 (docs/SPEC.md §13.2): the MCP skill list and MCP usage counting.

-- Per-user choices about the MCP skill list (what `skills/list` returns).
-- Listed = (default AND state IS NOT 'hidden') OR state = 'added', always
-- intersected with the visibility predicate; default = the viewer's own live
-- skills plus `people` skills that grant the viewer's email. A row for a skill
-- the viewer can no longer see has no effect.
CREATE TABLE skill_list_prefs (
  user_id     TEXT NOT NULL REFERENCES users(id),
  skill_id    TEXT NOT NULL REFERENCES skills(id),
  state       TEXT NOT NULL CHECK (state IN ('added', 'hidden')),
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, skill_id)
) WITHOUT ROWID;

-- First read of a version's SKILL.md through the MCP Skills extension, per
-- user. Reads by the skill's owner are not recorded.
CREATE TABLE skill_uses (
  user_id   TEXT NOT NULL REFERENCES users(id),
  skill_id  TEXT NOT NULL REFERENCES skills(id),
  version   INTEGER NOT NULL,
  first_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, skill_id, version)
) WITHOUT ROWID;

CREATE INDEX skill_uses_skill_idx ON skill_uses (skill_id, version, user_id);
