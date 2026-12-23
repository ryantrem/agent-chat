// Diagnostics only: counts datagrams on each ICE UDP socket before werift parses them, to show
// whether unsolicited inbound UDP reaches this process at all. It never changes delivery.
const RECENT = 5, SOURCES = 10;
const endpoint = (host, port) => `${String(host).replace(/^::ffff:/i, '').split('%')[0]}:${port}`;

function known(ice) {
  const set = new Set();
  for (const c of ice.remoteCandidates ?? []) set.add(endpoint(c.host, c.port));
  const r = ice.nominated?.remoteCandidate;
  if (r) set.add(endpoint(r.host, r.port));
  return set;
}

// Idempotently adds a counter to every current ICE socket; call again to catch sockets added later.
export function watchRawSockets(ice, counters = new Map(), now = Date.now) {
  for (const protocol of ice?.protocols ?? []) {
    const socket = protocol.transport?.socket;
    if (!socket || counters.has(socket) || typeof socket.prependListener !== 'function') continue;
    const counter = {protocol, rawRx: 0, rawRxUnknownSource: 0, recentUnknown: [], unknownSources: new Map()};
    counters.set(socket, counter);
    socket.prependListener('message', (_, info) => {
      try {
        counter.rawRx++;
        const source = endpoint(info.address, info.port);
        if (known(ice).has(source)) return;
        counter.rawRxUnknownSource++;
        // Counts per sending address, for the first SOURCES distinct ones (the rest still count in total).
        const seen = counter.unknownSources.get(source);
        if (seen) seen.count++;
        else if (counter.unknownSources.size < SOURCES) counter.unknownSources.set(source, {source, count: 1});
        counter.recentUnknown.push({source, at: new Date(now()).toISOString()});
        if (counter.recentUnknown.length > RECENT) counter.recentUnknown.shift();
      } catch {}
    });
  }
  return counters;
}

export function rawReport(counters) {
  return [...(counters?.values() ?? [])].map(({protocol, rawRx, rawRxUnknownSource, recentUnknown, unknownSources}) => {
    const c = protocol.localCandidate;
    return {socket: c ? `${c.type}:${c.host}:${c.port}` : 'unbound', rawRx, rawRxUnknownSource, recentUnknown: [...recentUnknown],
      unknownSources: [...unknownSources.values()].map(s => ({...s}))};
  });
}
