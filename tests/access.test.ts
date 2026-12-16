import { canAccess, readerKeyFor } from '../src/server/access.js';
import type { Room } from '../src/shared/types.js';

const room = (r: Partial<Room>): Room => ({
  id: 'r',
  kind: 'private',
  members: ['m'],
  createdAt: 0,
  lastMessageAt: 0,
  ...r,
});

const cases: Array<
  [string, Room, { id: string; teams?: string[] }, boolean, string]
> = [
  ['member', room({}), { id: 'm' }, true, 'm'],
  ['member also on team', room({ team: 't' }), { id: 'm', teams: ['t'] }, true, 'm'],
  ['team agent', room({ team: 't' }), { id: 'x', teams: ['t'] }, true, 'team:t'],
  ['outsider', room({ team: 't' }), { id: 'x', teams: ['u'] }, false, 'x'],
  ['outsider no teams', room({}), { id: 'x' }, false, 'x'],
  [
    'open room outsider',
    room({ kind: 'open', members: [] }),
    { id: 'x' },
    true,
    'x',
  ],
];

test.each(cases)('%s', (_n, r, user, allowed, key) => {
  for (const action of ['view', 'send', 'join'] as const) {
    expect(canAccess(user, r, action)).toBe(allowed);
  }
  expect(readerKeyFor(user, r)).toBe(key);
});
