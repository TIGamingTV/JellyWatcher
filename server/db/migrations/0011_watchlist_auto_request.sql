-- 1.3.0: Watchlists that request their next entries on their own (only active with JW_JANITOR=1).

-- Automatic requesting: the entry being watched and the next one stay requested in Seerr.
ALTER TABLE lists ADD COLUMN auto_request INTEGER NOT NULL DEFAULT 0;
-- Set while the person paused it: nothing is requested, watching progress keeps syncing.
ALTER TABLE lists ADD COLUMN auto_request_paused_at TEXT;
-- Why the last run could not request something (shown on the list); NULL when all went well.
ALTER TABLE lists ADD COLUMN auto_request_error TEXT;

-- What a list requested on its own: a movie (season -1) or one season. Pausing a list only ever
-- deletes these, and the Janitor's next-season option leaves their requests to the list.
CREATE TABLE list_auto_requests (
  list_id    INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  title_id   INTEGER NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
  season     INTEGER NOT NULL DEFAULT -1,
  request_id INTEGER REFERENCES requests(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (list_id, title_id, season)
);
CREATE INDEX list_auto_requests_request ON list_auto_requests(request_id);
