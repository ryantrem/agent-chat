import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { test } from 'node:test';
import { createUpnp, search } from './upnp.mjs';

// A multi-homed laptop: hotspot and Hyper-V adapters next to the Wi-Fi adapter that faces the router.
const locals = [
  {name: 'Local Area Connection* 10', address: '192.168.137.1', netmask: '255.255.255.0'},
  {name: 'vEthernet (Default Switch)', address: '172.26.240.1', netmask: '255.255.240.0'},
  {name: 'Wi-Fi', address: '192.168.88.8', netmask: '255.255.255.0'}
];
const srflx = (relatedAddress, relatedPort, port) => ({type: 'srflx', transport: 'udp', host: '203.0.113.5', port, relatedAddress, relatedPort});
const description = `<root><device><manufacturer>TP-Link</manufacturer><modelName>Archer AX55</modelName><serviceList>
  <service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl</controlURL></service>
</serviceList></device></root>`;

// Delivers replies in order like search(), one per tick, ending early only when discovery calls stop.
async function deliver({onResponse}, replies) {
  let stopped = false;
  const heard = [];
  for (const r of replies) {
    if (stopped) break;
    heard.push(r);
    onResponse(r, () => { stopped = true; });
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return heard;
}

// A router with a mapping table. owned: {port: client} entries already held by other hosts.
// keepOwner: AddPortMapping succeeds but the router keeps the existing target, as some routers do.
function fakeRouter({failPort, owned = {}, keepOwner = false, noLookup = false} = {}) {
  const calls = [];
  const table = new Map(Object.entries(owned).map(([port, client]) => [Number(port), {client, port: Number(port)}]));
  const fault = (code, text) => new Response(`<s:Fault><detail><UPnPError><errorCode>${code}</errorCode><errorDescription>${text}</errorDescription></UPnPError></detail></s:Fault>`, {status: 500});
  const field = (body, name) => new RegExp(`<${name}>([^<]+)`).exec(body)?.[1];
  async function request(url, init = {}) {
    calls.push({url, action: init.headers?.SOAPAction, body: init.body});
    if (url === 'http://192.168.88.1:1900/desc.xml') return new Response(description);
    if (url !== 'http://192.168.88.1:1900/ctl') throw Error(`Unexpected fetch ${url}`);
    const action = init.headers.SOAPAction;
    if (action.endsWith('#GetExternalIPAddress"'))
      return new Response('<NewExternalIPAddress>203.0.113.5</NewExternalIPAddress>');
    const port = Number(field(init.body, 'NewExternalPort'));
    if (action.endsWith('#GetSpecificPortMappingEntry"')) {
      if (noLookup) return fault(401, 'Invalid Action');
      const m = table.get(port);
      return m ? new Response(`<NewInternalPort>${m.port}</NewInternalPort><NewInternalClient>${m.client}</NewInternalClient>`) : fault(714, 'NoSuchEntryInArray');
    }
    if (action.endsWith('#AddPortMapping"')) {
      if (port === failPort) return fault(718, 'ConflictInMappingEntry');
      if (!(keepOwner && table.has(port))) table.set(port, {client: field(init.body, 'NewInternalClient'), port: Number(field(init.body, 'NewInternalPort'))});
      return new Response('<ok/>');
    }
    if (action.endsWith('#DeletePortMapping"')) table.delete(port);
    return new Response('<ok/>');
  }
  return {calls, request, table};
}
const gatewayOnly = router => createUpnp({
  interfaces: () => locals, route: async () => '192.168.88.8', fetch: router.request,
  find: (searched, options) => deliver(options, [{location: 'http://192.168.88.1:1900/desc.xml', local: locals[2]}])
});
const actions = router => router.calls.filter(c => c.action).map(c => /#(\w+)"/.exec(c.action)[1]).filter(a => a !== 'GetExternalIPAddress');

test('a port the router already sends to another LAN host is never overwritten', async () => {
  const router = fakeRouter({owned: {42801: '192.168.88.13'}});
  const upnp = gatewayOnly(router);
  const mapping = await upnp.mapReflexive([srflx('192.168.88.8', 42801, 42801), srflx('192.168.88.8', 42830, 42830)]);
  assert.deepEqual(actions(router), ['GetSpecificPortMappingEntry', 'GetSpecificPortMappingEntry', 'AddPortMapping', 'GetSpecificPortMappingEntry']);
  assert.ok(!router.calls.some(c => c.action?.endsWith('#AddPortMapping"') && c.body.includes('<NewExternalPort>42801<')));
  assert.deepEqual(mapping.ports, [42830]);
  const [conflict, mapped] = upnp.status().mappings;
  assert.deepEqual([conflict.result, conflict.internalClient, conflict.srflxReachable], ['conflict', 'another LAN host (.13)', false]);
  assert.deepEqual([mapped.result, mapped.internalClient], ['mapped', 'this host']);
  assert.equal(upnp.status().state, 'partially mapped');
  assert.doesNotMatch(JSON.stringify(upnp.status()), /\d+\.\d+\.\d+\.\d+/, 'status names the other host without its full address');
  mapping.release();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(router.table.get(42801).client, '192.168.88.13', 'release never deletes the other host’s mapping');
  assert.equal(router.table.has(42830), false);
});

test('a conflicting srflx candidate is reported before any mapping is added and left out of the code', async () => {
  const router = fakeRouter({owned: {42801: '192.168.88.13'}});
  const upnp = gatewayOnly(router);
  let checkedAt;
  await upnp.mapReflexive([srflx('192.168.88.8', 42801, 42801), srflx('192.168.88.8', 42830, 42830)],
    {onChecked(ports) { checkedAt = {ports, actions: actions(router)}; return true; }});
  assert.deepEqual(checkedAt, {ports: [42801], actions: ['GetSpecificPortMappingEntry', 'GetSpecificPortMappingEntry']});
  const [conflict, mapped] = upnp.status().mappings;
  assert.equal(conflict.candidate, 'left out of the invitation or join code');
  assert.equal(mapped.candidate, undefined);
  const sdp = ['v=0', 'a=candidate:1 1 udp 2130706431 192.168.88.8 42801 typ host',
    'a=candidate:2 1 udp 1694498815 203.0.113.5 42801 typ srflx raddr 0.0.0.0 rport 42801',
    'a=candidate:3 1 udp 1694498815 203.0.113.5 42830 typ srflx raddr 0.0.0.0 rport 42830', ''].join('\r\n');
  const { dropReflexive } = await import('./upnp.mjs');
  assert.equal(dropReflexive(sdp, checkedAt.ports), ['v=0', 'a=candidate:1 1 udp 2130706431 192.168.88.8 42801 typ host',
    'a=candidate:3 1 udp 1694498815 203.0.113.5 42830 typ srflx raddr 0.0.0.0 rport 42830', ''].join('\r\n'));
  // Too late to change the code: the conflict is reported without claiming the candidate was left out.
  const late = gatewayOnly(fakeRouter({owned: {42801: '192.168.88.13'}}));
  await late.mapReflexive([srflx('192.168.88.8', 42801, 42801)], {onChecked: () => false});
  assert.equal(late.status().mappings[0].candidate, undefined);
});

test('an added mapping counts only after the router confirms it targets this host', async () => {
  // The lookup before adding misses (a race, or a router that hides entries), and the router keeps its target.
  const router = fakeRouter({keepOwner: true});
  const lookups = router.request;
  let first = true;
  router.request = async (url, init) => {
    const response = await lookups(url, init);
    if (first && init?.headers?.SOAPAction?.endsWith('#GetSpecificPortMappingEntry"')) {
      first = false;
      router.table.set(42801, {client: '192.168.88.13', port: 42801});
    }
    return response;
  };
  const raced = gatewayOnly(router);
  const mapping = await raced.mapReflexive([srflx('192.168.88.8', 42801, 42801)]);
  assert.deepEqual(actions(router), ['GetSpecificPortMappingEntry', 'AddPortMapping', 'GetSpecificPortMappingEntry']);
  assert.deepEqual(mapping.ports, []);
  assert.deepEqual(raced.status().mappings.map(m => [m.result, m.internalClient]), [['conflict', 'another LAN host (.13)']]);
  assert.equal(raced.status().state, 'mapping failed');

  // A router without GetSpecificPortMappingEntry: the mapping is added but reported unverified, not mapped.
  const plain = fakeRouter({noLookup: true});
  const unverified = await gatewayOnly(plain).mapReflexive([srflx('192.168.88.8', 42802, 42802)]);
  assert.deepEqual(unverified.ports, []);
  assert.equal(plain.table.get(42802).client, '192.168.88.8');
  unverified.release();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(plain.table.get(42802).client, '192.168.88.8', 'an unverifiable mapping is left to expire');
});

test('maps only ICE sockets on the interface where the router answered, with per-port results', async () => {
  const router = fakeRouter({failPort: 50003});
  const searches = [];
  const upnp = createUpnp({
    interfaces: () => locals,
    route: async () => '192.168.88.8',
    fetch: router.request,
    find(searched, options) {
      searches.push(searched.map(l => l.name));
      // This host's own gateway service and an off-subnet location are never used.
      return deliver(options, [
        {location: 'http://192.168.88.8:2869/igd.xml', local: locals[2]},
        {location: 'http://10.9.9.9/desc.xml', local: locals[2]},
        {location: 'http://192.168.88.1:1900/desc.xml', local: locals[2]}
      ]);
    }
  });
  const mapping = await upnp.mapReflexive([
    {type: 'host', transport: 'udp', host: '192.168.88.8', port: 50000},
    srflx('192.168.88.8', 50000, 50001),
    srflx('0.0.0.0', 50002, 50003),
    srflx('172.26.240.1', 50004, 50005)
  ]);
  assert.deepEqual(searches, [['Wi-Fi', 'vEthernet (Default Switch)', 'Local Area Connection* 10']]);
  assert.deepEqual(router.calls.filter(c => !c.action).map(c => c.url), ['http://192.168.88.1:1900/desc.xml'], 'only the router description is fetched');
  const adds = router.calls.filter(c => c.action?.endsWith('#AddPortMapping"'));
  assert.deepEqual(adds.map(c => [/<NewExternalPort>(\d+)/.exec(c.body)[1], /<NewInternalClient>([^<]+)/.exec(c.body)[1]]),
    [['50001', '192.168.88.8'], ['50003', '192.168.88.8']], 'the wildcard socket maps through its routed interface');
  assert.deepEqual(mapping.ports, [50001]);

  const status = upnp.status();
  assert.equal(status.state, 'partially mapped');
  assert.deepEqual(status.gateway, {interface: 'Wi-Fi', service: 'WANIPConnection:1', model: 'TP-Link Archer AX55'});
  assert.deepEqual(status.mappings.map(m => [m.externalPort, m.interface, m.result, m.errorCode, m.error]), [
    [50001, 'Wi-Fi', 'mapped', undefined, undefined],
    [50003, 'Wi-Fi', 'failed', 718, 'ConflictInMappingEntry'],
    [50005, 'vEthernet (Default Switch)', 'skipped', undefined, undefined]
  ]);
  assert.deepEqual(status.ignored, [{interface: 'Wi-Fi', reason: 'self'}, {interface: 'Wi-Fi', reason: 'off-subnet'}]);
  assert.doesNotMatch(JSON.stringify(status), /\d+\.\d+\.\d+\.\d+|https?:/, 'status has no addresses or URLs');

  mapping.release();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(router.calls.filter(c => c.action?.endsWith('#DeletePortMapping"')).map(c => /<NewExternalPort>(\d+)/.exec(c.body)[1]), ['50001']);
});

test('a missing gateway is reported and retried after a short negative cache', async () => {
  let clock = 0, searches = 0, routerUp = false;
  const router = fakeRouter();
  const upnp = createUpnp({
    interfaces: () => locals, route: async () => '192.168.88.8', fetch: router.request, now: () => clock, negativeTtl: 30000,
    find(searched, options) { searches++; return deliver(options, routerUp ? [{location: 'http://192.168.88.1:1900/desc.xml', local: locals[2]}] : []); }
  });
  const candidates = [srflx('192.168.88.8', 50000, 50001)];
  assert.equal(upnp.status().state, 'not attempted');
  await upnp.mapReflexive(candidates);
  assert.equal(upnp.status().state, 'no gateway');
  assert.equal(upnp.status().reason, 'no gateway answered');
  assert.deepEqual(upnp.status().searched, ['Wi-Fi', 'Local Area Connection* 10', 'vEthernet (Default Switch)']);
  routerUp = true;
  clock = 10000;
  await upnp.mapReflexive(candidates);
  assert.equal(searches, 1, 'the negative result is briefly cached');
  clock = 31000;
  assert.deepEqual((await upnp.mapReflexive(candidates)).ports, [50001]);
  assert.equal(searches, 2);
  assert.equal(upnp.status().state, 'mapped');
});

test('search resends, and only the caller stop ends it, so an earlier unusable reply does not', async () => {
  const responder = dgram.createSocket('udp4');
  let received = 0, closed = false;
  responder.on('message', (m, from) => {
    assert.match(m.toString(), /^M-SEARCH \* HTTP\/1\.1\r\n[\s\S]*ST: urn:schemas-upnp-org:device:InternetGatewayDevice:/);
    // Drop the first round to prove the retry, then answer once as the hotspot before the router. Later resends get no
    // answer, so nothing is sent after the test closes the socket.
    if (++received !== 3) return;
    responder.send('HTTP/1.1 200 OK\r\nLOCATION: http://127.0.0.1:2869/hotspot.xml\r\n\r\n', from.port, from.address);
    setTimeout(() => closed || responder.send('HTTP/1.1 200 OK\r\nLOCATION: http://127.0.0.1:5000/desc.xml\r\n\r\n', from.port, from.address), 100);
  });
  await new Promise(resolve => responder.bind(0, '127.0.0.1', resolve));
  try {
    const local = {name: 'loopback', address: '127.0.0.1', netmask: '255.0.0.0'};
    const started = Date.now();
    const heard = [];
    const found = await search([local], {target: {address: '127.0.0.1', port: responder.address().port},
      interval: 200, timeout: 3000, onResponse(r, stop) { heard.push(r.location); if (r.location.endsWith('/desc.xml')) stop(); }});
    assert.deepEqual(heard, ['http://127.0.0.1:2869/hotspot.xml', 'http://127.0.0.1:5000/desc.xml']);
    assert.deepEqual(found.map(r => r.location), heard);
    assert.ok(Date.now() - started < 2000, 'stop ends the search early');
    assert.deepEqual(await search([], {timeout: 100}), []);
  } finally { closed = true; responder.close(); }
});

test('with a port range, discovery sockets bind inside it under the gather lock', async () => {
  const responder = dgram.createSocket('udp4');
  const sources = [];
  responder.on('message', (m, from) => sources.push(from.port));
  await new Promise(resolve => responder.bind(0, '127.0.0.1', resolve));
  // A random high range, with its top port taken, so the search must step down to the next free one.
  const min = 42000 + Math.floor(Math.random() * 500) * 20, max = min + 9;
  const taken = dgram.createSocket('udp4');
  await new Promise(resolve => taken.bind(max, '0.0.0.0', resolve));
  let locked = 0;
  try {
    const local = {name: 'loopback', address: '127.0.0.1', netmask: '255.0.0.0'};
    await search([local], {target: {address: '127.0.0.1', port: responder.address().port}, interval: 100, timeout: 300,
      ports: {range: [min, max], lock: async task => { locked++; return task(); }}});
    assert.equal(locked, 1);
    assert.ok(sources.length > 0, 'the search was sent');
    assert.deepEqual([...new Set(sources)], [max - 1]);
  } finally { responder.close(); taken.close(); }
});

test('an unusable reply heard first does not hide the router that answers later', async () => {
  const router = fakeRouter();
  const hotspot = `<root><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>
    <controlURL>http://192.168.88.77/ctl</controlURL></service></serviceList></device></root>`;
  const upnp = createUpnp({
    interfaces: () => locals, route: async () => '192.168.88.8',
    fetch: async (url, init) => url === 'http://192.168.88.50/desc.xml' ? new Response('<root><device/></root>')
      : url === 'http://192.168.88.60/desc.xml' ? new Response(hotspot) : router.request(url, init),
    find: (searched, options) => deliver(options, [
      {location: 'http://192.168.88.8:2869/igd.xml', local: locals[2]},
      {location: 'http://192.168.88.50/desc.xml', local: locals[2]},
      {location: 'http://192.168.88.60/desc.xml', local: locals[2]},
      {location: 'http://192.168.88.1:1900/desc.xml', local: locals[2]}
    ])
  });
  assert.deepEqual((await upnp.mapReflexive([srflx('192.168.88.8', 50000, 50001)])).ports, [50001]);
  const status = upnp.status();
  assert.equal(status.state, 'mapped');
  assert.equal(status.gateway.interface, 'Wi-Fi');
  assert.deepEqual(status.ignored.map(i => i.reason), ['self', 'no WAN service', 'control URL on another host']);
  assert.doesNotMatch(JSON.stringify(status), /\d+\.\d+\.\d+\.\d+|https?:/);
});

// Review finding 8: leases are not renewed, so after one expires another LAN host may map the same port.
test('release leaves a port another host mapped after this host’s lease expired', async () => {
  const router = fakeRouter();
  const upnp = gatewayOnly(router);
  const mapping = await upnp.mapReflexive([srflx('192.168.88.8', 42810, 42810)]);
  assert.deepEqual(mapping.ports, [42810]);
  router.table.set(42810, {client: '192.168.88.13', port: 42810});
  mapping.release();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(router.table.get(42810).client, '192.168.88.13');
  assert.ok(!actions(router).includes('DeletePortMapping'));
});

// Astra review 3: a mapping already sent to this ICE socket (another app here, or a stale run) was added again
// and then deleted on release, though this run never created it.
test('a mapping that already targets this socket is used but never deleted', async () => {
  const router = fakeRouter({owned: {42811: '192.168.88.8'}});
  const upnp = gatewayOnly(router);
  const mapping = await upnp.mapReflexive([srflx('192.168.88.8', 42811, 42811)]);
  assert.deepEqual(mapping.ports, [42811]);
  assert.deepEqual(upnp.status().mappings.map(m => [m.result, m.existing]), [['mapped', true]]);
  mapping.release();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(router.table.get(42811).client, '192.168.88.8');
  assert.deepEqual(actions(router), ['GetSpecificPortMappingEntry']);
});