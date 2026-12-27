// いっしょに勉強ビデオ通話 — shared study rooms, separated by room number.
//
// Each room has a 6-digit number: creating a room issues one, and telling a
// friend that number lets them join the same room. Presence, chat, the
// pomodoro timer, and WebRTC signaling are all scoped to the room number,
// so different rooms never mix. Media flows peer-to-peer over WebRTC; the
// server only relays signaling (offer/answer/ICE) plus presence/chat/timer.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, count, desc, eq, gt, lt } from "drizzle-orm";
import * as schema from "./schema";

const ACTIVE_MS = 15_000; // heartbeat freshness window
const SIGNAL_TTL_MS = 90_000;
const ROOM_TTL_MS = 7 * 24 * 60 * 60 * 1000; // a room number lives a week past last use

const roomCodeField = z.string().regex(/^\d{6}$/, "部屋番号は6桁の数字だよ");

const participantShape = z.object({
  id: z.string(),
  name: z.string(),
  goal: z.string(),
  muted: z.boolean(),
  camOn: z.boolean(),
  sharing: z.boolean(),
  joinedAt: z.number(),
});

const timerShape = z.object({
  mode: z.enum(["focus", "break"]),
  durationSec: z.number(),
  endsAt: z.number().nullable(),
  remainingSec: z.number(),
  running: z.boolean(),
  updatedBy: z.string(),
});

const messageShape = z.object({
  id: z.number(),
  participantId: z.string(),
  name: z.string(),
  text: z.string(),
  createdAt: z.number(),
});

type TimerRow = typeof schema.roomTimers.$inferSelect;

function timerOut(row: TimerRow | undefined) {
  if (!row) {
    return {
      mode: "focus" as const,
      durationSec: 1500,
      endsAt: null,
      remainingSec: 1500,
      running: false,
      updatedBy: "",
    };
  }
  return {
    mode: row.mode,
    durationSec: row.durationSec,
    endsAt: row.endsAt,
    remainingSec: row.remainingSec,
    running: row.running === 1,
    updatedBy: row.updatedBy,
  };
}

async function prune(ctx: Ctx, now: number) {
  const db = ctx.db<typeof schema>();
  await db.delete(schema.participants).where(lt(schema.participants.lastSeen, now - ACTIVE_MS * 2));
  await db.delete(schema.signals).where(lt(schema.signals.createdAt, now - SIGNAL_TTL_MS));
  await db.delete(schema.roomTimers).where(lt(schema.roomTimers.updatedAt, now - ROOM_TTL_MS));
  await db.delete(schema.codeAttempts).where(lt(schema.codeAttempts.createdAt, now - ATTEMPT_WINDOW_MS));
}

// Room numbers are only 6 digits, so guessing must be slow: failed lookups
// and room creations are counted over a short window and throttled in bulk.
// Legit use (a typo or two, creating one room) never comes close.
const ATTEMPT_WINDOW_MS = 60_000;
const MAX_FAILED_LOOKUPS = 100;
const MAX_CREATES = 60;

async function assertNotThrottled(ctx: Ctx, kind: "fail" | "create", now: number) {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select({ n: count() })
    .from(schema.codeAttempts)
    .where(and(eq(schema.codeAttempts.kind, kind), gt(schema.codeAttempts.createdAt, now - ATTEMPT_WINDOW_MS)));
  const limit = kind === "fail" ? MAX_FAILED_LOOKUPS : MAX_CREATES;
  if ((row?.n ?? 0) >= limit) {
    throw new Error("少し待ってから、もう一度ためしてみてね。");
  }
}

async function recordAttempt(ctx: Ctx, kind: "fail" | "create", now: number) {
  const db = ctx.db<typeof schema>();
  await db.insert(schema.codeAttempts).values({ kind, createdAt: now });
}

function randomRoomCode(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(100_000 + ((buf[0] ?? 0) % 900_000));
}

async function roomExists(ctx: Ctx, roomCode: string): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const [timer] = await db
    .select({ roomCode: schema.roomTimers.roomCode })
    .from(schema.roomTimers)
    .where(eq(schema.roomTimers.roomCode, roomCode));
  if (timer) return true;
  const [someone] = await db
    .select({ id: schema.participants.id })
    .from(schema.participants)
    .where(eq(schema.participants.roomCode, roomCode))
    .limit(1);
  return !!someone;
}

async function roomState(ctx: Ctx, roomCode: string, now: number) {
  const db = ctx.db<typeof schema>();
  const people = await db
    .select()
    .from(schema.participants)
    .where(and(eq(schema.participants.roomCode, roomCode), gt(schema.participants.lastSeen, now - ACTIVE_MS)))
    .orderBy(asc(schema.participants.joinedAt));
  const [timer] = await db.select().from(schema.roomTimers).where(eq(schema.roomTimers.roomCode, roomCode));
  const recent = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.roomCode, roomCode))
    .orderBy(desc(schema.messages.id))
    .limit(60);
  return {
    participants: people.map((p) => ({
      id: p.id,
      name: p.name,
      goal: p.goal,
      muted: p.muted === 1,
      camOn: p.camOn === 1,
      sharing: p.sharing === 1,
      joinedAt: p.joinedAt,
    })),
    timer: timerOut(timer),
    messages: recent.reverse().map((m) => ({
      id: m.id,
      participantId: m.participantId,
      name: m.name,
      text: m.text,
      createdAt: m.createdAt,
    })),
    serverNow: now,
  };
}

const secretField = z.string().min(16).max(128);

async function verifyParticipant(ctx: Ctx, id: string, secret: string) {
  const db = ctx.db<typeof schema>();
  const [row] = await db.select().from(schema.participants).where(eq(schema.participants.id, id));
  if (!row || row.secret !== secret) throw new Error("この席の本人確認ができなかったよ。入り直してみてね。");
  return row;
}

const presenceFields = {
  id: z.string().min(8).max(64),
  secret: secretField,
  roomCode: roomCodeField,
  name: z.string().trim().min(1).max(24),
  goal: z.string().trim().max(60).default(""),
  muted: z.boolean().default(false),
  camOn: z.boolean().default(true),
  sharing: z.boolean().default(false),
};

const roomStateResponse = z.object({
  participants: z.array(participantShape),
  timer: timerShape,
  messages: z.array(messageShape),
  serverNow: z.number(),
});

export const Actions = {
  createRoom: defineAction({
    description: "Creates a new study room and returns its 6-digit room number to share with friends.",
    request: z.object({}),
    response: z.object({ roomCode: z.string() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      await prune(ctx, now);
      await assertNotThrottled(ctx, "create", now);
      for (let attempt = 0; attempt < 30; attempt++) {
        const roomCode = randomRoomCode();
        if (await roomExists(ctx, roomCode)) continue;
        await db.insert(schema.roomTimers).values({ roomCode, updatedAt: now });
        await recordAttempt(ctx, "create", now);
        return { roomCode };
      }
      throw new Error("部屋を作れなかったみたい。もう一度ためしてみてね。");
    },
  }),

  joinRoom: defineAction({
    description: "Enters the study room with the given 6-digit room number and returns who is here, the shared timer, and recent chat.",
    request: z.object(presenceFields),
    response: roomStateResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      await prune(ctx, now);
      await assertNotThrottled(ctx, "fail", now);
      if (!(await roomExists(ctx, args.roomCode))) {
        await recordAttempt(ctx, "fail", now);
        throw new Error("その番号の部屋が見つからなかったよ。番号を確認するか、新しい部屋を作ってね。");
      }
      const existing = await db
        .select()
        .from(schema.participants)
        .where(eq(schema.participants.id, args.id));
      if (existing[0] && existing[0].secret !== args.secret) {
        throw new Error("この席の本人確認ができなかったよ。入り直してみてね。");
      }
      const values = {
        id: args.id,
        secret: args.secret,
        roomCode: args.roomCode,
        name: args.name,
        goal: args.goal,
        muted: args.muted ? 1 : 0,
        camOn: args.camOn ? 1 : 0,
        sharing: args.sharing ? 1 : 0,
        joinedAt: existing[0]?.roomCode === args.roomCode ? existing[0].joinedAt : now,
        lastSeen: now,
      };
      if (existing[0]) {
        await db.update(schema.participants).set(values).where(eq(schema.participants.id, args.id));
      } else {
        await db.insert(schema.participants).values(values);
      }
      // Keep the room number alive while people use it.
      await db
        .update(schema.roomTimers)
        .set({ updatedAt: now })
        .where(eq(schema.roomTimers.roomCode, args.roomCode));
      // Drop stale signaling addressed to/from this fresh session.
      await db.delete(schema.signals).where(eq(schema.signals.toId, args.id));
      ctx.invalidateQueries();
      return roomState(ctx, args.roomCode, now);
    },
  }),

  sync: defineAction({
    description: "Heartbeat that keeps the caller present in their room and returns participants, timer, and chat for that room only.",
    request: z.object(presenceFields),
    response: roomStateResponse,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      // Sync is only for someone who already joined this room: it never
      // creates a seat, so it can't be used to slip into a room by number.
      // A pruned seat (tab asleep) re-enters through joinRoom instead.
      const [existingRow] = await db
        .select()
        .from(schema.participants)
        .where(eq(schema.participants.id, args.id));
      if (!existingRow || existingRow.secret !== args.secret || existingRow.roomCode !== args.roomCode) {
        throw new Error("入り直してね。");
      }
      await db
        .update(schema.participants)
        .set({
          name: args.name,
          goal: args.goal,
          muted: args.muted ? 1 : 0,
          camOn: args.camOn ? 1 : 0,
          sharing: args.sharing ? 1 : 0,
          lastSeen: now,
        })
        .where(eq(schema.participants.id, args.id));
      return roomState(ctx, args.roomCode, now);
    },
  }),

  leaveRoom: defineAction({
    description: "Leaves the study room and clears the caller's signaling rows.",
    request: z.object({ id: z.string().min(8).max(64), secret: secretField }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await verifyParticipant(ctx, args.id, args.secret);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.participants).where(eq(schema.participants.id, args.id));
      await db.delete(schema.signals).where(eq(schema.signals.toId, args.id));
      await db.delete(schema.signals).where(eq(schema.signals.fromId, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  sendSignal: defineAction({
    description: "Relays one WebRTC signaling message (offer, answer, ICE candidate, or renegotiation request) to another participant in the same room.",
    request: z.object({
      fromId: z.string().min(8).max(64),
      secret: secretField,
      toId: z.string().min(8).max(64),
      kind: z.enum(["offer", "answer", "ice", "please-offer"]),
      payload: z.string().max(20_000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const sender = await verifyParticipant(ctx, args.fromId, args.secret);
      const db = ctx.db<typeof schema>();
      const [recipient] = await db
        .select({ roomCode: schema.participants.roomCode })
        .from(schema.participants)
        .where(eq(schema.participants.id, args.toId));
      // Never relay across rooms.
      if (recipient && recipient.roomCode !== sender.roomCode) return { ok: true };
      await db.insert(schema.signals).values({
        fromId: args.fromId,
        toId: args.toId,
        kind: args.kind,
        payload: args.payload,
        createdAt: Date.now(),
      });
      return { ok: true };
    },
  }),

  pollSignals: defineAction({
    description: "Returns signaling messages addressed to the caller after the given id.",
    request: z.object({
      id: z.string().min(8).max(64),
      secret: secretField,
      sinceId: z.number().int().min(0),
    }),
    response: z.object({
      signals: z.array(
        z.object({
          id: z.number(),
          fromId: z.string(),
          kind: z.string(),
          payload: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      await verifyParticipant(ctx, args.id, args.secret);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.signals)
        .where(and(eq(schema.signals.toId, args.id), gt(schema.signals.id, args.sinceId)))
        .orderBy(asc(schema.signals.id))
        .limit(100);
      return {
        signals: rows.map((r) => ({ id: r.id, fromId: r.fromId, kind: r.kind, payload: r.payload })),
      };
    },
  }),

  sendMessage: defineAction({
    description: "Posts a short chat message to the caller's own study room.",
    request: z.object({
      participantId: z.string().min(8).max(64),
      secret: secretField,
      name: z.string().trim().min(1).max(24),
      text: z.string().trim().min(1).max(300),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const sender = await verifyParticipant(ctx, args.participantId, args.secret);
      const db = ctx.db<typeof schema>();
      await db.insert(schema.messages).values({
        roomCode: sender.roomCode,
        participantId: args.participantId,
        name: args.name,
        text: args.text,
        createdAt: Date.now(),
      });
      // Keep each room's table small: drop everything older than its newest 200.
      const keep = await db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(eq(schema.messages.roomCode, sender.roomCode))
        .orderBy(desc(schema.messages.id))
        .limit(1)
        .offset(200);
      if (keep[0]) {
        await db
          .delete(schema.messages)
          .where(and(eq(schema.messages.roomCode, sender.roomCode), lt(schema.messages.id, keep[0].id)));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  controlTimer: defineAction({
    description: "Controls the shared pomodoro timer for everyone in the caller's room (start focus/break, pause, resume, reset, finish).",
    request: z.object({
      id: z.string().min(8).max(64),
      secret: secretField,
      roomCode: roomCodeField,
      command: z.enum(["start", "pause", "resume", "reset", "finish"]),
      mode: z.enum(["focus", "break"]).default("focus"),
      durationSec: z.number().int().min(60).max(7200).default(1500),
      byName: z.string().trim().max(24).default(""),
    }),
    response: z.object({ timer: timerShape }),
    async handler(ctx, args) {
      const me = await verifyParticipant(ctx, args.id, args.secret);
      if (me.roomCode !== args.roomCode) {
        throw new Error("この席の本人確認ができなかったよ。入り直してみてね。");
      }
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const [current] = await db
        .select()
        .from(schema.roomTimers)
        .where(eq(schema.roomTimers.roomCode, args.roomCode));
      const cur = timerOut(current);
      let next = { ...cur };

      if (args.command === "start") {
        next = {
          mode: args.mode,
          durationSec: args.durationSec,
          endsAt: now + args.durationSec * 1000,
          remainingSec: args.durationSec,
          running: true,
          updatedBy: args.byName,
        };
      } else if (args.command === "pause" && cur.running && cur.endsAt) {
        next = {
          ...cur,
          endsAt: null,
          remainingSec: Math.max(0, Math.round((cur.endsAt - now) / 1000)),
          running: false,
          updatedBy: args.byName,
        };
      } else if (args.command === "resume" && !cur.running && cur.remainingSec > 0) {
        next = {
          ...cur,
          endsAt: now + cur.remainingSec * 1000,
          running: true,
          updatedBy: args.byName,
        };
      } else if (args.command === "reset") {
        next = {
          ...cur,
          endsAt: null,
          remainingSec: cur.durationSec,
          running: false,
          updatedBy: args.byName,
        };
      } else if (args.command === "finish" && cur.running && cur.endsAt && cur.endsAt <= now) {
        // Time is up: flip to the other phase, paused at full length.
        const mode = cur.mode === "focus" ? ("break" as const) : ("focus" as const);
        const durationSec = mode === "break" ? 300 : 1500;
        next = {
          mode,
          durationSec,
          endsAt: null,
          remainingSec: durationSec,
          running: false,
          updatedBy: args.byName,
        };
      }

      const values = {
        roomCode: args.roomCode,
        mode: next.mode,
        durationSec: next.durationSec,
        endsAt: next.endsAt,
        remainingSec: next.remainingSec,
        running: next.running ? 1 : 0,
        updatedBy: next.updatedBy,
        updatedAt: now,
      };
      if (current) {
        await db.update(schema.roomTimers).set(values).where(eq(schema.roomTimers.roomCode, args.roomCode));
      } else {
        await db.insert(schema.roomTimers).values(values);
      }
      ctx.invalidateQueries();
      return { timer: next };
    },
  }),

  peekRoom: defineAction({
    description: "Returns whether the room number exists and how many people are in it, without joining or revealing who they are.",
    request: z.object({ roomCode: roomCodeField }),
    response: z.object({
      exists: z.boolean(),
      count: z.number(),
      serverNow: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      await prune(ctx, now);
      await assertNotThrottled(ctx, "fail", now);
      const exists = await roomExists(ctx, args.roomCode);
      if (!exists) {
        await recordAttempt(ctx, "fail", now);
        return { exists: false, count: 0, serverNow: now };
      }
      const [row] = await db
        .select({ n: count() })
        .from(schema.participants)
        .where(
          and(eq(schema.participants.roomCode, args.roomCode), gt(schema.participants.lastSeen, now - ACTIVE_MS)),
        );
      return { exists: true, count: row?.n ?? 0, serverNow: now };
    },
  }),
} satisfies ActionsModule;
