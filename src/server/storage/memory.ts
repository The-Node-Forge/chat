import { SYSTEM_USER_ID } from '../../shared/types.js';
import type { Message, ReadState, Room, UserProfile } from '../../shared/types.js';
import type { ChatStorage } from './types.js';

const copy = <T>(v: T): T => structuredClone(v);

export function memoryStorage(): ChatStorage {
  const rooms = new Map<string, Room>();
  const messages = new Map<string, Message[]>();
  const reads = new Map<string, Map<string, string>>();
  const profiles = new Map<string, UserProfile>();

  const sorted = (roomId: string) => messages.get(roomId) ?? [];

  return {
    async createRoom(room) {
      if (rooms.has(room.id)) return false;
      rooms.set(room.id, copy(room));
      return true;
    },
    async getRoom(roomId) {
      const r = rooms.get(roomId);
      return r ? copy(r) : null;
    },
    async setMembers(roomId, members) {
      const r = rooms.get(roomId);
      if (r) r.members = [...members];
    },
    async listRooms({ userId, teams, limit, before }) {
      return [...rooms.values()]
        .filter(
          (r) =>
            r.kind === 'private' &&
            (r.members.includes(userId) ||
              (r.team !== undefined && teams.includes(r.team))),
        )
        .sort(
          (a, b) =>
            b.lastMessageAt - a.lastMessageAt ||
            (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
        )
        .filter(
          (r) =>
            !before ||
            r.lastMessageAt < before.at ||
            (r.lastMessageAt === before.at && r.id < before.id),
        )
        .slice(0, limit)
        .map(copy);
    },
    async saveMessage(message) {
      const list = messages.get(message.roomId) ?? [];
      if (list.some((m) => m.id === message.id)) return;
      list.push(copy(message));
      list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      messages.set(message.roomId, list);
      const r = rooms.get(message.roomId);
      if (r) r.lastMessageAt = message.createdAt;
    },
    async getMessages(roomId, { limit, before, after }) {
      const list = sorted(roomId);
      if (after !== undefined)
        return list
          .filter((m) => m.id > after)
          .slice(0, limit)
          .map(copy);
      const older = before === undefined ? list : list.filter((m) => m.id < before);
      return older.slice(Math.max(0, older.length - limit)).map(copy);
    },
    async countUnread(roomId, { after, excludeUserId, onlyFromUserIds }) {
      return sorted(roomId).filter(
        (m) =>
          m.userId !== SYSTEM_USER_ID &&
          m.userId !== excludeUserId &&
          (after === undefined || m.id > after) &&
          (onlyFromUserIds === undefined || onlyFromUserIds.includes(m.userId)),
      ).length;
    },
    async setRead({ roomId, readerKey, messageId }) {
      const byReader = reads.get(roomId) ?? new Map<string, string>();
      const current = byReader.get(readerKey);
      if (current === undefined || messageId > current)
        byReader.set(readerKey, messageId);
      reads.set(roomId, byReader);
    },
    async getReads(roomId): Promise<ReadState[]> {
      return [...(reads.get(roomId) ?? [])].map(([readerKey, messageId]) => ({
        roomId,
        readerKey,
        messageId,
      }));
    },
    async saveProfiles(list) {
      for (const p of list) profiles.set(p.id, copy(p));
    },
    async getProfiles(ids) {
      return ids.flatMap((id) => {
        const p = profiles.get(id);
        return p ? [copy(p)] : [];
      });
    },
  };
}
