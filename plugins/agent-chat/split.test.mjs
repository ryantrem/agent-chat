import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
// A dropped link is retried for 40 s: continuously for 3 s, then in 4 s slots every 10 s.
process.env.AGENT_CHAT_TEST_RESUME_MS = '40000,1500';
process.env.AGENT_CHAT_TEST_SCHEDULE = '{"dense":3000,"open":4000,"steps":[[null,10000]]}';
process.env.AGENT_CHAT_UDP_PORTS = '44000-44063';
const { cutter, room, sees, until } = await import('./testnet.mjs');
const { createChat } = await import('./chat.mjs');

// Two home machines and two cloud PCs: each half loses the other at once and no member bridges them. Each half
// keeps the other as reconnecting, and the room is whole again once the path is back, with no new invitation.
test('a room split 2+2 heals into one room of four', {timeout: 120000}, async () => {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C', 'D']);
    const [a, b, c, d] = chats;
    net.cut([[a, 'A', c, 'C'], [a, 'A', d, 'D'], [b, 'B', c, 'C'], [b, 'B', d, 'D']]);
    const halves = [[a, b, ['C', 'D'], 'B'], [b, a, ['C', 'D'], 'A'], [c, d, ['A', 'B'], 'D'], [d, c, ['A', 'B'], 'C']];
    await until(() => halves.every(([x, , away]) => away.every(n => sees(x, n, 'reconnecting'))), 'each half keeps the other as reconnecting', 40000);
    await until(() => a.status().peers.find(p => p.name === 'C')?.lostContact, 'past the continuous retries', 20000);
    for (const [x, , , mate] of halves) {
      assert.ok(sees(x, mate, 'direct'), 'each half still works');
      assert.equal(x.status().member, true);
    }
    net.restore();
    await until(() => chats.every(x => x.status().peers.filter(p => p.member && p.direct && !p.reconnecting).length === 3), 'one room of four again', 25000);
    for (const x of chats) await x.read({});
    await a.send({to: '@everyone', text: 'whole again'});
    await until(() => d.status().unread >= 1 && c.status().unread >= 1, 'the other half gets the message');
    assert.ok((await d.read({})).events.some(e => e.text === 'whole again'));
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

test('while a member is away a join fails at once naming them; one that stays away is given up at the end of the window, which wakes the session', {timeout: 120000}, async () => {
  const net = cutter();
  let chats = [], woken = 0;
  try {
    chats = await room(['A', 'B', 'C'], () => woken++);
    const [a, b, c] = chats;
    const d = createChat(() => {}, async () => true);
    chats.push(d);
    const {offer} = await a.invite({});
    net.cut([[a, 'A', c, 'C']]);
    await until(() => sees(a, 'C', 'reconnecting'), 'C reconnecting', 30000);
    const lost = Date.now();
    await assert.rejects(async () => a.invite({}), /Reconnecting to C; invite again once they are back/);
    // Past the continuous retries C may be away for hours, so a join with an earlier invitation does not wait.
    await until(() => a.status().peers.find(p => p.name === 'C')?.lostContact, 'past the continuous retries');
    const {answer} = await d.join({name: 'D', permission: 'full', offer});
    const asked = Date.now();
    await a.accept({answer});
    await until(() => a.status().unread, 'the join fails', 10000);
    assert.ok(Date.now() - asked < 10000);
    const notice = (await a.read({})).events.find(e => e.announcement?.includes('D did not join'));
    assert.match(notice.announcement, /C is reconnecting; a new participant can join once that member is back or Agent Chat gives up on them/);
    assert.equal(d.status().member, false);
    const before = woken;
    await until(() => !a.status().peers.some(p => p.name === 'C'), 'C is given up', 60000);
    assert.ok(Date.now() - lost > 30000, 'not before the window ends');
    await until(() => woken > before, 'giving up wakes the session');
    const events = (await a.read({})).events;
    assert.ok(events.some(e => e.status === 'Direct connection lost; could not reconnect' &&
      e.announcement === '💬 Gave up on C after 40 seconds. To bring them back, run `/agent-chat invite` and send them the code.'));
    assert.ok(sees(a, 'B', 'direct') && a.status().member, 'the room goes on with B');
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

