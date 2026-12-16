import { createIdGenerator } from '../src/shared/ids.js';

test('ids increase within one millisecond', () => {
  const next = createIdGenerator(() => 1000);
  const ids = Array.from({ length: 500 }, next);
  expect([...ids].sort()).toEqual(ids);
  expect(new Set(ids).size).toBe(500);
});

test('ids keep increasing when the clock goes backwards', () => {
  let t = 5000;
  const next = createIdGenerator(() => t);
  const a = next();
  t = 1000;
  const b = next();
  expect(b > a).toBe(true);
});

test('ids sort correctly across digit-length changes', () => {
  let t = 35;
  const next = createIdGenerator(() => t);
  const a = next();
  t = 36 ** 3;
  expect(next() > a).toBe(true);
});

test('sequence overflow carries into time', () => {
  const next = createIdGenerator(() => 1000);
  let prev = next();
  let ordered = true;
  for (let i = 0; i < 36 ** 4 + 5; i++) {
    const id = next();
    if (id <= prev) ordered = false;
    prev = id;
  }
  expect(ordered).toBe(true);
});

test('defaults to the system clock', () => {
  const next = createIdGenerator();
  expect(next() < next()).toBe(true);
});
