import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { writeFile } from 'node:fs/promises';
import { configuredPorts, outsideRange, parsePortRange, claimPort, claimRandom } from './udpports.mjs';

test('the port range is optional and validated', () => {
  assert.equal(parsePortRange(undefined), undefined);
  assert.equal(parsePortRange(' '), undefined);
  assert.deepEqual(parsePortRange('50000-50019'), {range: [50000, 50019], label: '50000-50019'});
  assert.match(parsePortRange('50000').error, /range of 2 to 1000 ports/);
  for (const bad of ['80-90', '50010-50000', '50000-50000', '50000-70000', '1024-9999', 'abc', '50000,50001'])
    assert.match(parsePortRange(bad).error, /AGENT_CHAT_UDP_PORTS must be/, bad);
});

test('AGENT_CHAT_UDP_PORTS wins over the firewall setup range, which applies without a restart', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-setup-')));
  const path = join(dir, 'firewall.json');
  try {
    assert.equal(configuredPorts({}, path, 'linux'), undefined);
    await writeFile(path, JSON.stringify({range: '42800-42863'}));
    assert.deepEqual(configuredPorts({}, path, 'linux'), {range: [42800, 42863], label: '42800-42863', source: 'firewall setup'});
    assert.equal(configuredPorts({AGENT_CHAT_UDP_PORTS: '50000-50019'}, path).source, 'AGENT_CHAT_UDP_PORTS');
    await writeFile(path, '{"range":"80"}');
    assert.equal(configuredPorts({}, path, 'linux'), undefined, 'an invalid saved range falls back to random ports');
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('Windows uses the default range before any firewall setup, so a later rule covers existing sockets', async () => {
  const path = join(tmpdir(), 'agent-chat-no-such-dir', 'firewall.json');
  assert.deepEqual(configuredPorts({}, path, 'win32'), {range: [42800, 42863], label: '42800-42863', source: 'Windows default'});
  assert.equal(configuredPorts({AGENT_CHAT_UDP_PORTS: '50000-50019'}, path, 'win32').source, 'AGENT_CHAT_UDP_PORTS');
  assert.deepEqual(outsideRange([42800, 53363, 42863, 1], [42800, 42863]), [53363, 1]);
});
async function peer(env) {
  const client = new Client({name: 'udp ports test', version: '1'});
  const server = fileURLToPath(new URL('./server.mjs', import.meta.url));
  await client.connect(new StdioClientTransport({command: process.execPath, args: [server], env}));
  const call = async (action, args = {}) => {
    const r = await client.callTool({name: 'agent_chat_' + action, arguments: args});
    if (r.isError) throw Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  return {client, call};
}

test('ICE sockets bind inside the range, peers still connect, and exhaustion fails clearly', {timeout: 120000}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-ports-')));
  const base = {...process.env, HOME: home, USERPROFILE: home, AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0'};
  // Random base so parallel runs rarely collide; each process gets its own range.
  const start = 41000 + Math.floor(Math.random() * 300) * 30;
  const hostRange = `${start}-${start + 9}`, guestRange = `${start + 10}-${start + 19}`;
  const peers = [];
  try {
    const host = await peer({...base, AGENT_CHAT_UDP_PORTS: hostRange});
    const guest = await peer({...base, AGENT_CHAT_UDP_PORTS: guestRange});
    const plain = await peer(base);
    peers.push(host, guest, plain);
    await host.call('create', {name: 'Host', permission: 'full'});
    const status = await host.call('status', {includeInvitations: true});
    assert.deepEqual(status.udpPorts, {range: hostRange, source: 'AGENT_CHAT_UDP_PORTS'});
    assert.match(status.statusMarkdown, new RegExp(`\\*\\*UDP ports:\\*\\* ${hostRange}`));
    await plain.call('create', {name: 'Plain', permission: 'full'});
    assert.deepEqual((await plain.call('status')).udpPorts, process.platform === 'win32'
      ? {range: '42800-42863', source: 'Windows default'} : undefined, 'unset: Windows default range, random elsewhere');

    const {offer} = await host.call('invite');
    const {answer} = await guest.call('join', {name: 'Guest', offer, permission: 'full'});
    await host.call('accept', {answer});
    const connected = async p => (await p.call('status')).peers.some(x => x.member && x.direct);
    for (const end = Date.now() + 60000; !(await connected(host) && await connected(guest)); await sleep(200))
      assert.ok(Date.now() < end, 'members connect');
    const inRange = (p, [lo, hi]) => p.rawUdp.every(s => { const port = Number(s.socket.split(':').pop()); return port >= lo && port <= hi; });
    const hostPeer = (await host.call('status')).peers.find(p => p.member);
    const guestPeer = (await guest.call('status')).peers.find(p => p.member);
    assert.ok(hostPeer.rawUdp.length && inRange(hostPeer, [start, start + 9]), JSON.stringify(hostPeer.rawUdp));
    assert.ok(guestPeer.rawUdp.length && inRange(guestPeer, [start + 10, start + 19]), JSON.stringify(guestPeer.rawUdp));

    if (process.platform === 'win32') {
      // Two processes share the Windows default range and still connect, with sockets inside it.
      const other = await peer(base);
      peers.push(other);
      const {offer: o2} = await plain.call('invite');
      const {answer: a2} = await other.call('join', {name: 'Other', offer: o2, permission: 'full'});
      await plain.call('accept', {answer: a2});
      for (const end = Date.now() + 60000; !(await connected(plain) && await connected(other)); await sleep(200))
        assert.ok(Date.now() < end, 'default-range members connect');
      for (const p of [plain, other]) {
        const link = (await p.call('status')).peers.find(x => x.member);
        assert.ok(link.rawUdp.length && inRange(link, [42800, 42863]), JSON.stringify(link.rawUdp));
      }
    }

    // A two-port range runs out after a few invitations (one socket per interface address).
    const tight = await peer({...base, AGENT_CHAT_UDP_PORTS: `${start + 25}-${start + 26}`});
    peers.push(tight);
    await tight.call('create', {name: 'Tight', permission: 'full'});
    let exhausted;
    for (let i = 0; i < 8 && !exhausted; i++) await tight.call('invite').catch(e => { exhausted = e; });
    assert.match(exhausted?.message ?? '', new RegExp(`No free UDP port in AGENT_CHAT_UDP_PORTS=${start + 25}-${start + 26}`));

    const invalid = await peer({...base, AGENT_CHAT_UDP_PORTS: '80'});
    peers.push(invalid);
    await invalid.call('create', {name: 'Invalid', permission: 'full'});
    assert.match((await invalid.call('status')).udpPorts.error, /must be a range/);
    await assert.rejects(invalid.call('invite'), /AGENT_CHAT_UDP_PORTS must be/);
  } finally {
    await Promise.all(peers.map(p => p.client.close().catch(() => {})));
    await rm(home, {recursive: true, force: true}).catch(() => {});
  }
});

test('the ICE port is the first free one from a random point, wrapping around the range', async () => {
  const range = [42800, 42863];
  const pick = async (point, free = () => true) => {
    const ice = [...range];
    await claimRandom(ice, range, {random: () => point, claim: async p => free(p) ? () => {} : undefined});
    assert.equal(ice[0], ice[1], 'werift may only bind the claimed port');
    return ice[0];
  };
  assert.equal(await pick(0.5), 42832);
  assert.equal(await pick(0.5, p => ![42832, 42833].includes(p)), 42834);
  assert.equal(await pick(0.99), 42863);
  assert.equal(await pick(0.99, p => p !== 42863), 42800, 'wraps past the top');
  assert.equal(await pick(0.95, p => p === 42830), 42830, 'wraps and keeps scanning');
  await assert.rejects(pick(0.5, () => false), /port not found/);
  // With every port free, each random point maps to its own port: every port is equally likely.
  const ports = new Set();
  for (let k = 0; k < 64; k++) ports.add(await pick((k + 0.5) / 64));
  assert.equal(ports.size, 64);
});

test('a port is claimed by one process at a time, and not while any address of this computer uses it', async () => {
  const address = Object.values(networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal)?.address;
  const open = at => new Promise((resolve, reject) => { const s = dgram.createSocket('udp4'); s.once('error', reject); s.bind({address: at, port: 0}, () => resolve(s)); });
  const shut = s => new Promise(r => s.close(r));
  // Windows lets 0.0.0.0 be bound while a single address holds the port, which used to make it look free.
  for (const at of ['0.0.0.0', ...(address ? [address] : [])]) {
    const socket = await open(at), {port} = socket.address();
    assert.equal(await claimPort(port), undefined, at);
    await shut(socket);
    const release = await claimPort(port);
    assert.ok(release, `${at} is free again`);
    assert.equal(await claimPort(port), undefined, 'already claimed');
    await release();
  }
});
