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
    await sleep(200);
    const [report] = rawReport(counters);
    assert.equal(report.socket, `host:127.0.0.1:${socket.address().port}`);
    assert.equal(report.rawRx, 7, 'counted once despite repeated watch calls');
    assert.equal(report.rawRxUnknownSource, 6);
    assert.deepEqual(report.recentUnknown.map(u => u.source), strangers.slice(1).map(s => `127.0.0.1:${s.address().port}`));
    assert.ok(report.recentUnknown.every(u => !Number.isNaN(Date.parse(u.at))));
    assert.equal(delivered.length, 7, 'other listeners still receive every datagram');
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
