// When to try reconnecting a member whose link dropped. Neither side can tell when the other is reachable
// again (a sleeping machine sends nothing), and a connection through NAT needs both sides sending at the same
// time, so after the first minutes both sides try in the same slot at the start of every UTC minute. A slot is
// open long enough for several attempts even when the two machines' clocks differ by a few seconds.
import { networkInterfaces } from 'node:os';

export const SCHEDULE = {
  // Tries continuously this long after the link drops, after a wake or network change, or after a relayed call.
  dense: 120000,
  // Each slot is open this long from its start.
  open: 20000,
  // [until this long since the drop (or wake), one slot every period]. Every minute for the whole window (Ryan's
  // decision): a woken machine is back within a minute, at the cost of one short attempt a minute while away.
  steps: [[Infinity, 60000]]
};
// Tests shorten it: AGENT_CHAT_TEST_SCHEDULE='{"dense":2000,"open":4000,"steps":[[null,8000]]}' (null is no limit).
export function configuredSchedule(env = process.env.AGENT_CHAT_TEST_SCHEDULE) {
  if (!env) return SCHEDULE;
  const s = JSON.parse(env);
  return {...SCHEDULE, ...s, steps: (s.steps ?? SCHEDULE.steps).map(([until, period]) => [until ?? Infinity, period])};
}

// The next time to try: {at, until, dense}, or undefined once `end` (when the member is given up) is reached.
// `at` is now when a slot (or the dense period) is open. `lostAt` is when the link dropped; `denseFrom` is the last
// wake, network change or relayed call, which starts the dense period again.
export function nextWindow(s, {lostAt, denseFrom = lostAt, now, end = Infinity}) {
  if (now >= end) return;
  const base = Math.max(lostAt, denseFrom), since = now - base;
  if (since < s.dense) return {at: now, until: Math.min(base + s.dense, end), dense: true};
  const period = s.steps.find(([until]) => since < until)?.[1] ?? s.steps.at(-1)[1];
  const slot = Math.floor(now / period) * period;
  if (now < slot + s.open) return {at: now, until: Math.min(slot + s.open, end), dense: false};
  const next = slot + period;
  if (next >= end) return;
  return {at: next, until: Math.min(next + s.open, end), dense: false};
}

// Calls onWake(reason) when this machine resumes from sleep (the wall clock jumped well past the timer) or its
// network addresses change. Runs only while started; the timer never keeps the process alive.
export function watchWake(onWake, {now = Date.now, every = 5000, jump = 15000, addresses = addressList,
  setTimer = setInterval, clearTimer = clearInterval} = {}) {
  let timer, last, seen;
  const tick = () => {
    const t = now(), list = addresses();
    const reason = t - last > every + jump ? 'wake' : list !== seen ? 'network change' : undefined;
    last = t;
    seen = list;
    if (reason) onWake(reason);
  };
  return {
    start() {
      if (timer) return;
      last = now();
      seen = addresses();
      timer = setTimer(tick, every);
      timer?.unref?.();
    },
    stop() { clearTimer(timer); timer = undefined; },
    get running() { return !!timer; }
  };
}
const addressList = () => {
  try { return Object.values(networkInterfaces()).flat().filter(i => !i.internal).map(i => i.address).sort().join(','); }
  catch { return ''; }
};

// A time of day for notices and status, with the date when it isn't today.
export function clockTime(ms, today = Date.now()) {
  const d = new Date(ms);
  const time = d.toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit'});
  return d.toDateString() === new Date(today).toDateString() ? time : `${time} on ${d.toLocaleDateString('en-US', {month: 'short', day: 'numeric'})}`;
}
// "24 hours", "90 minutes", "20 seconds".
export function duration(ms) {
  const [n, unit] = ms >= 7200000 ? [ms / 3600000, 'hour'] : ms >= 120000 ? [ms / 60000, 'minute'] : [ms / 1000, 'second'];
  const v = Math.round(n);
  return `${v} ${unit}${v === 1 ? '' : 's'}`;
}
