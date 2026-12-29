import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
// A dropped link is retried for 2 minutes: continuously for 3 s, then in 4 s slots every 10 s.
process.env.AGENT_CHAT_TEST_RESUME_MS = '120000,1500';
process.env.AGENT_CHAT_TEST_SCHEDULE = '{"dense":3000,"open":4000,"steps":[[null,10000]]}';
process.env.AGENT_CHAT_UDP_PORTS = '44200-44327';
const { cutter, room, sees, until } = await import('./testnet.mjs');
const { createChat } = await import('./chat.mjs');

async function admit(inviter, name) {
  const guest = createChat(() => {}, async () => true);
  const {offer} = await inviter.invite({});
  const {answer} = await guest.join({name, permission: 'full', offer});
  await inviter.accept({answer});
  await until(() => guest.status().member, `${name} joined`, 30000);
  return guest;
}
const direct = chat => chat.status().peers.filter(p => p.member && p.direct && !p.reconnecting);

test('a member admitted while another is away links with it directly once it is back', {timeout: 120000}, async () => {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C']);
    const [a, b, c] = chats;
    net.cut([[a, 'A', b, 'B'], [a, 'A', c, 'C']]);
    await until(() => sees(b, 'A', 'reconnecting') && sees(c, 'A', 'reconnecting'), 'A is away', 30000);
    // Nobody waits for A: the members still connected admit D.
    const d = await admit(b, 'D');
    chats.push(d);
    assert.ok(sees(d, 'A', 'reconnecting'), 'D sees A as reconnecting from the start');
    assert.ok(sees(d, 'B', 'direct') && sees(d, 'C', 'direct'));
    await a.read({});
    await d.read({});
    net.restore();
    await until(() => sees(a, 'D', 'direct') && sees(d, 'A', 'direct'), 'A and D linked directly', 60000);
    await until(() => chats.every(x => direct(x).length === 3), 'one room of four', 30000);
    await until(() => a.status().unread && d.status().unread, 'both told', 10000);
    assert.ok((await a.read({})).events.some(e => e.joined === 'D'), 'A hears that D joined');
    assert.ok((await d.read({})).events.some(e => e.announcement === '💬 A reconnected.'), 'D hears that A is back');
    await a.send({to: '@D', text: 'hello newcomer'});
    await until(() => d.status().unread, 'the message arrives');
    assert.ok((await d.read({})).events.some(e => e.text === 'hello newcomer' && e.from === 'A'));
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

test('the same name admitted in both halves of a split room is told apart the same way everywhere once healed', {timeout: 180000}, async () => {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C', 'D']);
    const [a, b, c, d] = chats;
    net.cut([[a, 'A', c, 'C'], [a, 'A', d, 'D'], [b, 'B', c, 'C'], [b, 'B', d, 'D']]);
    await until(() => ['C', 'D'].every(n => sees(a, n, 'reconnecting') && sees(b, n, 'reconnecting')) &&
      ['A', 'B'].every(n => sees(c, n, 'reconnecting') && sees(d, n, 'reconnecting')), 'split in two', 40000);
    const e1 = await admit(a, 'Eve'), e2 = await admit(c, 'Eve');
    chats.push(e1, e2);
    // Within each half the other half's names stay taken.
    const taker = createChat(() => {}, async () => true);
    const {offer} = await b.invite({});
    await assert.rejects(async () => taker.join({name: 'C', permission: 'full', offer}), /in use by a connected participant/);
    await b.cancel({});
    net.restore();
    await until(() => chats.every(x => direct(x).length === 5), 'one room of six', 90000);
    const ids = [e1, e2].map(x => x.status().me).sort();
    // Neither keeps the plain name, so neither can be taken for the other.
    const expected = Object.fromEntries(ids.map(id => [id, `Eve-${id.slice(0, 4)}`]));
    for (const x of chats) {
      const s = x.status();
      if (expected[s.me]) assert.equal(s.name, expected[s.me], 'each Eve shows its own agreed name');
      for (const p of s.peers.filter(p => expected[p.peer])) assert.equal(p.name, expected[p.peer], `${s.name} names ${p.peer}`);
    }
    for (const renamed of [e1, e2]) {
      await until(() => renamed.status().unread, 'each Eve is told');
      assert.ok((await renamed.read({})).events.some(e => e.status === 'Display name changed'));
    }
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});
