import dgram from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { bindInRange } from './udpports.mjs';

// Best-effort UPnP IGD port mapping so peers behind symmetric NAT can reach our server-reflexive candidate.
// Discovery is bound per interface because multi-homed hosts (hotspot, Hyper-V, VPN adapters) may
// otherwise send the multicast search out of the wrong adapter or hear their own local gateway service.
const SSDP = {address: '239.255.255.250', port: 1900};
const WAN = /urn:schemas-upnp-org:service:WAN(IP|PPP)Connection:\d/;
const DEVICES = ['urn:schemas-upnp-org:device:InternetGatewayDevice:1', 'urn:schemas-upnp-org:device:InternetGatewayDevice:2'];
const WILDCARD = new Set(['0.0.0.0', '::']);

const ipv4 = s => typeof s === 'string' && /^(\d{1,3})(\.\d{1,3}){3}$/.test(s) && s.split('.').every(n => Number(n) <= 255);
const toInt = s => s.split('.').reduce((n, part) => (n << 8 | Number(part)) >>> 0, 0);
export const sameSubnet = (a, b, mask) => ipv4(a) && ipv4(b) && ipv4(mask) &&
  ((toInt(a) & toInt(mask)) >>> 0) === ((toInt(b) & toInt(mask)) >>> 0);
// Interface names and device strings come from the OS or the LAN: keep them short, printable data.
const label = (s, max = 64) => String(s ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, max) || undefined;
const model = s => String(s ?? '').replace(/[^A-Za-z0-9 ._()+-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 48) || undefined;

export function localInterfaces(all = networkInterfaces()) {
  const result = [];
  for (const [name, addresses] of Object.entries(all))
    for (const a of addresses ?? [])
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && ipv4(a.address) && !a.address.startsWith('169.254.'))
        result.push({name: label(name) ?? 'unnamed', address: a.address, netmask: a.netmask});
  return result;
}

// Interfaces behind our ICE sockets first, in candidate order, then every other IPv4 interface.
export function orderInterfaces(locals, preferred) {
  const rank = a => { const i = preferred.indexOf(a.address); return i < 0 ? preferred.length : i; };
  return [...locals].sort((a, b) => rank(a) - rank(b));
}

// With a fixed port range (ports: {range, lock}), helper sockets bind inside it while holding
// the ICE gather lock, so every UDP socket Agent Chat opens stays in the configured range.
const udp4 = () => dgram.createSocket({type: 'udp4', reuseAddr: false});
async function helperSockets(addresses, ports) {
  if (!ports?.range) return addresses.map(address => {
    const socket = udp4();
    return new Promise(resolve => {
      socket.once('error', () => { try { socket.close(); } catch {} resolve(undefined); });
      socket.bind({address, port: 0}, () => resolve(socket));
    });
  });
  const bound = await ports.lock(async () => {
    const result = [];
    for (const address of addresses) result.push(await bindInRange(udp4, address, ports.range).catch(() => undefined));
    return result;
  });
  return bound.map(s => Promise.resolve(s));
}

// The local address the OS would use toward host; a connected UDP socket sends nothing.
export async function routeSource(host, ports) {
  const [pending] = await helperSockets(['0.0.0.0'], ports);
  const s = await pending;
  if (!s) return undefined;
  return new Promise(resolve => {
    const done = value => { try { s.close(); } catch {} resolve(value); };
    s.on('error', () => done(undefined));
    try { s.connect(9, host, () => { try { done(s.address().address); } catch { done(undefined); } }); }
    catch { done(undefined); }
  });
}

// Sends M-SEARCH from a socket bound to each interface, resending every interval until timeout.
// Each new reply goes to onResponse(response, stop); the search ends early only when the caller
// calls stop, so an unusable reply heard first cannot end it. Returns [{location, local}].
export async function search(locals, {timeout = 2500, interval = 800, onResponse = () => {}, target = SSDP, ports} = {}) {
  const bindings = await helperSockets(locals.map(l => l.address), ports);
  return new Promise(resolve => {
    const sockets = [], responses = [];
    let finished = false, rounds = 0;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearInterval(resend);
      for (const {socket} of sockets) try { socket.close(); } catch {}
      for (const b of bindings) b.then(s => { try { s?.close(); } catch {} });
      resolve(responses);
    };
    const timer = setTimeout(finish, timeout);
    const message = st => Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP.address}:${SSDP.port}\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: ${st}\r\n\r\n`);
    const sendAll = () => {
      rounds++;
      for (const {socket, ready} of sockets) if (ready()) for (const st of DEVICES) socket.send(message(st), target.port, target.address, () => {});
    };
    for (const [i, local] of locals.entries()) bindings[i].then(socket => {
      if (!socket || finished) return;
      let bound = true;
      sockets.push({socket, ready: () => bound});
      socket.on('error', () => { bound = false; try { socket.close(); } catch {} });
      socket.on('message', m => {
        const location = /^location:\s*(\S+)/im.exec(m.toString('latin1'))?.[1];
        if (!location || responses.some(r => r.location === location && r.local === local)) return;
        const response = {location, local};
        responses.push(response);
        try { onResponse(response, finish); } catch {}
      });
      try {
        if (target === SSDP) {
          socket.setMulticastInterface(local.address);
          // Never hear this host's own SSDP service, such as a hotspot's gateway.
          socket.setMulticastLoopback(false);
          socket.setMulticastTTL(2);
        }
        for (const st of DEVICES) socket.send(message(st), target.port, target.address, () => {});
      } catch { bound = false; try { socket.close(); } catch {} }
    });
    const resend = setInterval(() => { if (rounds < 2) sendAll(); }, interval);
    if (!locals.length) finish();
  });
}

class UpnpError extends Error {
  constructor(message, code, description) { super(message); this.code = code; this.description = description; }
}

export function soapFault(status, text) {
  const code = Number(/<errorCode>\s*(\d{1,4})\s*<\/errorCode>/i.exec(text)?.[1]) || undefined;
  const description = model(/<errorDescription>([^<]*)</i.exec(text)?.[1]);
  return new UpnpError(code ? `UPnP error ${code}` : `HTTP ${status}`, code, description);
}

async function readCapped(res, limit = 262144) {
  const text = await res.text();
  if (text.length > limit) throw Error('Response too large');
  return text;
}

export function createUpnp({interfaces = localInterfaces, find = search, fetch: request = fetch, route = routeSource,
  now = Date.now, positiveTtl = 600000, negativeTtl = 30000} = {}) {
  let cache, inflight;
  let last = {enabled: process.env.AGENT_CHAT_UPNP !== '0', state: 'not attempted'};

  // A gateway must be a different host on the receiving interface's subnet, with a WAN control URL on that host.
  // Returns {gateway} or {ignored: reason}; reasons never include addresses or URLs.
  async function describe({location, local}, locals) {
    let url;
    try { url = new URL(location); } catch { return {ignored: 'invalid location'}; }
    if (url.protocol !== 'http:' || !ipv4(url.hostname)) return {ignored: 'invalid location'};
    if (locals.some(l => l.address === url.hostname)) return {ignored: 'self'};
    if (local.netmask && !sameSubnet(url.hostname, local.address, local.netmask)) return {ignored: 'off-subnet'};
    let xml;
    try {
      const res = await request(url.href, {signal: AbortSignal.timeout(2000), redirect: 'error'});
      if (!res.ok) return {ignored: 'description unavailable'};
      xml = await readCapped(res);
    } catch { return {ignored: 'description unavailable'}; }
    let offHost = false;
    for (const svc of xml.split(/<service>/i).slice(1)) {
      const type = /<serviceType>([^<]+)/i.exec(svc)?.[1]?.trim();
      const ctl = /<controlURL>([^<]+)/i.exec(svc)?.[1]?.trim();
      if (!type || !ctl || !WAN.test(type)) continue;
      const control = new URL(ctl, url);
      if (control.protocol !== 'http:' || control.hostname !== url.hostname) { offHost = true; continue; }
      return {gateway: {type, url: control.href, local, service: WAN.exec(type)[0].split(':').slice(-2).join(':'),
        model: model([/<manufacturer>([^<]*)/i.exec(xml)?.[1], /<modelName>([^<]*)/i.exec(xml)?.[1]].filter(Boolean).join(' '))}};
    }
    return {ignored: offHost ? 'control URL on another host' : 'no WAN service'};
  }

  async function discover(preferred, ports) {
    const locals = interfaces();
    const searched = orderInterfaces(locals, preferred);
    if (!searched.length) return {gateway: null, searched, reason: 'no IPv4 network interfaces'};
    const wanted = new Set(preferred.filter(a => locals.some(l => l.address === a)));
    const checks = [], usable = [], ignored = [];
    // Each reply is fully validated, including its description, before it may end the search.
    const responses = await find(searched, {ports, onResponse(response, stop) {
      checks.push(describe(response, locals).catch(() => ({ignored: 'description unavailable'})).then(result => {
        if (result.gateway) {
          usable.push(result.gateway);
          if (!wanted.size || wanted.has(response.local.address)) stop();
        } else if (!ignored.some(i => i.reason === result.ignored && i.interface === response.local.name))
          ignored.push({interface: response.local.name, reason: result.ignored});
      }));
    }});
    await Promise.all(checks);
    usable.sort((a, b) => searched.indexOf(a.local) - searched.indexOf(b.local));
    const extra = ignored.length ? {ignored} : {};
    if (usable.length) return {gateway: usable[0], searched, ...extra};
    return {gateway: null, searched, reason: responses.length ? 'no usable gateway answered' : 'no gateway answered', ...extra};
  }

  async function findGateway(preferred, ports) {
    const t = now();
    if (cache && t < cache.until && (cache.gateway ? interfaces().some(l => l.address === cache.gateway.local.address)
      : preferred.every(a => cache.preferred.includes(a)))) return cache;
    inflight ??= discover(preferred, ports).then(result => {
      cache = {...result, preferred, until: now() + (result.gateway ? positiveTtl : negativeTtl)};
      return cache;
    }).finally(() => { inflight = undefined; });
    return inflight;
  }

  async function soap(g, action, body) {
    const res = await request(g.url, {method: 'POST', signal: AbortSignal.timeout(2000), redirect: 'error',
      headers: {'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${g.type}#${action}"`},
      body: `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ` +
        `s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${g.type}">${body}` +
        `</u:${action}></s:Body></s:Envelope>`});
    const text = await readCapped(res);
    if (!res.ok) throw soapFault(res.status, text);
    return text;
  }

  const none = {ports: [], release() {}};
  const report = (state, extra = {}) => { last = {enabled: true, state, checkedAt: new Date(now()).toISOString(), ...extra}; };

  // candidates: werift local candidates; helperPorts: optional {range, lock} for discovery sockets.
  // onChecked(ports): called once before adding mappings with external ports another mapping already owns.
  // Returns a release function and the mapped external ports.
  // renew: add the mapping again even if the router already sends the port to this host, which extends its lease.
  async function mapReflexive(candidates, {lease = 900, helperPorts, onChecked, renew = false} = {}) {
    if (process.env.AGENT_CHAT_UPNP === '0') { last = {enabled: false, state: 'disabled'}; return none; }
    const srflx = candidates.filter(c => c.type === 'srflx' && c.transport?.toLowerCase() === 'udp' &&
      ipv4(c.host) && c.port && c.relatedPort && (ipv4(c.relatedAddress) || WILDCARD.has(c.relatedAddress)));
    if (!srflx.length) { report('no server-reflexive candidate'); return none; }
    // A wildcard ICE socket sends from whichever interface the OS routes through.
    const bases = await Promise.all(srflx.map(c => WILDCARD.has(c.relatedAddress) ?     route(c.host, helperPorts) : c.relatedAddress));
    const preferred = [...new Set(bases.filter(ipv4))];
        const found = await findGateway(preferred, helperPorts);
    const searched = found.searched.map(l => l.name);
    const nameOf = address => interfaces().find(l => l.address === address)?.name ?? 'unknown interface';
    const g = found.gateway;
    const ignored = found.ignored ? {ignored: structuredClone(found.ignored)} : {};
    if (!g) { report('no gateway', {searched, reason: found.reason, ...ignored}); return none; }
    let external;
    try { external = /<NewExternalIPAddress>([^<]+)/i.exec(await soap(g, 'GetExternalIPAddress', ''))?.[1]?.trim(); } catch {}
    // Who the router sends an external UDP port to: {client, port}, null when unmapped (714), or undefined
    // when the router cannot say. Status names the owner without full addresses.
    async function lookup(port) {
      try {
        const text = await soap(g, 'GetSpecificPortMappingEntry', `<NewRemoteHost></NewRemoteHost><NewExternalPort>${port}</NewExternalPort><NewProtocol>UDP</NewProtocol>`);
        const client = /<NewInternalClient>([^<]+)/i.exec(text)?.[1]?.trim();
        const internal = Number(/<NewInternalPort>(\d+)/i.exec(text)?.[1]);
        return ipv4(client) && internal ? {client, port: internal} : undefined;
      } catch (e) { return e.code === 714 ? null : undefined; }
    }
    const owner = (found, base) => found.client === base ? 'this host' : `another LAN host (.${found.client.split('.').pop()})`;
    const ports = [], added = [], mappings = [], pending = [];
    for (const [i, c] of srflx.entries()) {
      const entry = {externalPort: c.port, internalPort: c.relatedPort, interface: bases[i] ? nameOf(bases[i]) : 'unknown interface'};
      if (mappings.some(m => m.externalPort === c.port)) continue;
      mappings.push(entry);
      if (bases[i] !== g.local.address) { entry.result = 'skipped'; entry.reason = 'ICE socket is not on the gateway interface'; continue; }
      if (external && c.host !== external) { entry.result = 'skipped'; entry.reason = 'reflexive address is not the gateway external address (another NAT in the path)'; continue; }
      // Never take over another host's mapping: with a port-preserving router, two LAN hosts in the same
      // range can bind the same local port, and that host's mapping receives what peers send to this port.
      const before = await lookup(c.port);
      if (before && (before.client !== bases[i] || before.port !== c.relatedPort)) {
        Object.assign(entry, {result: 'conflict', internalClient: owner(before, bases[i]), srflxReachable: false,
          reason: 'the router already sends this external port to another mapping, so peers cannot reach this candidate through it'});
        continue;
      }
      // Already sent to this ICE socket by an entry this host did not create here: use it, never claim it, so
      // release leaves it to whoever made it.
      if (before && !renew) {
        Object.assign(entry, {result: 'mapped', internalClient: 'this host', existing: true});
        ports.push(c.port);
        continue;
      }
      pending.push({entry, c, base: bases[i]});
    }
    // The caller may leave these candidates out of its code (returns true); adding and verifying the rest
    // finishes later. A conflict found only after adding is reported but the candidate was already advertised.
    const conflicts = mappings.filter(m => m.result === 'conflict');
    if (onChecked?.(conflicts.map(m => m.externalPort)) && conflicts.length)
      for (const m of conflicts) m.candidate = 'left out of the invitation or join code';
    for (const {entry, c, base} of pending) {
      try {
        await soap(g, 'AddPortMapping', `<NewRemoteHost></NewRemoteHost><NewExternalPort>${c.port}</NewExternalPort>` +
          `<NewProtocol>UDP</NewProtocol><NewInternalPort>${c.relatedPort}</NewInternalPort>` +
          `<NewInternalClient>${base}</NewInternalClient><NewEnabled>1</NewEnabled>` +
          `<NewPortMappingDescription>agent-chat</NewPortMappingDescription><NewLeaseDuration>${lease}</NewLeaseDuration>`);
      } catch (e) {
        entry.result = 'failed';
        if (e.code) entry.errorCode = e.code;
        entry.error = e.description ?? (e instanceof UpnpError ? e.message : e.name === 'TimeoutError' ? 'timed out' : 'request failed');
        continue;
      }
      // Counted as mapped only when the router confirms it points at this ICE socket.
      const after = await lookup(c.port);
      if (after && after.client === base && after.port === c.relatedPort) {
        Object.assign(entry, {result: 'mapped', internalClient: 'this host'});
        ports.push(c.port);
        added.push(c.port);
      } else if (after) {
        Object.assign(entry, {result: 'conflict', internalClient: owner(after, base), srflxReachable: false,
          reason: 'the router kept or set a different target for this external port'});
      } else {
        Object.assign(entry, {result: 'unverified', reason: 'the router did not report the mapping after adding it'});
        added.push(c.port);
      }
    }
    const failed = mappings.some(m => ['failed', 'conflict'].includes(m.result));
    report(ports.length ? (ports.length === mappings.length ? 'mapped' : 'partially mapped') : failed ? 'mapping failed' : 'not mapped', {
      searched, gateway: {interface: g.local.name, service: g.service, ...(g.model && {model: g.model})},
      externalAddressMatches: external ? srflx.some(c => c.host === external) : 'unknown', mappings, ...ignored});
    // Only mappings this host added are deleted, and only while the router still sends the port to this host:
    // a lease that expired may since have been given to another LAN host.
    const targets = new Map(srflx.map((c, i) => [c.port, {client: bases[i], port: c.relatedPort}]));
    return {ports, release() {
      for (const port of added) void (async () => {
        const now = await lookup(port);
        const mine = targets.get(port);
        // Deleted only when the router confirms it still targets this ICE socket; if it cannot say, the
        // 15-minute lease is left to expire rather than risk removing another host's entry.
        if (!now || now.client !== mine.client || now.port !== mine.port) return;
        await soap(g, 'DeletePortMapping', `<NewRemoteHost></NewRemoteHost><NewExternalPort>${port}</NewExternalPort><NewProtocol>UDP</NewProtocol>`);
      })().catch(() => {});
    }};
  }

  return {mapReflexive, status: () => structuredClone(last)};
}

const shared = createUpnp();
export const mapReflexive = shared.mapReflexive;
export const upnpStatus = shared.status;

// Removes server-reflexive candidates on the given external ports from an SDP, so peers are not told to use
// a port the router sends to another host.
export function dropReflexive(sdp, ports) {
  if (!sdp || !ports?.length) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  return sdp.split(eol).filter(line => {
    const m = /^a=candidate:\S+ \d+ udp \d+ \S+ (\d+) typ srflx\b/i.exec(line);
    return !(m && ports.includes(Number(m[1])));
  }).join(eol);
}
