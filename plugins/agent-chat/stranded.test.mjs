import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
// Away from the default range, which parallel tests and a live Agent Chat also use.
process.env.AGENT_CHAT_UDP_PORTS = '45000-45999';
// 60 s invitations, a 20 s admission window and a 3 s admission queue.
process.env.AGENT_CHAT_TEST_TIMING = '60000,20000,3000';
const { createChat } = await import('./chat.mjs');

// Astra review 4: an answer that times out in the admission queue fails before the inviter applies it, so
// nothing can reach the guest, which keeps waiting; the inviter's notice says to tell them.
test('a queued join that times out tells the inviter to relay it to the guest', {timeout: 60000}, async () => {
  const [a, b, c] = [0, 1, 2].map(() => createChat(() => {}, async () => true));
  const bind = dgram.Socket.prototype.bind, send = dgram.Socket.prototype.send;
  const silenced = new Set();
  let silence = false;
  dgram.Socket.prototype.bind = function (...args) {
    if (silence) silenced.add(this);
    return bind.apply(this, args);
  };
  dgram.Socket.prototype.send = function (...args) {
    if (!silenced.has(this)) return send.apply(this, args);
    args.findLast(arg => typeof arg === 'function')?.(null);
  };
  try {
    await a.create({name: 'A', permission: 'full'});
    const first = await a.invite({}), second = await a.invite({});
    // B's admission stalls (its packets are dropped), holding the lock while C's answer waits in the queue.
    silence = true;
    const {answer: bAnswer} = await b.join({name: 'B', permission: 'full', offer: first.offer});
    silence = false;
    const {answer: cAnswer} = await c.join({name: 'C', permission: 'full', offer: second.offer});
    await a.accept({answer: bAnswer});
    await a.accept({answer: cAnswer});
    let notice;
    for (const end = Date.now() + 15000; !notice; await sleep(200)) {
      assert.ok(Date.now() < end, 'the queued join times out');
      notice = (await a.read({})).events.find(e => e.announcement?.includes('C did not join'));
    }
    assert.match(notice.announcement, /Admission queue timed out\. C cannot see this failure and keeps waiting: tell them the join failed/);
    assert.equal(c.status().member, false);
  } finally {
    dgram.Socket.prototype.bind = bind;
    dgram.Socket.prototype.send = send;
    await Promise.allSettled([a, b, c].map(chat => chat.leave()));
  }
});
