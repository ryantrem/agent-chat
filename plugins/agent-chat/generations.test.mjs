import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { test } from 'node:test';
import { Message, classes, methods } from 'werift';
import { attempt, credentialsAt, fingerprintOf, newCertificate } from './resume.mjs';

// A connectivity check naming `ufrag` as the recipient, as the peer's offering side would send.
const check = ufrag => new Message(methods.BINDING, classes.REQUEST).setAttribute('USERNAME', `${ufrag}:peer`)
  .setAttribute('PRIORITY', 1853824767).setAttribute('ICE-CONTROLLING', 1n).addFingerprint().bytes;
// werift binds each interface address, not loopback.
const ip = Object.values(networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal).address;
const open = () => new Promise((resolve, reject) => { const s = dgram.createSocket('udp4'); s.once('error', reject); s.bind(0, ip, () => resolve(s)); });
const shut = s => new Promise(resolve => s.close(resolve));
const side = port => ({seed: randomBytes(24).toString('hex'), port, candidates: [`1 1 udp 2130706431 ${ip} ${port} typ host`]});
const ticket = (mine, cert) => ({seed: mine.seed, fingerprint: fingerprintOf(cert), candidates: mine.candidates});
// Live log of 0.2.9 (MSDevBox-1 and the Mac, 2026-12-26): the answering side had taken up one generation when the
// offering side's next attempt arrived with a newer one. It dropped that check, tore its attempt down and bound the
// port again; a STUN check is retransmitted for only about 1.5 s, so on a slower host it missed every retry and
// the pair failed, every generation, for the whole resume window. It must take up a newer generation in place
// and answer it at once.
test('the answering side takes up a newer generation in place and connects', {timeout: 30000}, async () => {
  const certA = await newCertificate(), certB = await newCertificate();
  const free = await Promise.all([open(), open()]);
  const [a, b] = free.map(s => side(s.address().port));
  await Promise.all(free.map(shut));
  const taken = [];
  const answering = attempt({me: 'b', peer: 'a', mine: b, theirs: ticket(a, certA), gen: 0, certificate: certB, wait: 15000,
    onGeneration: g => taken.push(g)});
  answering.catch(() => {});
  const socket = await open();
  // Checks the answering side sends after taking up generation 2 that still carry earlier credentials: they could
  // only fail, and kept the pair from connecting until they had (2.6 s on a host with a second network adapter).
  const send = dgram.Socket.prototype.send, ufrag = Buffer.from(credentialsAt(b.seed, 2).ufrag);
  let stale = 0;
  dgram.Socket.prototype.send = function (msg, ...rest) {
    let port;
    try { port = this.address().port; } catch {}
    if (port === b.port && taken.includes(2) && Buffer.isBuffer(msg) && msg.readUInt16BE(0) === 0x0001 && !msg.includes(ufrag)) stale++;
    return send.call(this, msg, ...rest);
  };
  let offering;
  // A failed check must not leave a connection open, which would keep this file's process running.
  try {
    // The offering side's first generation reaches the answering side, then that attempt ends without connecting.
    await new Promise(resolve => setTimeout(resolve, 500));
    socket.send(check(credentialsAt(b.seed, 1).ufrag), b.port, ip);
    for (const end = Date.now() + 3000; !taken.length; await new Promise(resolve => setTimeout(resolve, 20))) assert.ok(Date.now() < end, 'took up generation 1');
    // The next attempt uses generation 2; the same answering attempt must connect with it.
    const started = Date.now();
    offering = await attempt({me: 'a', peer: 'b', mine: a, theirs: ticket(b, certB), gen: 2, certificate: certA, wait: 5000});
    const answered = await answering;
    assert.equal(answered.gen, 2);
    assert.deepEqual(taken, [1, 2], 'each generation saved before it is answered');
    assert.ok(Date.now() - started < 3000, `connected in ${Date.now() - started} ms`);
    assert.equal(stale, 0, 'no check with earlier credentials after taking up generation 2');
  } finally {
    dgram.Socket.prototype.send = send;
    socket.close();
    await Promise.allSettled([offering?.pc.close(), answering.then(x => x.pc.close())]);
  }
});

// Test log (restart.test.mjs, 21 s to reconnect): the answering side's own deadline ended its attempt just after it
// took up the offering side's new generation, cutting that attempt off too. Taking one up keeps it open for that.
test('taking up a newer generation keeps the answering attempt open for the offering side’s attempt', {timeout: 30000}, async () => {
  const certA = await newCertificate(), certB = await newCertificate();
  const free = await Promise.all([open(), open()]);
  const [a, b] = free.map(s => side(s.address().port));
  await Promise.all(free.map(shut));
  const answering = attempt({me: 'b', peer: 'a', mine: b, theirs: ticket(a, certA), gen: 0, certificate: certB, wait: 1500,
    latest: Date.now() + 20000, onGeneration: () => {}});
  answering.catch(() => {});
  let offering;
  try {
    // The offering side's attempt starts just before the answering side's own deadline.
    await new Promise(resolve => setTimeout(resolve, 1300));
    offering = await attempt({me: 'a', peer: 'b', mine: a, theirs: ticket(b, certB), gen: 1, certificate: certA, wait: 5000});
    assert.equal((await answering).gen, 1);
  } finally { await Promise.allSettled([offering?.pc.close(), answering.then(x => x.pc.close())]); }
});

// It used to listen for its whole wait (12 s in a chat) without a socket, while the offering side gave up.
test('an attempt whose port is taken fails at once instead of waiting without a socket', async () => {
  const certA = await newCertificate(), certB = await newCertificate();
  // Every address, so none is left to listen on.
  const other = await open(), {port} = other.address(), rest = [];
  for (const address of Object.values(networkInterfaces()).flat().filter(i => !i.internal && i.address !== ip).map(i => i.address)) {
    const s = dgram.createSocket(address.includes(':') ? 'udp6' : 'udp4');
    await new Promise(resolve => { s.once('error', resolve); s.bind({port, address}, resolve); });
    rest.push(s);
  }
  try {
    const started = Date.now();
    await assert.rejects(attempt({me: 'b', peer: 'a', mine: side(port), theirs: ticket(side(port), certA), gen: 0, certificate: certB, wait: 20000,
      onGeneration() {}}), /Resume port could not be bound/);
    assert.ok(Date.now() - started < 10000, `failed after ${Date.now() - started} ms`);
  } finally { await Promise.all([other, ...rest].map(s => shut(s).catch(() => {}))); }
});
