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

function fakeRouter({failPort} = {}) {
  const calls = [];
  async function request(url, init = {}) {
    calls.push({url, action: init.headers?.SOAPAction, body: init.body});
    if (url === 'http://192.168.88.1:1900/desc.xml') return new Response(description);
    if (url !== 'http://192.168.88.1:1900/ctl') throw Error(`Unexpected fetch ${url}`);
    if (init.headers.SOAPAction.endsWith('#GetExternalIPAddress"'))
      return new Response('<NewExternalIPAddress>203.0.113.5</NewExternalIPAddress>');
    if (init.headers.SOAPAction.endsWith('#AddPortMapping"') && init.body.includes(`<NewExternalPort>${failPort}<`))
      return new Response('<s:Fault><detail><UPnPError><errorCode>718</errorCode><errorDescription>ConflictInMappingEntry</errorDescription></UPnPError></detail></s:Fault>', {status: 500});
    return new Response('<ok/>');
  }
  return {calls, request};
}

test('maps only ICE sockets on the interface where the router answered, with per-port results', async () => {
  const router = fakeRouter({failPort: 50003});
  const searches = [];
  const upnp = createUpnp({
    interfaces: () => locals,
    route: async () => '192.168.88.8',
    fetch: router.request,
    async find(searched, {wanted}) {
      searches.push({order: searched.map(l => l.name), wanted: [...wanted]});
      return [
        // This host's own gateway service and an off-subnet location are never used.
        {location: 'http://192.168.88.8:2869/igd.xml', local: locals[2]},
        {location: 'http://10.9.9.9/desc.xml', local: locals[2]},
        {location: 'http://192.168.88.1:1900/desc.xml', local: locals[2]}
      ];
    }
  });
  const mapping = await upnp.mapReflexive([
    {type: 'host', transport: 'udp', host: '192.168.88.8', port: 50000},
    srflx('192.168.88.8', 50000, 50001),
    srflx('0.0.0.0', 50002, 50003),
    srflx('172.26.240.1', 50004, 50005)
  ]);
  assert.deepEqual(searches, [{order: ['Wi-Fi', 'vEthernet (Default Switch)', 'Local Area Connection* 10'], wanted: ['192.168.88.8', '172.26.240.1']}]);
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
  assert.doesNotMatch(JSON.stringify(status), /\d+\.\d+\.\d+\.\d+|https?:/, 'status has no addresses or URLs');

  mapping.release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(router.calls.filter(c => c.action?.endsWith('#DeletePortMapping"')).map(c => /<NewExternalPort>(\d+)/.exec(c.body)[1]), ['50001']);
});

test('a missing gateway is reported and retried after a short negative cache', async () => {
  let clock = 0, searches = 0, routerUp = false;
  const router = fakeRouter();
  const upnp = createUpnp({
    interfaces: () => locals, route: async () => '192.168.88.8', fetch: router.request, now: () => clock, negativeTtl: 30000,
    async find() { searches++; return routerUp ? [{location: 'http://192.168.88.1:1900/desc.xml', local: locals[2]}] : []; }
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

test('search binds to each interface and resends until a gateway answers', async () => {
  const responder = dgram.createSocket('udp4');
  let received = 0;
  responder.on('message', (m, from) => {
    assert.match(m.toString(), /^M-SEARCH \* HTTP\/1\.1\r\n[\s\S]*ST: urn:schemas-upnp-org:device:InternetGatewayDevice:/);
    // Drop the first round to prove the retry.
    if (++received > 2) responder.send('HTTP/1.1 200 OK\r\nLOCATION: http://127.0.0.1:5000/desc.xml\r\n\r\n', from.port, from.address);
  });
  await new Promise(resolve => responder.bind(0, '127.0.0.1', resolve));
  try {
    const local = {name: 'loopback', address: '127.0.0.1', netmask: '255.0.0.0'};
    const started = Date.now();
    const found = await search([local], {target: {address: '127.0.0.1', port: responder.address().port},
      interval: 200, timeout: 3000, wanted: new Set(['127.0.0.1'])});
    assert.deepEqual(found, [{location: 'http://127.0.0.1:5000/desc.xml', local}]);
    assert.ok(Date.now() - started < 2000, 'a reply on a wanted interface ends the search early');
    assert.deepEqual(await search([], {timeout: 100}), []);
  } finally { responder.close(); }
});
