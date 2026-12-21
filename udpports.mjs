// Optional fixed UDP port range for ICE host sockets, e.g. AGENT_CHAT_UDP_PORTS=50000-50019, so a
// firewall rule can allow ports instead of the host program's versioned path. Unset keeps random ports.
export const PORTS_ENV = 'AGENT_CHAT_UDP_PORTS';
const MAX_SIZE = 1000;

// Returns {range: [min, max], label} when set and valid, {error} when invalid, or undefined when unset.
export function parsePortRange(value) {
  if (value === undefined || String(value).trim() === '') return;
  const m = /^\s*(\d{1,5})\s*-\s*(\d{1,5})\s*$/.exec(String(value));
  const min = Number(m?.[1]), max = Number(m?.[2]);
  // werift requires a range of at least two ports.
  if (!m || min < 1024 || max > 65535 || min >= max || max - min + 1 > MAX_SIZE)
    return {error: `${PORTS_ENV} must be a range of 2 to ${MAX_SIZE} ports between 1024 and 65535, such as 50000-50019`};
  return {range: [min, max], label: `${min}-${max}`};
}

// Runs gathers one at a time: werift probes a free port before binding it, so concurrent
// gathers in one range could otherwise pick the same port.
export function serialize() {
  let tail = Promise.resolve();
  return task => {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  };
}
