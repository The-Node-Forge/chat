import { WebSocket } from 'ws';

import type { ClientFrame } from '../shared/protocol.js';
import { SYSTEM_USER_ID } from '../shared/types.js';
import type {
  ChatUser,
  Message,
  Room,
  RoomSummary,
  UserProfile,
} from '../shared/types.js';
import { readerKeyFor } from './access.js';
import { ChatError } from './chat-server.js';
import type { Conn, HandlerFactory, ServerContext } from './chat-server.js';
import { createDedupe } from './dedupe.js';
import { createRateLimiter } from './rate-limit.js';
import type { RateLimiter } from './rate-limit.js';

const ROOMS_PAGE = 30;
const MESSAGES_PAGE = 50;
const DEFAULT_RATE_LIMIT = { messages: 10, perMs: 10000 };
const TYPING_LIMIT = { messages: 1, perMs: 1000 };
const DEDUPE = { ttlMs: 300000, max: 10000 };

type Frame<T extends ClientFrame['type']> = Extract<ClientFrame, { type: T }>;

const isLive = (conn: Conn) => conn.ws.readyState === WebSocket.OPEN;

// keep only well-formed profiles from the developer's resolveUsers
function cleanProfiles(raw: unknown, wanted: Set<string>): UserProfile[] {
  if (!Array.isArray(raw)) return [];
  const out = new Map<string, UserProfile>();
  for (const r of raw as unknown[]) {
    if (typeof r !== 'object' || r === null) continue;
    const o = r as Record<string, unknown>;
    const { id } = o;
    if (typeof id !== 'string' || !wanted.has(id)) continue;
    const p: UserProfile = { id };
    if (typeof o['name'] === 'string') p.name = o['name'];
    if (typeof o['avatarUrl'] === 'string') p.avatarUrl = o['avatarUrl'];
    out.set(id, p);
  }
  return [...out.values()];
}

const profileOf = (user: ChatUser): UserProfile => {
  const p: UserProfile = { id: user.id };
  if (user.name !== undefined) p.name = user.name;
  if (user.avatarUrl !== undefined) p.avatarUrl = user.avatarUrl;
  return p;
};

/** @internal */
export function createHandlers(deps: { now?: () => number } = {}): HandlerFactory {
  return (ctx: ServerContext) => {
    const { storage } = ctx;
    const now = deps.now ?? Date.now;
    const rate = ctx.options.rateLimit ?? DEFAULT_RATE_LIMIT;
    const dedupe = createDedupe(DEDUPE, now);
    // saves in progress per dedupe key, so a racing resend waits for the first
    const inflight = new Map<string, Promise<unknown>>();
    // limiters live with the conn so they are dropped when it is
    const limits = new WeakMap<Conn, { send: RateLimiter; typing: RateLimiter }>();
    const limitsFor = (conn: Conn) => {
      let l = limits.get(conn);
      if (!l) {
        l = {
          send: createRateLimiter(rate, now),
          typing: createRateLimiter(TYPING_LIMIT, now),
        };
        limits.set(conn, l);
      }
      return l;
    };

    const loadRoom = async (roomId: string): Promise<Room> => {
      const room = await storage.getRoom(roomId);
      if (!room) throw new ChatError('not_found', 'room not found');
      return room;
    };
    const viewAction = (room: Room) => (room.kind === 'open' ? 'join' : 'view');
    const requireAllowed = async (
      user: ChatUser,
      room: Room,
      action: 'view' | 'join' | 'send',
    ): Promise<void> => {
      if (!(await ctx.isAllowed(user, room, action))) {
        throw new ChatError('forbidden', 'not allowed in this room');
      }
    };
    // history and catchup need both current access and an open subscription
    const requireReader = async (conn: Conn, roomId: string): Promise<Room> => {
      const room = await loadRoom(roomId);
      await requireAllowed(conn.user, room, viewAction(room));
      if (!conn.subscriptions.has(room.id)) {
        throw new ChatError('forbidden', 'room is not open');
      }
      return room;
    };

    // stored profiles, then resolveUsers for the rest; failures only drop profiles
    async function profilesFor(ids: Iterable<string>): Promise<UserProfile[]> {
      const unique = [...new Set(ids)];
      const wanted = unique.filter((id) => id !== SYSTEM_USER_ID);
      const out = wanted.length > 0 ? await storage.getProfiles(wanted) : [];
      const have = new Set(out.map((p) => p.id));
      const missing = wanted.filter((id) => !have.has(id));
      const { resolveUsers } = ctx.options;
      if (missing.length > 0 && resolveUsers) {
        try {
          const resolved = cleanProfiles(
            await resolveUsers(missing),
            new Set(missing),
          );
          out.push(...resolved);
          if (resolved.length > 0) await storage.saveProfiles(resolved);
        } catch (err) {
          ctx.report(err);
        }
      }
      if (unique.includes(SYSTEM_USER_ID)) out.push({ id: SYSTEM_USER_ID });
      return out;
    }
    const senders = (messages: Message[]) => messages.map((m) => m.userId);

    async function unreadFor(user: ChatUser, room: Room): Promise<number> {
      const key = readerKeyFor(user, room);
      const reads = await storage.getReads(room.id);
      const after = reads.find((r) => r.readerKey === key)?.messageId;
      // a team reader counts what the room's members sent, not other agents
      const q: {
        after?: string;
        excludeUserId?: string;
        onlyFromUserIds?: string[];
      } =
        key === user.id
          ? { excludeUserId: user.id }
          : { onlyFromUserIds: room.members };
      if (after !== undefined) q.after = after;
      return storage.countUnread(room.id, q);
    }

    async function onRooms(conn: Conn, frame: Frame<'rooms'>): Promise<void> {
      const { user } = conn;
      const q: Parameters<typeof storage.listRooms>[0] = {
        userId: user.id,
        teams: user.teams ?? [],
        limit: ROOMS_PAGE + 1,
      };
      if (frame.before) q.before = frame.before;
      const found = await storage.listRooms(q);
      const page = found.slice(0, ROOMS_PAGE);
      const summaries = await Promise.all(
        page.map(async (room): Promise<RoomSummary | null> => {
          if (!(await ctx.isAllowed(user, room, 'view'))) return null;
          const [last] = await storage.getMessages(room.id, { limit: 1 });
          return {
            room: ctx.toRoomView(room),
            lastMessage: last ?? null,
            unread: await unreadFor(user, room),
          };
        }),
      );
      const rooms = summaries.filter((s): s is RoomSummary => s !== null);
      const ids = rooms.flatMap((s) => [
        ...s.room.members,
        ...(s.lastMessage ? [s.lastMessage.userId] : []),
      ]);
      ctx.send(conn, {
        v: 1,
        type: 'rooms.result',
        reqId: frame.reqId,
        rooms,
        profiles: await profilesFor(ids),
        hasMore: found.length > ROOMS_PAGE,
      });
    }

    async function onOpen(conn: Conn, frame: Frame<'open'>): Promise<void> {
      const room = await loadRoom(frame.roomId);
      await requireAllowed(conn.user, room, viewAction(room));
      // a conn that closed while this frame waited must not be re-subscribed
      if (!isLive(conn)) return;
      // subscribe before reading so nothing slips between the page and live delivery
      conn.subscriptions.add(room.id);
      const fetched = await storage.getMessages(room.id, {
        limit: MESSAGES_PAGE + 1,
      });
      const messages = fetched.slice(-MESSAGES_PAGE);
      const reads = room.kind === 'private' ? await storage.getReads(room.id) : [];
      ctx.send(conn, {
        v: 1,
        type: 'open.result',
        reqId: frame.reqId,
        room: ctx.toRoomView(room),
        messages,
        reads,
        profiles: await profilesFor([...room.members, ...senders(messages)]),
        hasMore: fetched.length > MESSAGES_PAGE,
      });
    }

    async function onHistory(conn: Conn, frame: Frame<'history'>): Promise<void> {
      const room = await requireReader(conn, frame.roomId);
      const fetched = await storage.getMessages(room.id, {
        limit: MESSAGES_PAGE + 1,
        before: frame.before,
      });
      const messages = fetched.slice(-MESSAGES_PAGE);
      ctx.send(conn, {
        v: 1,
        type: 'history.result',
        reqId: frame.reqId,
        messages,
        profiles: await profilesFor(senders(messages)),
        hasMore: fetched.length > MESSAGES_PAGE,
      });
    }

    async function onCatchup(conn: Conn, frame: Frame<'catchup'>): Promise<void> {
      const room = await requireReader(conn, frame.roomId);
      const messages = await storage.getMessages(room.id, {
        limit: MESSAGES_PAGE,
        after: frame.after,
      });
      ctx.send(conn, {
        v: 1,
        type: 'catchup.result',
        reqId: frame.reqId,
        messages,
        profiles: await profilesFor(senders(messages)),
      });
    }

    // returns the stored message, or the one already saved for this key
    async function saveOnce(
      key: string,
      build: () => Message,
    ): Promise<{ message: Message; fresh: boolean }> {
      for (let prior = inflight.get(key); prior; prior = inflight.get(key)) {
        await prior.catch(() => undefined);
      }
      const hit = dedupe.get(key);
      if (hit) return { message: hit, fresh: false };
      const message = build();
      const saving = storage.saveMessage(message);
      inflight.set(key, saving);
      try {
        await saving;
      } finally {
        inflight.delete(key);
      }
      dedupe.set(key, message);
      return { message, fresh: true };
    }

    async function onSend(conn: Conn, frame: Frame<'send'>): Promise<void> {
      const { user } = conn;
      const text = frame.text.trim();
      if (text.length === 0) throw new ChatError('empty', 'message is empty');
      if (text.length > ctx.maxTextLength) {
        throw new ChatError('too_long', 'message too long');
      }
      if (!limitsFor(conn).send.take('send')) {
        throw new ChatError('rate_limited', 'too many messages');
      }
      const room = await loadRoom(frame.roomId);
      await requireAllowed(user, room, 'send');
      // open rooms admit senders only through open, where join is checked
      if (room.kind === 'open' && !conn.subscriptions.has(room.id)) {
        throw new ChatError('forbidden', 'room is not open');
      }

      const key = `${user.id}:${frame.tempId}`;
      const { message, fresh } = await saveOnce(key, () => ({
        id: ctx.newId(),
        roomId: room.id,
        userId: user.id,
        text,
        createdAt: now(),
      }));
      if (!fresh) {
        // a resend: answer with the original, nothing is re-broadcast
        ctx.send(conn, { v: 1, type: 'send.result', reqId: frame.reqId, message });
        return;
      }

      // fan-out first so everyone has been sent the message once the sender sees the result
      await ctx.broadcast(
        room,
        { v: 1, type: 'message', message, profile: profileOf(user) },
        { exclude: conn },
      );
      ctx.send(conn, { v: 1, type: 'send.result', reqId: frame.reqId, message });

      const { onMessage } = ctx.options.hooks ?? {};
      if (onMessage) {
        const offlineUserIds =
          room.kind === 'private'
            ? room.members.filter((id) => !ctx.connections.has(id))
            : [];
        const updated = { ...room, lastMessageAt: message.createdAt };
        // not awaited: a slow hook must not hold up this conn's next frames
        void Promise.resolve()
          .then(() => onMessage({ message, room: updated, offlineUserIds }))
          .catch(ctx.report);
      }
    }

    // typing is best effort: anything wrong drops it silently
    async function onTyping(conn: Conn, frame: Frame<'typing'>): Promise<void> {
      if (!isLive(conn) || !conn.subscriptions.has(frame.roomId)) return;
      if (!limitsFor(conn).typing.take('typing')) return;
      const room = await storage.getRoom(frame.roomId);
      if (!room || !(await ctx.isAllowed(conn.user, room, viewAction(room)))) return;
      await ctx.broadcast(
        room,
        { v: 1, type: 'typing', roomId: room.id, userId: conn.user.id },
        { exclude: conn, subscribersOnly: true },
      );
    }

    async function onRead(conn: Conn, frame: Frame<'read'>): Promise<void> {
      const room = await loadRoom(frame.roomId);
      if (room.kind === 'open') {
        throw new ChatError('invalid', 'open rooms have no read state');
      }
      await requireAllowed(conn.user, room, 'view');
      // newest message at or below the id; storage has no lookup by id
      const [found] = await storage.getMessages(room.id, {
        limit: 1,
        before: `${frame.messageId}￿`,
      });
      if (found?.id !== frame.messageId) {
        throw new ChatError('not_found', 'message not found');
      }
      const readerKey = readerKeyFor(conn.user, room);
      // storage ignores a read older than the stored one
      await storage.setRead({ roomId: room.id, readerKey, messageId: found.id });
      await ctx.broadcast(
        room,
        { v: 1, type: 'read', roomId: room.id, readerKey, messageId: found.id },
        { exclude: conn },
      );
      ctx.send(conn, { v: 1, type: 'read.result', reqId: frame.reqId });
    }

    return {
      async onFrame(conn, frame) {
        switch (frame.type) {
          case 'rooms':
            return onRooms(conn, frame);
          case 'open':
            return onOpen(conn, frame);
          case 'close':
            // unknown rooms are ignored
            conn.subscriptions.delete(frame.roomId);
            return;
          case 'history':
            return onHistory(conn, frame);
          case 'catchup':
            return onCatchup(conn, frame);
          case 'send':
            return onSend(conn, frame);
          case 'typing':
            return onTyping(conn, frame);
          case 'read':
            return onRead(conn, frame);
        }
      },
    };
  };
}
