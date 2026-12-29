import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SCHEDULE, configuredSchedule, duration, nextWindow, watchWake } from './reconnect.mjs';

const MIN = 60000, HOUR = 3600000;
// A drop at 4:43:10 AM UTC on some day, well clear of any slot boundary.
const day = Date.UTC(2026, 11, 26), lostAt = day + 4 * HOUR + 43 * MIN + 10000;

test('retries continuously at first, then in short slots aligned to the UTC clock', () => {
  const w = nextWindow(SCHEDULE, {lostAt, now: lostAt + 1000});
  assert.deepEqual(w, {at: lostAt + 1000, until: lostAt + 2 * MIN, dense: true});
  // 4:45:30: the 4:45 slot closed at 4:45:20, so the next is 4:46.
  const at = day + 4 * HOUR + 45 * MIN + 30000;
  assert.deepEqual(nextWindow(SCHEDULE, {lostAt, now: at}), {at: day + 4 * HOUR + 46 * MIN, until: day + 4 * HOUR + 46 * MIN + 20000, dense: false});
  // Inside a slot it is open now, until the slot closes.
  const inSlot = day + 4 * HOUR + 46 * MIN + 5000;
  assert.deepEqual(nextWindow(SCHEDULE, {lostAt, now: inSlot}), {at: inSlot, until: day + 4 * HOUR + 46 * MIN + 20000, dense: false});
});

test('slots stay a minute apart for the whole window, and overlap despite a few seconds of clock difference', () => {
  for (const since of [5 * MIN, 2 * HOUR, 23 * HOUR + 59 * MIN]) {
    const w = nextWindow(SCHEDULE, {lostAt, now: lostAt + since});
    // The slot starts on the minute; inside an open one the attempt is now.
    assert.equal((w.until - SCHEDULE.open) % MIN, 0);
    assert.ok(w.at - (lostAt + since) <= MIN && w.until - w.at <= SCHEDULE.open);
  }
  // Each side opens its slot by its own clock; with the other's 5 s ahead they still share 15 s, which holds several
  // attempts (the offering side's last 5 s, the answering side's at most the rest of the slot).
  const t = lostAt + 3 * HOUR + 20000, mine = nextWindow(SCHEDULE, {lostAt, now: t}), theirs = nextWindow(SCHEDULE, {lostAt, now: t + 5000});
  const shared = Math.min(mine.until, theirs.until - 5000) - Math.max(mine.at, theirs.at - 5000);
  assert.ok(shared >= 15000, `${shared} ms shared`);
});

test('a wake starts the continuous retries again, and the end stops them', () => {
  const now = lostAt + 3 * HOUR;
  assert.equal(nextWindow(SCHEDULE, {lostAt, now}).dense, false);
  assert.deepEqual(nextWindow(SCHEDULE, {lostAt, denseFrom: now - 1000, now}), {at: now, until: now + 2 * MIN - 1000, dense: true});
  // Never past the end, and nothing once it is reached or the next slot would start after it.
  assert.equal(nextWindow(SCHEDULE, {lostAt, now: lostAt + 1000, end: lostAt + 60000}).until, lostAt + 60000);
  assert.equal(nextWindow(SCHEDULE, {lostAt, now: lostAt + 24 * HOUR, end: lostAt + 24 * HOUR}), undefined);
  assert.equal(nextWindow(SCHEDULE, {lostAt, now: day + 6 * HOUR + 21000, end: day + 6 * HOUR + 50000}), undefined);
});

test('a test schedule is read from the environment', () => {
  assert.equal(configuredSchedule(undefined), SCHEDULE);
  assert.deepEqual(configuredSchedule('{"dense":2000,"open":4000,"steps":[[null,8000]]}'), {dense: 2000, open: 4000, steps: [[Infinity, 8000]]});
});

test('the wake watcher reports a clock jump or an address change, and only while started', () => {
  let t = 1000, list = 'a', tick;
  const woke = [];
  const w = watchWake(reason => woke.push(reason), {now: () => t, addresses: () => list,
    setTimer: f => (tick = f, {}), clearTimer: () => { tick = undefined; }});
  w.start();
  assert.equal(w.running, true);
  t += 5000; tick();
  assert.deepEqual(woke, []);
  // The machine slept: the next tick comes 40 minutes late.
  t += 40 * MIN; tick();
  t += 5000; list = 'b'; tick();
  t += 5000; tick();
  assert.deepEqual(woke, ['wake', 'network change']);
  w.stop();
  assert.equal(w.running, false);
  assert.equal(tick, undefined);
});

test('durations read naturally', () => {
  assert.equal(duration(24 * HOUR), '24 hours');
  assert.equal(duration(90 * MIN), '90 minutes');
  assert.equal(duration(30000), '30 seconds');
  assert.equal(duration(1000), '1 second');
});
