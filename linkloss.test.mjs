import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { test } from 'node:test';
import { createChat } from './chat.mjs';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (ok, what, ms = 20000) => { for (const end = Date.now() + ms; !ok(); await sleep(100)) assert.ok(Date.now() < end, what); };

// Two members in this process; every UDP send is dropped while blocked, like a Wi-Fi roam or VPN toggle.
test('a 10 s network outage does not remove a member', {timeout: 60000}, async () => {
  const a = createChat(() => {}, async () => true), b = createChat(() => {}, async () => true);
  const send = dgram.Socket.prototype.send;
  let blocked = false;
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
    blocked = true;
    // werift reports disconnected after about 6 s; this outage is well past that.
    await sleep(10000);
    blocked = false;
    await until(() => a.status().peers.some(p => p.member && p.direct && !p.reconnecting), 'the link recovers');
    assert.equal(b.status().member, true);
    await a.send({text: 'after the outage'});
    await until(() => b.status().unread >= 2, 'the message arrives');
    assert.ok((await b.read({})).events.some(e => e.text === 'after the outage'));
  } finally {
    dgram.Socket.prototype.send = send;
    await Promise.allSettled([a.leave(), b.leave()]);
  }
});
