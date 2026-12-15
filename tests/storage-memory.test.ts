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

test('conformance catches adapters that ignore limit', async () => {
  const bad = memoryStorage();
  const real = bad.listRooms;
  const realMsgs = bad.getMessages;
  bad.listRooms = (q) => real({ ...q, limit: 100 });
  bad.getMessages = (id, q) => realMsgs(id, { ...q, limit: 1000 });
  const cases = storageConformance(() => bad);
  for (const name of ['listRooms cursor paging', 'before-paging']) {
    const c = cases.find((x) => x.name.includes(name))!;
    await expect(c.run()).rejects.toThrow(/limit/);
  }
});

test('conformance catches first-write-wins setRead', async () => {
  const bad = memoryStorage();
  const seen = new Set<string>();
  const real = bad.setRead;
  bad.setRead = async (st) => {
    const k = `${st.roomId}/${st.readerKey}`;
    if (seen.has(k)) return;
    seen.add(k);
    await real(st);
  };
  const c = storageConformance(() => bad).find((x) => x.name.includes('setRead'))!;
  await expect(c.run()).rejects.toThrow(/getReads/);
});
