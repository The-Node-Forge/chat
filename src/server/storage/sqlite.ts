import { SYSTEM_USER_ID } from '../../shared/types.js';
import type { Message, ReadState, Room, UserProfile } from '../../shared/types.js';
import type { ChatStorage } from './types.js';

type Row = Record<string, unknown>;
type Statement = {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): Row | undefined;
  all(...params: unknown[]): Row[];
};
type Database = {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
};
type SqliteModule = { DatabaseSync: new (file: string) => Database };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  team TEXT,
  meta TEXT,
  created_at INTEGER NOT NULL,
  last_message_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  pos INTEGER NOT NULL,
  PRIMARY KEY (room_id, user_id)
);
CREATE INDEX IF NOT EXISTS room_members_user ON room_members (user_id);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_room ON messages (room_id, id);
CREATE TABLE IF NOT EXISTS reads (
  room_id TEXT NOT NULL,
  reader_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (room_id, reader_key)
);
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  name TEXT,
  avatar_url TEXT
);
`;

const toMessage = (r: Row): Message => ({
  id: r.id as string,
  roomId: r.room_id as string,
  userId: r.user_id as string,
  text: r.text as string,
  createdAt: r.created_at as number,
});

export function sqliteStorage(opts: { file?: string } = {}): ChatStorage {
  const file = opts.file ?? ':memory:';
  const mod = process.getBuiltinModule('node:sqlite') as SqliteModule | undefined;
  if (!mod) throw new Error('sqliteStorage requires Node 22.5 or newer');

  const db = new mod.DatabaseSync(file);
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec(SCHEMA);

  let closed = false;

  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // keep the original error
      }
      throw e;
    }
  };

  const insertRoom = db.prepare(
    'INSERT OR IGNORE INTO rooms (id, kind, team, meta, created_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertMember = db.prepare(
    'INSERT INTO room_members (room_id, user_id, pos) VALUES (?, ?, ?)',
  );
  const deleteMembers = db.prepare('DELETE FROM room_members WHERE room_id = ?');
  const selectRoom = db.prepare('SELECT * FROM rooms WHERE id = ?');
  const selectMembers = db.prepare(
    'SELECT user_id FROM room_members WHERE room_id = ? ORDER BY pos',
  );
  const listSql = (cursor: boolean) =>
    `SELECT * FROM rooms r WHERE r.kind = 'private' AND (
       EXISTS (SELECT 1 FROM room_members m WHERE m.room_id = r.id AND m.user_id = ?)
       OR r.team IN (SELECT value FROM json_each(?)))
     ${cursor ? 'AND (r.last_message_at < ? OR (r.last_message_at = ? AND r.id < ?))' : ''}
     ORDER BY r.last_message_at DESC, r.id DESC LIMIT ?`;
  const listFirst = db.prepare(listSql(false));
  const listBefore = db.prepare(listSql(true));
  const insertMessage = db.prepare(
    'INSERT OR IGNORE INTO messages (id, room_id, user_id, text, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const touchRoom = db.prepare('UPDATE rooms SET last_message_at = ? WHERE id = ?');
  const msgsLatest = db.prepare(
    'SELECT * FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT ?',
  );
  const msgsBefore = db.prepare(
    'SELECT * FROM messages WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?',
  );
  const msgsAfter = db.prepare(
    'SELECT * FROM messages WHERE room_id = ? AND id > ? ORDER BY id ASC LIMIT ?',
  );
  const unread = db.prepare(
    `SELECT COUNT(*) AS n FROM messages WHERE room_id = ? AND user_id <> ?
       AND (? IS NULL OR user_id <> ?)
       AND (? IS NULL OR id > ?)
       AND (? IS NULL OR user_id IN (SELECT value FROM json_each(?)))`,
  );
  const upsertRead = db.prepare(
    `INSERT INTO reads (room_id, reader_key, message_id) VALUES (?, ?, ?)
     ON CONFLICT (room_id, reader_key) DO UPDATE SET message_id = excluded.message_id
     WHERE excluded.message_id > reads.message_id`,
  );
  const selectReads = db.prepare(
    'SELECT reader_key, message_id FROM reads WHERE room_id = ? ORDER BY reader_key',
  );
  const upsertProfile = db.prepare(
    `INSERT INTO profiles (id, name, avatar_url) VALUES (?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET name = excluded.name, avatar_url = excluded.avatar_url`,
  );
  const selectProfile = db.prepare('SELECT * FROM profiles WHERE id = ?');

  const writeMembers = (roomId: string, members: string[]) => {
    deleteMembers.run(roomId);
    [...new Set(members)].forEach((u, i) => insertMember.run(roomId, u, i));
  };

  const toRoom = (r: Row): Room => {
    const room: Room = {
      id: r.id as string,
      kind: r.kind as Room['kind'],
      members: selectMembers.all(r.id).map((m) => m.user_id as string),
      createdAt: r.created_at as number,
      lastMessageAt: r.last_message_at as number,
    };
    if (r.team !== null) room.team = r.team as string;
    if (r.meta !== null) room.meta = JSON.parse(r.meta as string);
    return room;
  };

  return {
    async createRoom(room) {
      return tx(() => {
        const res = insertRoom.run(
          room.id,
          room.kind,
          room.team ?? null,
          room.meta === undefined ? null : JSON.stringify(room.meta),
          room.createdAt,
          room.lastMessageAt,
        );
        if (Number(res.changes) === 0) return false;
        writeMembers(room.id, room.members);
        return true;
      });
    },
    async getRoom(roomId) {
      const r = selectRoom.get(roomId);
      return r ? toRoom(r) : null;
    },
    async setMembers(roomId, members) {
      tx(() => {
        if (selectRoom.get(roomId)) writeMembers(roomId, members);
      });
    },
    async listRooms({ userId, teams, limit, before }) {
      const t = JSON.stringify(teams);
      const rows = before
        ? listBefore.all(userId, t, before.at, before.at, before.id, limit)
        : listFirst.all(userId, t, limit);
      return rows.map(toRoom);
    },
    async saveMessage(m) {
      tx(() => {
        const res = insertMessage.run(m.id, m.roomId, m.userId, m.text, m.createdAt);
        if (Number(res.changes) > 0) touchRoom.run(m.createdAt, m.roomId);
      });
    },
    async getMessages(roomId, { limit, before, after }) {
      if (after !== undefined)
        return msgsAfter.all(roomId, after, limit).map(toMessage);
      const rows =
        before === undefined
          ? msgsLatest.all(roomId, limit)
          : msgsBefore.all(roomId, before, limit);
      return rows.reverse().map(toMessage);
    },
    async countUnread(roomId, { after, excludeUserId, onlyFromUserIds }) {
      const ex = excludeUserId ?? null;
      const af = after ?? null;
      const only =
        onlyFromUserIds === undefined ? null : JSON.stringify(onlyFromUserIds);
      const row = unread.get(roomId, SYSTEM_USER_ID, ex, ex, af, af, only, only);
      return Number(row?.n ?? 0);
    },
    async setRead({ roomId, readerKey, messageId }) {
      upsertRead.run(roomId, readerKey, messageId);
    },
    async getReads(roomId): Promise<ReadState[]> {
      return selectReads.all(roomId).map((r) => ({
        roomId,
        readerKey: r.reader_key as string,
        messageId: r.message_id as string,
      }));
    },
    async saveProfiles(list) {
      tx(() => {
        for (const p of list)
          upsertProfile.run(p.id, p.name ?? null, p.avatarUrl ?? null);
      });
    },
    async getProfiles(ids) {
      return ids.flatMap((id) => {
        const r = selectProfile.get(id);
        if (!r) return [];
        const p: UserProfile = { id };
        if (r.name !== null) p.name = r.name as string;
        if (r.avatar_url !== null) p.avatarUrl = r.avatar_url as string;
        return [p];
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}
