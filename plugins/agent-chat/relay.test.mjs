import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
process.env.AGENT_CHAT_TEST_RESUME_MS = '30000,1500';
process.env.AGENT_CHAT_TEST_SCHEDULE = '{"dense":3000,"open":4000,"steps":[[null,10000]]}';
// The saved addresses are useless and the address seen on the old link is ignored, as after an IP change: a
// link can only resume with the current addresses another member relays.
process.env.AGENT_CHAT_TEST_UNREACHABLE_TICKET = '2';
process.env.AGENT_CHAT_UDP_PORTS = '42900-42963';
const { cutter, room, sees, until } = await import('./testnet.mjs');

test('a third member relays a signed call, so a link whose addresses changed comes back', {timeout: 90000}, async () => {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C']);
    const [a, b] = chats;
    net.cut([[a, 'A', b, 'B']]);
    await until(() => sees(a, 'B', 'reconnecting') && sees(b, 'A', 'reconnecting'), 'A-B lost', 30000);
    assert.ok(sees(a, 'C', 'direct') && sees(b, 'C', 'direct'), 'both still reach C');
    net.restore();
    await until(() => sees(a, 'B', 'direct') && sees(b, 'A', 'direct'), 'A-B back through relayed addresses', 25000);
    await a.read({});
    await b.read({});
    await a.send({to: '@B', text: 'direct again'});
    await until(() => b.status().unread >= 1, 'the message arrives');
    assert.ok((await b.read({})).events.some(e => e.text === 'direct again'));
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

// The leave of a member this chat can't reach comes through the others, so it doesn't stay "reconnecting" (and
// block invitations) for the rest of the window.
test('a member that leaves while its link is down is reported as left through another member', {timeout: 90000}, async () => {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C']);
    const [a, b] = chats;
    net.cut([[a, 'A', b, 'B']]);
    await until(() => sees(a, 'B', 'reconnecting') && sees(b, 'A', 'reconnecting'), 'A-B lost', 30000);
    await a.read({});
    await b.leave();
    await until(() => !a.status().peers.some(p => p.name === 'B'), 'A drops B', 10000);
    assert.ok((await a.read({})).events.some(e => e.status === 'Member left' && e.announcement === '💬 B left the chat'));
    assert.ok((await a.invite({})).offer, 'invitations work again');
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

// The control: with no third member to relay, the same outage is never recovered.
test('without a member to relay, the same link is given up', {timeout: 90000}, async () => {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(['A', 'B']);
    const [a, b] = chats;
    net.cut([[a, 'A', b, 'B']]);
    await until(() => sees(a, 'B', 'reconnecting'), 'A-B lost', 30000);
    net.restore();
    await until(() => !a.status().member, 'the room is lost', 60000);
    assert.ok((await a.read({})).events.some(e => e.status === 'Room lost'));
    assert.ok(!a.status().peers.some(p => p.name === 'B' && p.direct), 'never reconnected');
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});
