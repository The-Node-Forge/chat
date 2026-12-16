import { createDedupe } from '../src/server/dedupe.js';
import type { Message } from '../src/shared/types.js';

const msg = (id: string): Message => ({
  id,
  roomId: 'r',
  userId: 'u',
  text: 't',
  createdAt: 0,
});

describe('createDedupe', () => {
  test('get returns what was set', () => {
    const d = createDedupe({ ttlMs: 100, max: 10 }, () => 0);
    expect(d.get('u:1')).toBeUndefined();
    d.set('u:1', msg('m1'));
    expect(d.get('u:1')).toEqual(msg('m1'));
  });

  test('entries expire exactly at ttl', () => {
    let t = 0;
    const d = createDedupe({ ttlMs: 100, max: 10 }, () => t);
    d.set('k', msg('m'));
    t = 99;
    expect(d.get('k')).toEqual(msg('m'));
    t = 100;
    expect(d.get('k')).toBeUndefined();
    // stays gone
    t = 0;
    expect(d.get('k')).toBeUndefined();
  });

  test('max size evicts the oldest entry', () => {
    let t = 0;
    const d = createDedupe({ ttlMs: 1000, max: 2 }, () => t);
    d.set('a', msg('1'));
    t = 1;
    d.set('b', msg('2'));
    t = 2;
    d.set('c', msg('3'));
    expect(d.get('a')).toBeUndefined();
    expect(d.get('b')).toEqual(msg('2'));
    expect(d.get('c')).toEqual(msg('3'));
  });

  test('setting a key again refreshes its age and position', () => {
    let t = 0;
    const d = createDedupe({ ttlMs: 100, max: 2 }, () => t);
    d.set('a', msg('1'));
    d.set('b', msg('2'));
    t = 50;
    d.set('a', msg('1'));
    d.set('c', msg('3'));
    expect(d.get('b')).toBeUndefined();
    t = 120;
    expect(d.get('a')).toEqual(msg('1'));
  });

  test('expired entries are swept on set', () => {
    let t = 0;
    const d = createDedupe({ ttlMs: 10, max: 2 }, () => t);
    d.set('a', msg('1'));
    t = 5;
    d.set('b', msg('2'));
    t = 10;
    // a is expired and swept, so b survives without eviction
    d.set('c', msg('3'));
    expect(d.get('b')).toEqual(msg('2'));
    expect(d.get('c')).toEqual(msg('3'));
  });

  test('defaults to Date.now', () => {
    const d = createDedupe({ ttlMs: 60000, max: 1 });
    d.set('k', msg('m'));
    expect(d.get('k')).toEqual(msg('m'));
  });
});
