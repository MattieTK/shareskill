-- MCP skill version pinning and opt-in auto-update.
-- Colleagues' skills pin `pinned_version` on add (or first MCP read for
-- default-listed `people` skills) unless `auto_update = 1`. Owners' own skills
-- keep `pinned_version = NULL` (track latest) unless explicitly pinned.
ALTER TABLE skill_list_prefs ADD COLUMN pinned_version INTEGER CHECK (pinned_version IS NULL OR pinned_version >= 1);
ALTER TABLE skill_list_prefs ADD COLUMN auto_update INTEGER NOT NULL DEFAULT 0 CHECK (auto_update IN (0, 1));
