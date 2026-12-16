import { teamReaderKey } from '../shared/protocol.js';
import type { ChatUser, Room } from '../shared/types.js';

export type AuthorizeAction = 'view' | 'send' | 'join';

const onTeam = (user: ChatUser, room: Room): boolean =>
  room.team !== undefined && (user.teams?.includes(room.team) ?? false);

export function canAccess(
  user: ChatUser,
  room: Room,
  // every action shares one rule today; kept for the authorize hook's signature
  _action: AuthorizeAction,
): boolean {
  if (room.kind === 'open') return true;
  return room.members.includes(user.id) || onTeam(user, room);
}

// team key if the user reaches the room only through its team
export function readerKeyFor(user: ChatUser, room: Room): string {
  if (room.members.includes(user.id)) return user.id;
  return onTeam(user, room) ? teamReaderKey(room.team as string) : user.id;
}
