import dgram from 'node:dgram';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dataRoot } from './datadir.mjs';

// Optional fixed UDP port range for ICE host sockets, e.g. AGENT_CHAT_UDP_PORTS=50000-50019, so a
// firewall rule can allow ports instead of the host program's versioned path.
export const PORTS_ENV = 'AGENT_CHAT_UDP_PORTS';
// The executable that owns Agent Chat's ICE sockets, which the Windows firewall rule is scoped to. In the
// desktop app the extension runs as `<versioned cli dir>\copilot.exe extension_bootstrap.mjs` and the server
// is a worker thread in that process, so this is the versioned copilot.exe; with `node server.mjs --owner`
// it is that node.exe. Every firewall check compares against this one value.
export const socketOwner = () => process.execPath;
export const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const MAX_SIZE = 1000;
// The range `/agent-chat firewall allow` opens on Windows when AGENT_CHAT_UDP_PORTS is unset: below the
// Windows dynamic range (49152+), so other programs' random ports never land in it.
export const DEFAULT_RANGE = '42800-42863';
export const SETUP_SOURCE = 'firewall setup';
export const WINDOWS_DEFAULT = 'Windows default';
export const setupPath = () => join(dataRoot(), 'firewall.json');

// The range for new ICE sockets: AGENT_CHAT_UDP_PORTS wins, then the range recorded by the Windows
// firewall setup, then DEFAULT_RANGE on Windows even before any setup, so a rule added later also covers
// sockets that already exist (a pending invite or join). Other platforms otherwise use random ports. Read on every new link so setup or removal
// applies without a restart, in every Agent Chat process for this user.
export function configuredPorts(env = process.env, path = setupPath(), platform = process.platform) {
  const fromEnv = parsePortRange(env[PORTS_ENV]);
  if (fromEnv) return {...fromEnv, source: PORTS_ENV};
  let saved, program;
  try { const data = JSON.parse(readFileSync(path, 'utf8')); saved = parsePortRange(data.range); program = data.program; } catch {}
  // program: set only for an older rule scoped to the host executable, which a Copilot update makes stop matching.
  if (saved?.range) return {...saved, source: SETUP_SOURCE, ...(typeof program === 'string' && {program})};
  if (platform === 'win32') return {...parsePortRange(DEFAULT_RANGE), source: WINDOWS_DEFAULT};
}

// Local ports of links still connecting that lie outside range: a firewall rule for range cannot reach them.
export const outsideRange = (ports, [min, max]) => ports.filter(p => p < min || p > max);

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

const attempt = (create, address, port) => new Promise(resolve => {
  const socket = create();
  const fail = () => { try { socket.close(); } catch {} resolve(undefined); };
  socket.once('error', fail);
  try { socket.bind({address, port}, () => { socket.off('error', fail); resolve(socket); }); }
  catch { fail(); }
});

// Binds a new socket from create() to address on a free port in range and returns it.
// Scans down from the top because werift scans up from the bottom for ICE sockets, so these
// short-lived helper sockets rarely take a port ICE wants next. Callers hold the gather lock.
export async function bindInRange(create, address, [min, max]) {
  for (let port = max; port >= min; port--) {
    if (address !== '0.0.0.0') {
      // Windows lets a specific bind coexist with a wildcard socket and take its traffic: skip
      // ports any wildcard socket, such as another link's ICE socket, already holds.
      const probe = await attempt(create, '0.0.0.0', port);
      if (!probe) continue;
      await new Promise(r => probe.close(r));
    }
    const socket = await attempt(create, address, port);
    if (socket) return socket;
  }
  throw Error(`No free UDP port in ${PORTS_ENV}`);
}

// Sets ice[0], the first port werift tries for new ICE sockets (it scans up to ice[1]), to the first free
// port found scanning [min, max] cyclically from a random port, so every port in the range is equally likely
// and hosts sharing one range behind the same router rarely bind, and get mapped to, the same port. werift
// scans only upwards, so the wrap happens here; it binds the returned port, even max ([max, max] gathers
// fine). With no free port it starts at min, and werift reports the full range. Call under the gather lock.
export async function randomizeStart(ice, [min, max], {random = Math.random, free = port => attempt(() => dgram.createSocket('udp4'), '0.0.0.0', port).then(s => s ? new Promise(r => s.close(() => r(true))) : false)} = {}) {
  const size = max - min + 1;
  const offset = Math.min(size - 1, Math.floor(random() * size));
  ice[0] = min;
  ice[1] = max;
  for (let i = 0; i < size; i++) {
    const port = min + (offset + i) % size;
    if (await free(port)) { ice[0] = port; break; }
  }
  return ice[0];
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
