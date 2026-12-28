import dgram from 'node:dgram';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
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

const LOOPBACK = '127.0.0.1', ANY = '0.0.0.0';
const udp = address => dgram.createSocket(address.includes(':') ? 'udp6' : 'udp4');
// Resolves to the bound socket, or to the error code.
const bind = (create, address, port) => new Promise(resolve => {
  const socket = create(address);
  const fail = e => { try { socket.close(); } catch {} resolve(e?.code ?? 'EUNKNOWN'); };
  socket.once('error', fail);
  try { socket.bind({address, port}, () => { socket.off('error', fail); resolve(socket); }); }
  catch (e) { fail(e); }
});
const close = socket => new Promise(resolve => socket.close(() => resolve()));
const bound = result => typeof result !== 'string';
// The addresses ICE binds a socket to, one each.
const hostAddresses = () => Object.values(networkInterfaces()).flat()
  .filter(a => a && !a.internal && !/^(169\.254\.|fe80:)/i.test(a.address)).map(a => a.address);

// Every Agent Chat process on this computer holds 127.0.0.1:port from before it checks and binds a port until the
// link using it has ended, so two of them cannot both find one free and then collide, and a link that is being
// resumed keeps its port while no ICE socket is bound to it. ICE never binds the loopback address itself.
const guard = async port => { const socket = await bind(udp, LOOPBACK, port); return bound(socket) ? socket : undefined; };
// Windows lets a wildcard socket and a socket bound to one address share a port, so neither shows whether the
// other holds it: both have to be tried. Elsewhere a wildcard socket already makes the guard fail.
const wildcardFree = async port => {
  if (process.platform !== 'win32') return true;
  const socket = await bind(udp, ANY, port);
  if (bound(socket)) await close(socket);
  return bound(socket);
};

const releaser = held => { let done; held.unref(); return () => done ??= close(held); };
// Holds port against every other Agent Chat link without checking whether an ICE socket is bound to it, such as
// this link's own. Returns a function that ends the hold, or undefined if another link holds it.
export async function holdPort(port) {
  const held = await guard(port);
  return held && releaser(held);
}
// Holds port if ICE can also bind it on every one of addresses. Returns as holdPort does.
export async function claimPort(port, addresses = hostAddresses()) {
  const held = await guard(port);
  if (!held) return;
  let free = await wildcardFree(port);
  for (const address of addresses) {
    if (!free) break;
    const socket = await bind(udp, address, port);
    if (bound(socket)) await close(socket);
    // An address that just went away says nothing about the port.
    else if (['EADDRINUSE', 'EACCES'].includes(socket)) free = false;
  }
  if (free) return releaser(held);
  await close(held);
}

// Binds a new socket from create() to address on a free port in range and returns it.
// Scans down from the top; ICE starts at a random port. Callers hold the gather lock.
export async function bindInRange(create, address, [min, max]) {
  for (let port = max; port >= min; port--) {
    const held = address === LOOPBACK ? undefined : await guard(port);
    if (!held && address !== LOOPBACK) continue;
    // Outside Windows a wildcard socket cannot be bound while the guard is.
    if (held && address === ANY) await close(held);
    try {
      if (address !== ANY && !await wildcardFree(port)) continue;
      const socket = await bind(create, address, port);
      if (bound(socket)) return socket;
    } finally { if (held && address !== ANY) await close(held); }
  }
  throw Error(`No free UDP port in ${PORTS_ENV}`);
}

// Sets ice, the port range werift reads when it binds ICE sockets, to the first port that can be claimed scanning
// [min, max] cyclically from a random port, so every port in the range is equally likely and hosts sharing one
// range behind the same router rarely bind, and get mapped to, the same port. Returns a function that ends the
// claim, to be called once the link has ended. Call under the gather lock.
export async function claimRandom(ice, [min, max], {random = Math.random, claim = claimPort} = {}) {
  const size = max - min + 1;
  const offset = Math.min(size - 1, Math.floor(random() * size));
  for (let i = 0; i < size; i++) {
    const port = min + (offset + i) % size;
    const release = await claim(port);
    if (release) { ice[0] = ice[1] = port; return release; }
  }
  throw Error('port not found');
}

// Runs gathers one at a time, so gathers in one process do not compete for the same ports.
export function serialize() {
  let tail = Promise.resolve();
  return task => {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  };
}
