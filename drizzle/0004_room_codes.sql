ALTER TABLE participants ADD COLUMN room_code TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN room_code TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE TABLE room_timers (
  room_code TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'focus',
  duration_sec INTEGER NOT NULL DEFAULT 1500,
  ends_at INTEGER,
  remaining_sec INTEGER NOT NULL DEFAULT 1500,
  running INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
DROP TABLE room_timer;
