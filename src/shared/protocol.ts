import type {
  ChatUser,
  ErrorCode,
  Message,
  ReadState,
  RoomSummary,
  RoomView,
  UserProfile,
} from './types.js';

export const PROTOCOL_VERSION = 1;
export const MAX_TEXT_LENGTH = 4000;
// a 4,000 char message fits even when every char escapes to \uXXXX
export const MAX_FRAME_BYTES = 32768;
// above the frame limit so a too large frame gets an error reply, not a close
export const MAX_SOCKET_BYTES = 65536;

export const MAX_ID_LENGTH = 200;
const MAX_TEMP_ID_LENGTH = 100;
const MAX_TOKEN_LENGTH = 4096;

export const teamReaderKey = (team: string): string => `team:${team}`;

export type RoomsCursor = { at: number; id: string };

export type ClientFrame =
  | { v: 1; type: 'auth'; token: string }
  | { v: 1; type: 'rooms'; reqId: string; before?: RoomsCursor }
  | { v: 1; type: 'open'; reqId: string; roomId: string }
  | { v: 1; type: 'close'; roomId: string }
  | { v: 1; type: 'history'; reqId: string; roomId: string; before: string }
  | { v: 1; type: 'catchup'; reqId: string; roomId: string; after: string }
  | {
      v: 1;
      type: 'send';
      reqId: string;
      roomId: string;
      text: string;
      tempId: string;
    }
  | { v: 1; type: 'typing'; roomId: string }
  | { v: 1; type: 'read'; reqId: string; roomId: string; messageId: string };

export type ServerFrame =
  | { v: 1; type: 'ready'; user: ChatUser }
  | {
      v: 1;
      type: 'rooms.result';
      reqId: string;
      rooms: RoomSummary[];
      profiles: UserProfile[];
      hasMore: boolean;
    }
  | {
      v: 1;
      type: 'open.result';
      reqId: string;
      room: RoomView;
      messages: Message[];
      reads: ReadState[];
      profiles: UserProfile[];
      hasMore: boolean;
    }
  | {
      v: 1;
      type: 'history.result';
      reqId: string;
      messages: Message[];
      profiles: UserProfile[];
      hasMore: boolean;
    }
  | {
      v: 1;
      type: 'catchup.result';
      reqId: string;
      messages: Message[];
      profiles: UserProfile[];
    }
  | { v: 1; type: 'send.result'; reqId: string; message: Message }
  | { v: 1; type: 'read.result'; reqId: string }
  | { v: 1; type: 'message'; message: Message; profile?: UserProfile }
  | { v: 1; type: 'typing'; roomId: string; userId: string }
  | { v: 1; type: 'read'; roomId: string; readerKey: string; messageId: string }
  | { v: 1; type: 'error'; reqId?: string; code: ErrorCode; message: string };

type Obj = Record<string, unknown>;
type ParseResult =
  | { ok: true; frame: ClientFrame }
  | { ok: false; reqId?: string; message: string; code?: ErrorCode };

const isObj = (x: unknown): x is Obj =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

// non-empty string within a max length, or undefined when invalid
function idField(o: Obj, key: string, max = MAX_ID_LENGTH): string | undefined {
  const x = o[key];
  return typeof x === 'string' && x.length > 0 && x.length <= max ? x : undefined;
}

// utf-8 length without TextEncoder, which some test and browser globals lack
function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d < 0xe000) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

// utf-8 is at most 3 bytes per utf-16 unit, so most frames skip the count
const tooLarge = (raw: string): boolean =>
  raw.length > MAX_FRAME_BYTES ||
  (raw.length * 3 > MAX_FRAME_BYTES && utf8Length(raw) > MAX_FRAME_BYTES);

// best effort, so the sender can match the error to its request
export function reqIdOf(raw: string): string | undefined {
  if (raw.length > MAX_SOCKET_BYTES) return undefined;
  try {
    const o: unknown = JSON.parse(raw);
    return isObj(o) ? idField(o, 'reqId') : undefined;
  } catch {
    return undefined;
  }
}

// frames are rebuilt from validated fields only, never spread from the raw object
export function parseClientFrame(raw: string): ParseResult {
  if (tooLarge(raw)) {
    const reqId = reqIdOf(raw);
    const r: ParseResult = {
      ok: false,
      message: 'frame too large',
      code: 'too_long',
    };
    return reqId === undefined ? r : { ...r, reqId };
  }
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return { ok: false, message: 'invalid json' };
  }
  if (!isObj(o)) return { ok: false, message: 'frame must be an object' };

  const reqId = idField(o, 'reqId');
  const fail = (message: string, code?: ErrorCode): ParseResult =>
    code ? { ok: false, reqId, message, code } : { ok: false, reqId, message };

  if (o['v'] !== PROTOCOL_VERSION) return fail('unsupported protocol version');
  const { type } = o;
  if (typeof type !== 'string') return fail('missing type');

  const roomId = idField(o, 'roomId');
  const needReq = () => (reqId === undefined ? 'invalid reqId' : undefined);
  const needRoom = () => (roomId === undefined ? 'invalid roomId' : undefined);

  switch (type) {
    case 'auth': {
      const { token } = o;
      if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) {
        return fail('invalid token');
      }
      return { ok: true, frame: { v: 1, type, token } };
    }
    case 'rooms': {
      const err = needReq();
      if (err) return fail(err);
      const frame: ClientFrame = { v: 1, type, reqId: reqId! };
      const { before: b } = o;
      if (b !== undefined) {
        if (!isObj(b) || typeof b['at'] !== 'number' || !Number.isFinite(b['at'])) {
          return fail('invalid cursor');
        }
        const { id } = b;
        if (typeof id !== 'string' || id.length > MAX_ID_LENGTH)
          return fail('invalid cursor');
        frame.before = { at: b['at'], id };
      }
      return { ok: true, frame };
    }
    case 'open': {
      const err = needReq() ?? needRoom();
      if (err) return fail(err);
      return { ok: true, frame: { v: 1, type, reqId: reqId!, roomId: roomId! } };
    }
    case 'close':
    case 'typing': {
      const err = needRoom();
      if (err) return fail(err);
      return { ok: true, frame: { v: 1, type, roomId: roomId! } };
    }
    case 'history': {
      const err = needReq() ?? needRoom();
      const before = idField(o, 'before');
      if (err) return fail(err);
      if (before === undefined) return fail('invalid before');
      return {
        ok: true,
        frame: { v: 1, type, reqId: reqId!, roomId: roomId!, before },
      };
    }
    case 'catchup': {
      const err = needReq() ?? needRoom();
      const after = idField(o, 'after');
      if (err) return fail(err);
      if (after === undefined) return fail('invalid after');
      return {
        ok: true,
        frame: { v: 1, type, reqId: reqId!, roomId: roomId!, after },
      };
    }
    case 'read': {
      const err = needReq() ?? needRoom();
      const messageId = idField(o, 'messageId');
      if (err) return fail(err);
      if (messageId === undefined) return fail('invalid messageId');
      return {
        ok: true,
        frame: { v: 1, type, reqId: reqId!, roomId: roomId!, messageId },
      };
    }
    case 'send': {
      const err = needReq() ?? needRoom();
      const { text } = o;
      const tempId = idField(o, 'tempId', MAX_TEMP_ID_LENGTH);
      if (err) return fail(err);
      if (typeof text !== 'string') return fail('text must be a string');
      if (text.trim().length > MAX_TEXT_LENGTH) {
        return fail(`text exceeds max length of ${MAX_TEXT_LENGTH}`, 'too_long');
      }
      if (tempId === undefined) return fail('invalid tempId');
      return {
        ok: true,
        frame: { v: 1, type, reqId: reqId!, roomId: roomId!, text, tempId },
      };
    }
    default:
      return fail('unknown frame type');
  }
}

export function parseServerFrame(raw: string): ServerFrame | null {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(o) || o['v'] !== PROTOCOL_VERSION || typeof o['type'] !== 'string')
    return null;
  return o as ServerFrame;
}
