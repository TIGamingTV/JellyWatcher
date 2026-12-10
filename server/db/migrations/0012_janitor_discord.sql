-- 1.4.0: Janitor announcements in Discord with a Keep button (only active with JW_JANITOR=1).

-- One message per cleanup announced in the Discord channel. No foreign keys: cleanups and titles
-- can go away while their message still has to be updated.
CREATE TABLE janitor_discord_messages (
  id           INTEGER PRIMARY KEY,
  candidate_id INTEGER NOT NULL,
  rule_id      INTEGER NOT NULL,
  title_id     INTEGER NOT NULL,
  season       INTEGER NOT NULL DEFAULT -1,
  channel_id   TEXT NOT NULL,
  message_id   TEXT NOT NULL,
  -- The Keep button's custom_id: random, so nothing internal is exposed or guessable.
  nonce        TEXT NOT NULL UNIQUE,
  -- open: Keep works; kept / deleted / closed: final, the button is gone.
  state        TEXT NOT NULL CHECK (state IN ('open', 'kept', 'deleted', 'closed')),
  label        TEXT NOT NULL,
  -- The keep options (days, JSON) the message offered: only those count when one is chosen.
  keep_options TEXT NOT NULL DEFAULT '[]',
  due_at       TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX janitor_discord_messages_state ON janitor_discord_messages(state);
CREATE INDEX janitor_discord_messages_candidate ON janitor_discord_messages(candidate_id);
