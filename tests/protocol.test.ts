import {
  MAX_FRAME_BYTES,
  MAX_TEXT_LENGTH,
  PROTOCOL_VERSION,
  parseClientFrame,
  parseServerFrame,
  teamReaderKey,
} from '../src/shared/protocol.js';
import { SYSTEM_USER_ID } from '../src/shared/types.js';

const j = (o: unknown) => JSON.stringify(o);
const v = 1;

const valid: Array<[string, unknown]> = [
  ['auth', { v, type: 'auth', token: 't' }],
  ['rooms', { v, type: 'rooms', reqId: 'r1' }],
  [
    'rooms with cursor',
    { v, type: 'rooms', reqId: 'r1', before: { at: 5, id: 'x' } },
  ],
  ['open', { v, type: 'open', reqId: 'r1', roomId: 'a' }],
  ['close', { v, type: 'close', roomId: 'a' }],
  ['history', { v, type: 'history', reqId: 'r1', roomId: 'a', before: 'm1' }],
  ['catchup', { v, type: 'catchup', reqId: 'r1', roomId: 'a', after: 'm1' }],
  ['send', { v, type: 'send', reqId: 'r1', roomId: 'a', text: 'hi', tempId: 't1' }],
  ['typing', { v, type: 'typing', roomId: 'a' }],
  ['read', { v, type: 'read', reqId: 'r1', roomId: 'a', messageId: 'm1' }],
];

test.each(valid)('accepts %s', (_n, frame) => {
  const r = parseClientFrame(j(frame));
  expect(r).toEqual({ ok: true, frame });
});

const bad: Array<[string, string, string?]> = [
  ['history no roomId', j({ v, type: 'history', reqId: 'q', before: 'm' }), 'q'],
  ['catchup no roomId', j({ v, type: 'catchup', reqId: 'q', after: 'm' }), 'q'],
  ['read no roomId', j({ v, type: 'read', reqId: 'q', messageId: 'm' }), 'q'],
  [
    'send no roomId',
    j({ v, type: 'send', reqId: 'q', text: 'x', tempId: 't' }),
    'q',
  ],
  ['close no roomId', j({ v, type: 'close' })],
  ['non-json', 'not json'],
  ['null', 'null'],
  ['array', '[]'],
  ['number', '5'],
  ['wrong version', j({ v: 2, type: 'typing', roomId: 'a' })],
  ['missing version', j({ type: 'typing', roomId: 'a' })],
  ['unknown type', j({ v, type: 'nope', reqId: 'r9' }), 'r9'],
  ['non-string type', j({ v, type: 5 })],
  [
    'non-string text',
    j({ v, type: 'send', reqId: 'r2', roomId: 'a', text: 5, tempId: 't' }),
    'r2',
  ],
  [
    'too long text',
    j({
      v,
      type: 'send',
      reqId: 'r3',
      roomId: 'a',
      text: 'x'.repeat(MAX_TEXT_LENGTH + 1),
      tempId: 't',
    }),
    'r3',
  ],
  ['non-string reqId', j({ v, type: 'rooms', reqId: 5 })],
  ['missing reqId', j({ v, type: 'open', roomId: 'a' })],
  ['empty roomId', j({ v, type: 'open', reqId: 'r4', roomId: '' }), 'r4'],
  [
    'long roomId',
    j({ v, type: 'open', reqId: 'r5', roomId: 'a'.repeat(201) }),
    'r5',
  ],
  [
    'long tempId',
    j({
      v,
      type: 'send',
      reqId: 'r6',
      roomId: 'a',
      text: 'x',
      tempId: 't'.repeat(101),
    }),
    'r6',
  ],
  [
    'empty tempId',
    j({ v, type: 'send', reqId: 'r6', roomId: 'a', text: 'x', tempId: '' }),
    'r6',
  ],
  [
    'bad cursor at',
    j({ v, type: 'rooms', reqId: 'r7', before: { at: 'x', id: 'i' } }),
    'r7',
  ],
  [
    'bad cursor id',
    j({ v, type: 'rooms', reqId: 'r7', before: { at: 1, id: 5 } }),
    'r7',
  ],
  ['non-object cursor', j({ v, type: 'rooms', reqId: 'r7', before: 'x' }), 'r7'],
  [
    'non-finite cursor at',
    '{"v":1,"type":"rooms","reqId":"r7","before":{"at":1e999,"id":"i"}}',
    'r7',
  ],
  ['bad token', j({ v, type: 'auth', token: 5 })],
  ['long token', j({ v, type: 'auth', token: 't'.repeat(5000) })],
  [
    'empty before',
    j({ v, type: 'history', reqId: 'r8', roomId: 'a', before: '' }),
    'r8',
  ],
  ['bad after', j({ v, type: 'catchup', reqId: 'r8', roomId: 'a', after: 5 }), 'r8'],
  [
    'bad messageId',
    j({ v, type: 'read', reqId: 'r8', roomId: 'a', messageId: 5 }),
    'r8',
  ],
  ['oversized frame', j({ v, type: 'auth', token: 'x'.repeat(MAX_FRAME_BYTES) })],
];

test.each(bad.map(([n, raw, id]) => [n, raw, id ?? null] as const))(
  'rejects %s',
  (_n, raw, reqId) => {
    const r = parseClientFrame(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reqId).toBe(reqId ?? undefined);
      expect(typeof r.message).toBe('string');
    }
  },
);

test('too long text message mentions length', () => {
  const r = parseClientFrame(
    j({
      v,
      type: 'send',
      reqId: 'r',
      roomId: 'a',
      text: 'x'.repeat(4001),
      tempId: 't',
    }),
  );
  expect(r.ok === false && r.message).toMatch(/length|long/);
  expect(r.ok === false && r.code).toBe('too_long');
});

test('other failures carry no code', () => {
  const r = parseClientFrame(j({ v, type: 'nope' }));
  expect(r.ok === false && r.code).toBeUndefined();
});

test('oversized raw frame reports too_long', () => {
  const r = parseClientFrame('x'.repeat(20000));
  expect(r.ok === false && r.code).toBe('too_long');
});

test('whitespace-only and empty text pass the parser', () => {
  expect(
    parseClientFrame(
      j({ v, type: 'send', reqId: 'r', roomId: 'a', text: '  ', tempId: 't' }),
    ).ok,
  ).toBe(true);
  expect(
    parseClientFrame(
      j({ v, type: 'send', reqId: 'r', roomId: 'a', text: '', tempId: 't' }),
    ).ok,
  ).toBe(true);
});

test('unknown fields are dropped', () => {
  const r = parseClientFrame(
    j({ v, type: 'typing', roomId: 'a', extra: 1, admin: true }),
  );
  expect(r).toEqual({ ok: true, frame: { v, type: 'typing', roomId: 'a' } });
});

test('__proto__ payload does not pollute and does not leak', () => {
  const raw = '{"v":1,"type":"typing","roomId":"a","__proto__":{"polluted":true}}';
  const r = parseClientFrame(raw);
  expect(r.ok).toBe(true);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  if (r.ok) {
    expect(Object.keys(r.frame)).toEqual(['v', 'type', 'roomId']);
    expect((r.frame as unknown as Record<string, unknown>).polluted).toBeUndefined();
  }
  const r2 = parseClientFrame('{"__proto__":{"v":1,"type":"typing","roomId":"a"}}');
  expect(r2.ok).toBe(false);
});

test('parseServerFrame', () => {
  expect(parseServerFrame('garbage')).toBeNull();
  expect(parseServerFrame('null')).toBeNull();
  expect(parseServerFrame('[]')).toBeNull();
  expect(parseServerFrame(j({ v: 2, type: 'ready' }))).toBeNull();
  expect(parseServerFrame(j({ v, type: 5 }))).toBeNull();
  const f = { v, type: 'typing', roomId: 'a', userId: 'u' };
  expect(parseServerFrame(j(f))).toEqual(f);
});

test('constants and helpers', () => {
  expect(PROTOCOL_VERSION).toBe(1);
  expect(MAX_TEXT_LENGTH).toBe(4000);
  expect(MAX_FRAME_BYTES).toBe(16384);
  expect(teamReaderKey('ops')).toBe('team:ops');
  expect(SYSTEM_USER_ID).toBe('system');
});

test.each([
  [`${'x'.repeat(4000)}\n`],
  [`   ${'x'.repeat(4000)}`],
  [`  ${'x'.repeat(4000)}  \n`],
])('length limit applies after trimming, text returned untouched', (text) => {
  const r = parseClientFrame(
    j({ v, type: 'send', reqId: 'r', roomId: 'a', text, tempId: 't' }),
  );
  expect(r.ok && r.frame.type === 'send' && r.frame.text).toBe(text);
});

test('4001 chars after trimming is rejected', () => {
  const text = ` ${'x'.repeat(4001)}`;
  const r = parseClientFrame(
    j({ v, type: 'send', reqId: 'r', roomId: 'a', text, tempId: 't' }),
  );
  expect(r.ok).toBe(false);
});
