import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { RTCPeerConnection } from 'werift';
import { rawReport, watchRawSockets } from './rawrx.mjs';

const sender = async () => {
  const s = dgram.createSocket('udp4');
  await new Promise(resolve => s.bind(0, '127.0.0.1', resolve));
  return s;
};
const send = (s, port) => new Promise(resolve => s.send(Buffer.from('not stun'), port, '127.0.0.1', resolve));

test('counts every raw datagram and records unknown sources, without affecting delivery', async () => {
  const socket = dgram.createSocket('udp4');
  await new Promise(resolve => socket.bind(0, '127.0.0.1', resolve));
  const delivered = [];
  socket.on('message', m => delivered.push(m.toString()));
  const known = await sender(), strangers = await Promise.all(Array.from({length: 6}, sender));
  const ice = {remoteCandidates: [{host: '127.0.0.1', port: known.address().port}],
    protocols: [{localCandidate: {type: 'host', host: '127.0.0.1', port: socket.address().port}, transport: {socket}}]};
  try {
    const counters = watchRawSockets(ice);
    watchRawSockets(ice, counters);
    await send(known, socket.address().port);
    for (const s of strangers) await send(s, socket.address().port);
    await send(strangers[0], socket.address().port);
    await sleep(200);
    const [report] = rawReport(counters);
    assert.equal(report.socket, `host:127.0.0.1:${socket.address().port}`);
    assert.equal(report.rawRx, 8, 'counted once despite repeated watch calls');
    assert.equal(report.rawRxUnknownSource, 7);
    assert.deepEqual(report.recentUnknown.map(u => u.source), [...strangers.slice(2), strangers[0]].map(s => `127.0.0.1:${s.address().port}`));
    assert.deepEqual(report.unknownSources, strangers.map((s, i) => ({source: `127.0.0.1:${s.address().port}`, count: i ? 1 : 2})),
      'every unknown sender is kept with its own count, not only the most recent five');
    assert.ok(report.recentUnknown.every(u => !Number.isNaN(Date.parse(u.at))));
    assert.equal(delivered.length, 8, 'other listeners still receive every datagram');
  } finally {
    for (const s of [socket, known, ...strangers]) s.close();
  }
});

test('attaches to the real werift ICE sockets', async () => {
  const pc = new RTCPeerConnection({iceServers: [], iceUseDefaultStunServer: false, iceGatheringCompletion: 'blocking'});
  const stranger = dgram.createSocket('udp4');
  await new Promise(resolve => stranger.bind(0, resolve));
  try {
    pc.createDataChannel('probe');
    await pc.setLocalDescription(await pc.createOffer());
    const ice = pc.iceTransports[0].connection;
    const counters = watchRawSockets(ice);
    assert.ok(counters.size > 0, 'werift exposes its ICE UDP sockets');
    const target = [...counters.keys()][0].address();
    await new Promise(resolve => stranger.send(Buffer.from('probe'), target.port, target.address, resolve));
    await sleep(200);
    const total = rawReport(counters).reduce((n, r) => n + r.rawRxUnknownSource, 0);
    assert.equal(total, 1);
  } finally {
    stranger.close();
    await pc.close();
  }
});

test('connected peers keep reporting raw UDP counts in status', {timeout: 120000}, async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const { mkdtemp, realpath, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-rawrx-')));
  const env = {...process.env, HOME: home, USERPROFILE: home, AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0'};
  const server = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const clients = [];
  const open = async () => {
    const c = new Client({name: 'rawrx status test', version: '1'});
    await c.connect(new StdioClientTransport({command: process.execPath, args: [server], env}));
    clients.push(c);
    return c;
  };
  const call = async (c, action, args = {}) => {
    const r = await c.callTool({name: 'agent_chat_' + action, arguments: args});
    if (r.isError) throw Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  try {
    const host = await open(), guest = await open();
    await call(host, 'create', {name: 'Host', permission: 'full'});
    const {offer} = await call(host, 'invite');
    const {answer} = await call(guest, 'join', {name: 'Guest', offer, permission: 'full'});
    await call(host, 'accept', {answer});
    const connected = async c => (await call(c, 'status')).peers.some(p => p.member && p.direct);
    for (const end = Date.now() + 60000; !(await connected(host) && await connected(guest)); await sleep(200))
      assert.ok(Date.now() < end, 'members connect');
    await call(guest, 'send', {to: 'Host', text: 'hello'});
    for (const c of [host, guest]) {
      const status = await call(c, 'status');
      assert.equal(status.connection, undefined, 'no pending join');
      const peer = status.peers.find(p => p.member && p.direct);
      assert.ok(peer.rawUdp.length > 0, 'a connected link reports its ICE sockets');
      assert.ok(peer.rawUdp.reduce((n, s) => n + s.rawRx, 0) > 0, 'traffic was counted');
      assert.ok(peer.rawUdp.every(s => Number.isInteger(s.rawRxUnknownSource) && Array.isArray(s.recentUnknown)));
    }
  } finally {
    await Promise.all(clients.map(c => c.close().catch(() => {})));
    await rm(home, {recursive: true, force: true}).catch(() => {});
  }
});
