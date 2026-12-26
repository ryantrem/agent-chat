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
// Live log of 0.2.9 (MSDevBox-1 and the Mac, 2026-12-26): the answering side had taken up one generation when the
// offering side's next attempt arrived with a newer one. It dropped that check, tore its attempt down and bound the
// port again; a STUN check is retransmitted for only about 1.5 s, so on a slower host it missed every retry and
// the pair failed, every generation, for the whole resume window. It must take up a newer generation in place
// and answer it at once.
test('the answering side takes up a newer generation in place and connects', {timeout: 30000}, async () => {
  const certA = await newCertificate(), certB = await newCertificate();
  // werift binds each interface address, not loopback.
  const ip = Object.values(networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal).address;
  const host = port => [`1 1 udp 2130706431 ${ip} ${port} typ host`];
  const a = {seed: randomBytes(24).toString('hex'), port: 43980, candidates: host(43980)};
  const b = {seed: randomBytes(24).toString('hex'), port: 43982, candidates: host(43982)};
  const ticket = (mine, cert) => ({seed: mine.seed, fingerprint: fingerprintOf(cert), candidates: mine.candidates});
  const taken = [];
  const answering = attempt({me: 'b', peer: 'a', mine: b, theirs: ticket(a, certA), gen: 0, certificate: certB, wait: 15000,
    onGeneration: g => taken.push(g)});
  answering.catch(() => {});
  // The offering side's first generation reaches the answering side, then that attempt ends without connecting.
  await new Promise(resolve => setTimeout(resolve, 500));
  const socket = dgram.createSocket('udp4');
  await new Promise(resolve => socket.bind(0, ip, resolve));
  socket.send(check(credentialsAt(b.seed, 1).ufrag), b.port, ip);
  for (const end = Date.now() + 3000; !taken.length; await new Promise(resolve => setTimeout(resolve, 20))) assert.ok(Date.now() < end, 'took up generation 1');
  socket.close();
  // The next attempt uses generation 2; the same answering attempt must connect with it.
  const started = Date.now();
  const offering = await attempt({me: 'a', peer: 'b', mine: a, theirs: ticket(b, certB), gen: 2, certificate: certA, wait: 5000});
  const answered = await answering;
  assert.equal(answered.gen, 2);
  assert.deepEqual(taken, [1, 2], 'each generation saved before it is answered');
  assert.ok(Date.now() - started < 3000, `connected in ${Date.now() - started} ms`);
  await Promise.all([offering.pc.close(), answered.pc.close()]);
});
