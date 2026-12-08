import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { viewReads } from "../src/app.tsx";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** A read that takes `ms`; `at` has when each began. */
function slow(ms: number) {
  const at: number[] = [];
  const t0 = performance.now();
  return { at, read: () => (at.push(performance.now() - t0), new Promise<void>((r) => setTimeout(r, ms))) };
}

test("a view is read 250 ms after the last entry", async () => {
  const s = slow(10);
  const r = viewReads(s.read);
  r.entry();
  await vi.advanceTimersByTimeAsync(200);
  r.entry(); // pushes it back
  await vi.advanceTimersByTimeAsync(249);
  expect(s.at).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(s.at).toEqual([450]);
});

test("entries during a read start no second read; one more follows it", async () => {
  const s = slow(1000);
  const r = viewReads(s.read);
  r.entry();
  await vi.advanceTimersByTimeAsync(250); // reading from 250 to 1250
  for (let i = 0; i < 3; i++) {
    r.entry();
    await vi.advanceTimersByTimeAsync(300);
  }
  expect(s.at).toEqual([250]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(s.at).toEqual([250, 5250]); // 4 × 1,000 ms after the first ended, and only once
});

test("the next read waits 4 × the last read's time, and 250 ms when that is less", async () => {
  const s = slow(180);
  const r = viewReads(s.read);
  r.entry();
  await vi.advanceTimersByTimeAsync(430); // read 250 to 430
  r.entry();
  await vi.advanceTimersByTimeAsync(719);
  expect(s.at).toEqual([250]);
  await vi.advanceTimersByTimeAsync(1);
  expect(s.at).toEqual([250, 1150]); // 430 + 720

  const q = slow(10);
  const f = viewReads(q.read);
  f.entry();
  await vi.advanceTimersByTimeAsync(260);
  f.entry();
  await vi.advanceTimersByTimeAsync(250);
  expect(q.at).toEqual([250, 510]);
});

test("the run's end doesn't wait 4 × the last read: 250 ms on, or straight after the read in flight", async () => {
  const s = slow(1000);
  const r = viewReads(s.read);
  r.entry();
  await vi.advanceTimersByTimeAsync(1300); // read 250 to 1250; the next is due at 5250
  r.entry(true);
  await vi.advanceTimersByTimeAsync(249);
  expect(s.at).toEqual([250]);
  await vi.advanceTimersByTimeAsync(1);
  expect(s.at).toEqual([250, 1550]);

  const q = slow(1000);
  const f = viewReads(q.read);
  f.entry();
  await vi.advanceTimersByTimeAsync(700); // reading from 250 to 1250
  f.entry(true);
  f.entry(); // a later entry doesn't put the wait back
  await vi.advanceTimersByTimeAsync(549);
  expect(q.at).toEqual([250]);
  await vi.advanceTimersByTimeAsync(1);
  expect(q.at).toEqual([250, 1250]);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(q.at).toEqual([250, 1250]); // and nothing after it
});

test("a read that fails is over too, and stop ends it", async () => {
  let n = 0;
  const r = viewReads(() => (n++, Promise.reject(new Error("offline"))));
  r.entry();
  await vi.advanceTimersByTimeAsync(250);
  r.entry();
  await vi.advanceTimersByTimeAsync(250);
  expect(n).toBe(2);
  r.entry();
  r.stop();
  r.entry();
  await vi.advanceTimersByTimeAsync(5000);
  expect(n).toBe(2);
});
