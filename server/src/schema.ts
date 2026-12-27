import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const participants = sqliteTable("participants", {
  id: text("id").primaryKey(),
  // Per-session secret held only by that participant's browser; never
  // returned in listings, so knowing a public id is not enough to act as them.
  secret: text("secret").notNull().default(""),
  // 6-digit room number the participant is currently in. Rooms are fully
  // separated by this code: presence, chat, timer, and signaling never mix.
  roomCode: text("room_code").notNull().default(""),
  name: text("name").notNull(),
  goal: text("goal").notNull().default(""),
  muted: integer("muted").notNull().default(0),
  camOn: integer("cam_on").notNull().default(1),
  sharing: integer("sharing").notNull().default(0),
  joinedAt: integer("joined_at").notNull(),
  lastSeen: integer("last_seen").notNull(),
});

export const signals = sqliteTable("signals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  fromId: text("from_id").notNull(),
  toId: text("to_id").notNull(),
  kind: text("kind").notNull(),
  payload: text("payload").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const messages = sqliteTable("messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  roomCode: text("room_code").notNull().default(""),
  participantId: text("participant_id").notNull(),
  name: text("name").notNull(),
  text: text("text").notNull(),
  createdAt: integer("created_at").notNull(),
});

// One row per room, keyed by its 6-digit number. The row doubles as the
// room's existence record: creating a room inserts it, and joining a number
// with no row (and nobody inside) is rejected so typos don't strand people
// alone in a fresh room.
export const roomTimers = sqliteTable("room_timers", {
  roomCode: text("room_code").primaryKey(),
  mode: text("mode", { enum: ["focus", "break"] }).notNull().default("focus"),
  durationSec: integer("duration_sec").notNull().default(1500),
  endsAt: integer("ends_at"),
  remainingSec: integer("remaining_sec").notNull().default(1500),
  running: integer("running").notNull().default(0),
  updatedBy: text("updated_by").notNull().default(""),
  updatedAt: integer("updated_at").notNull().default(0),
});

// Recent room-number attempts, for throttling code guessing: failed
// peek/join lookups and room creations are counted over a short window.
export const codeAttempts = sqliteTable("code_attempts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["fail", "create"] }).notNull(),
  createdAt: integer("created_at").notNull(),
});
