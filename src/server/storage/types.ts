import type { Message, ReadState, Room, UserProfile } from '../../shared/types.js';

export interface ChatStorage {
  // false if the id exists, nothing changed
  createRoom(room: Room): Promise<boolean>;
  getRoom(roomId: string): Promise<Room | null>;
  setMembers(roomId: string, members: string[]): Promise<void>;
  // private rooms where userId is a member or room.team is in teams;
  // ordered lastMessageAt desc then id desc, strictly after the cursor
  listRooms(q: {
    userId: string;
    teams: string[];
    limit: number;
    before?: { at: number; id: string };
  }): Promise<Room[]>;
  // also sets room.lastMessageAt = message.createdAt; an id that already exists is a no-op
  // (first write wins, lastMessageAt unchanged)
  saveMessage(message: Message): Promise<void>;
  // no cursor or before: newest `limit` older than before; after: oldest `limit` newer than after.
  // always returned oldest-first; ids compare as strings
  getMessages(
    roomId: string,
    q: { limit: number; before?: string; after?: string },
  ): Promise<Message[]>;
  // never counts SYSTEM_USER_ID messages
  countUnread(
    roomId: string,
    q: { after?: string; excludeUserId?: string; onlyFromUserIds?: string[] },
  ): Promise<number>;
  // ignored if messageId <= the stored one
  setRead(state: ReadState): Promise<void>;
  getReads(roomId: string): Promise<ReadState[]>;
  // upsert
  saveProfiles(profiles: UserProfile[]): Promise<void>;
  // unknown ids omitted
  getProfiles(ids: string[]): Promise<UserProfile[]>;
  close?(): Promise<void>;
}
