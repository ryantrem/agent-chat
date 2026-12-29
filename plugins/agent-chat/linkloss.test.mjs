import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { test } from 'node:test';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
// A dropped link is resumed for this long (and rebuilt this soon after disconnecting) before it is given up.
process.env.AGENT_CHAT_TEST_RESUME_MS = '15000,1500';
// The Windows default range on every platform, so links hold their ports.
process.env.AGENT_CHAT_UDP_PORTS = '42800-42863';
const { createChat } = await import('./chat.mjs');
const { claimPort } = await import('./udpports.mjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (ok, what, ms = 20000) => { for (const end = Date.now() + ms; !ok(); await sleep(100)) assert.ok(Date.now() < end, what); };

// Two members in this process; every UDP send is dropped while blocked, like a Wi-Fi roam or VPN toggle.
test('a 10 s network outage does not remove a member', {timeout: 60000}, async () => {
  const a = createChat(() => {}, async () => true), b = createChat(() => {}, async () => true);
  const send = dgram.Socket.prototype.send;
  let blocked = false, over = false, taking;
  const taken = [];
  dgram.Socket.prototype.send = function (...args) {
    if (!blocked) return send.apply(this, args);
    args.findLast(arg => typeof arg === 'function')?.(null);
  };
  try {
    await a.create({name: 'A', permission: 'full'});
    const {offer} = await a.invite({});
    const {answer} = await b.join({name: 'B', permission: 'full', offer});
    await a.accept({answer});
    await until(() => b.status().member, 'B joined');
    const ports = new Set([a, b].flatMap(chat => chat.status().peers.flatMap(p => p.rawUdp.map(r => Number(r.socket.split(':').pop())))));
    assert.equal(ports.size, 2);
    // New links keep looking for a port. One that took a dropped link's port while its sockets were closed used to
    // end the resume: the answering side then waited without a socket until the other side had given up.
    taking = (async () => {
      for (; !over; await sleep(5)) for (const port of ports) {
        const release = await claimPort(port);
        if (release) { taken.push(port); await release(); }
      }
    })();
    blocked = true;
    // werift reports disconnected after about 6 s; this outage is well past that.
    await sleep(10000);
    blocked = false;
    await until(() => a.status().peers.some(p => p.member && p.direct && !p.reconnecting), 'the link recovers');
    assert.deepEqual(taken, [], 'the ports stay held through the resume');
    assert.equal(b.status().member, true);
    await a.send({text: 'after the outage'});
    await until(() => b.status().unread >= 2, 'the message arrives');
    assert.ok((await b.read({})).events.some(e => e.text === 'after the outage'));
  } finally {
    over = true;
    await taking;
    dgram.Socket.prototype.send = send;
    await Promise.allSettled([a.leave(), b.leave()]);
  }
});

// One link between two members is lost while a third still sees both. A later join used to fail as a roster
// mismatch; now it goes ahead, and the two members link again through the third (catch-up) once the dropped link is
// given up, on fresh ports.
test('a lost link between two members does not stop a join, and heals through the others', {timeout: 150000}, async () => {
  const [a, b, c, d] = [0, 1, 2, 3].map(() => createChat(() => {}, async () => true));
  const send = dgram.Socket.prototype.send;
  // Only the dropped link's own path (its port pairs) is cut, so a new link that happens to reuse one of its ports works.
  const cut = new Set();
  dgram.Socket.prototype.send = function (...args) {
    let from;
    try { from = this.address().port; } catch {}
    const to = typeof args[1] === 'number' && typeof args[2] === 'number' && args.length >= 5 ? args[3] : args[1];
    if (!cut.has(`${from}>${to}`)) return send.apply(this, args);
    args.findLast(arg => typeof arg === 'function')?.(null);
  };
  const admit = async (guest, name) => {
    const {offer} = await a.invite({});
    const {answer} = await guest.join({name, permission: 'full', offer});
    await a.accept({answer});
    await until(() => guest.status().member, `${name} joined`, 30000);
  };
  const ports = (chat, other) => chat.status().peers.find(p => p.name === other).rawUdp.map(r => Number(r.socket.split(':').pop()));
  const linked = (x, n) => x.status().peers.some(p => p.name === n && p.member && p.direct && !p.reconnecting);
  try {
    await a.create({name: 'A', permission: 'full'});
    await admit(b, 'B');
    await admit(c, 'C');
    await until(() => linked(b, 'C'), 'B sees C');
    const [pb, pc] = [ports(b, 'C'), ports(c, 'B')];
    for (const x of pb) for (const y of pc) cut.add(`${x}>${y}`).add(`${y}>${x}`);
    await until(() => b.status().peers.some(p => p.name === 'C' && p.resuming), 'the B-C link drops', 60000);
    await admit(d, 'D');
    await until(() => ['A', 'B', 'C'].every(n => linked(d, n)), 'D links with everyone', 30000);
    await until(() => linked(b, 'C') && linked(c, 'B'), 'B and C link again through A', 90000);
  } finally {
    dgram.Socket.prototype.send = send;
    await Promise.allSettled([a, b, c, d].map(chat => chat.leave()));
  }
});
