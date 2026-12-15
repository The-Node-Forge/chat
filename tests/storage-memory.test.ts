import { memoryStorage, storageConformance } from '../src/server/index.js';
import type { Room } from '../src/server/index.js';

const room = (over: Partial<Room>): Room => ({
  id: 'r',
  kind: 'private',
  members: [],
  createdAt: 1,
  lastMessageAt: 1,
  ...over,
});

test.each(
  storageConformance(() => memoryStorage()).map((c) => [c.name, c.run] as const),
)('%s', async (_n, run) => run());

test('memory storage returns copies, not live objects', async () => {
  const s = memoryStorage();
  await s.createRoom(room({ id: 'r', members: ['a'] }));
  (await s.getRoom('r'))!.members.push('x');
  expect((await s.getRoom('r'))!.members).toEqual(['a']);
});

test('conformance failures carry a clear message', async () => {
  const broken = memoryStorage();
  broken.getRoom = async () => ({ ...room({ id: 'zzz' }) });
  const cases = storageConformance(() => broken);
  const c = cases.find((x) => x.name.includes('unknown'))!;
  await expect(c.run()).rejects.toThrow(/getRoom/);
});
