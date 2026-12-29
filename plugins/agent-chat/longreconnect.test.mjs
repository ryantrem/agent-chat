import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { test } from 'node:test';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
// A dropped link is retried for an hour: continuously for 3 s, then only in 3 s slots every 10 minutes, so
// between slots only a wake can bring it back.
process.env.AGENT_CHAT_TEST_RESUME_MS = '3600000,1500';
process.env.AGENT_CHAT_TEST_SCHEDULE = '{"dense":3000,"open":3000,"steps":[[null,600000]]}';
process.env.AGENT_CHAT_UDP_PORTS = '43700-43763';
const { createChat } = await import('./chat.mjs');
const { participantsTable } = await import('./statustable.mjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (ok, what, ms = 20000) => { for (const end = Date.now() + ms; !ok(); await sleep(100)) assert.ok(Date.now() < end, what); };

test('a long outage: retries stay silent, a wake reconnects at once, and only the reconnect wakes the session', {timeout: 90000}, async () => {
  let woken = 0;
  const a = createChat(() => woken++, async () => true), b = createChat(() => {}, async () => true);
  const send = dgram.Socket.prototype.send;
  let blocked = false;
  dgram.Socket.prototype.send = function (...args) {
    if (!blocked) return send.apply(this, args);
    args.findLast(arg => typeof arg === 'function')?.(null);
  };
  const peer = () => a.status().peers.find(p => p.name === 'B');
  try {
    await a.create({name: 'A', permission: 'full'});
    const {offer} = await a.invite({});
    const {answer} = await b.join({name: 'B', permission: 'full', offer});
    await a.accept({answer});
    await until(() => b.status().member && peer()?.direct, 'B joined');
    await a.read({});
    // Out of the way of the 10-minute slot, so only the wake below can reconnect.
    const toSlot = 600000 - Date.now() % 600000;
    if (toSlot < 50000) await sleep(toSlot + 4000);
    const before = woken;
    blocked = true;
    await until(() => peer()?.lostContact, 'lost contact is noted after the continuous retries', 30000);
    assert.equal(peer().reconnecting, true);
    assert.match(peer().since, /^\d{1,2}:\d\d [AP]M$/);
    assert.match(participantsTable(a.status()).text, /\| \*\*B\*\* \(reconnecting since \d{1,2}:\d\d [AP]M; next try \d{1,2}:\d\d [AP]M\) \|/);
    assert.equal(a.status().unread, 0, 'lost contact is not counted as unread');
    assert.equal(woken, before, 'retrying and losing contact start no model turn');
    blocked = false;
    // Reachable again, but neither side tries until its next slot.
    await sleep(5000);
    assert.equal(peer().reconnecting, true);
    assert.equal(woken, before);
    const woke = Date.now();
    a.woke();
    b.woke();
    await until(() => peer()?.direct && !peer().reconnecting, 'a wake reconnects at once', 15000);
    assert.ok(Date.now() - woke < 15000);
    await until(() => woken > before, 'the reconnect wakes the session');
    const events = (await a.read({})).events;
    assert.ok(events.some(e => /^💬 Lost contact with B\. Agent Chat will keep trying for 60 minutes; no new invitation is needed\.$/.test(e.announcement ?? '')));
    assert.ok(events.some(e => e.announcement === '💬 B reconnected.'));
    await b.read({});
    await a.send({text: 'after the outage'});
    await until(() => b.status().unread >= 1, 'the message arrives');
    assert.ok((await b.read({})).events.some(e => e.text === 'after the outage'));
  } finally {
    dgram.Socket.prototype.send = send;
    await Promise.allSettled([a.leave(), b.leave()]);
  }
});
