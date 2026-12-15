export type UserProfile = { id: string; name?: string; avatarUrl?: string };
export type ChatUser = UserProfile & { teams?: string[] };

export type RoomKind = 'private' | 'open';

export type Room = {
  id: string;
  kind: RoomKind;
  members: string[];
  team?: string;
  meta?: Record<string, unknown>;
  createdAt: number;
  lastMessageAt: number;
};

// what the server sends; teamName is never stored
export type RoomView = Room & { teamName?: string };

export const SYSTEM_USER_ID = 'system';

export type Message = {
  id: string;
  roomId: string;
  userId: string;
  text: string;
  createdAt: number;
};

// readerKey is a user id, or team:<name>
export type ReadState = { roomId: string; readerKey: string; messageId: string };

export type RoomSummary = {
  room: RoomView;
  lastMessage: Message | null;
  unread: number;
};

export type ErrorCode =
  | 'invalid'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'too_long'
  | 'empty'
  | 'rate_limited'
  | 'timeout'
  | 'internal';
