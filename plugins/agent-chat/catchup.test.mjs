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
const { RTCDataChannel } = await import('werift');

async function admit(inviter, name) {
  const guest = createChat(() => {}, async () => true);
  const {offer} = await inviter.invite({});
  const {answer} = await guest.join({name, offer});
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
    await assert.rejects(async () => taker.join({name: 'C', offer}), /in use by a connected participant/);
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

test('a participant renames itself; a name in use or invalid is refused, and the old name is free again', {timeout: 120000}, async () => {
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C']);
    const [a, b, c] = chats;
    await Promise.all(chats.map(x => x.read({})));
    await assert.rejects(a.rename({name: 'B'}), /in use by a connected participant/);
    await assert.rejects(a.rename({name: '-bad'}), /Use a display name/);
    await assert.rejects(a.rename({name: 'A'}), /already A/);
    await assert.rejects(a.rename({name: 'B-1a2b'}), /kept for telling two participants/);
    const done = await a.rename({name: 'Zed'});
    assert.deepEqual([done.name, done.previous], ['Zed', 'A']);
    await until(() => sees(b, 'Zed', 'direct') && sees(c, 'Zed', 'direct'), 'everyone sees the new name');
    for (const x of [b, c]) {
      await until(() => x.status().unread, 'told');
      assert.ok((await x.read({})).events.some(e => e.status === 'Display name changed' && e.announcement === '💬 A is now Zed'));
    }
    await b.send({to: '@Zed', text: 'hi Zed'});
    await until(() => a.status().unread, 'message to the new name');
    assert.ok((await a.read({})).events.some(e => e.text === 'hi Zed'));
    // Nobody holds A any more, so another participant may take it.
    await c.rename({name: 'A'});
    await until(() => sees(a, 'A', 'direct') && sees(b, 'A', 'direct'), 'C is now A');
  } finally {
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

test('a member away during a rename sees the new name once back, and a newcomer sees it from the start', {timeout: 150000}, async () => {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C']);
    const [a, b, c] = chats;
    net.cut([[a, 'A', c, 'C']]);
    await until(() => sees(a, 'C', 'reconnecting') && sees(c, 'A', 'reconnecting'), 'C is away from A', 30000);
    await Promise.all(chats.map(x => x.read({})));
    // A reconnecting member still holds its name.
    await assert.rejects(a.rename({name: 'C'}), /in use by a connected participant/);
    await a.rename({name: 'Zed'});
    await until(() => sees(b, 'Zed', 'direct'), 'B sees the new name');
    const d = await admit(b, 'D');
    chats.push(d);
    await until(() => sees(d, 'Zed', 'direct'), 'D sees the new name');
    assert.ok(!d.status().peers.some(p => p.name === 'A'));
    net.restore();
    await until(() => sees(c, 'Zed', 'direct') && sees(a, 'C', 'direct'), 'C is back and sees the new name', 60000);
    await until(() => c.status().unread, 'C is told');
    assert.ok((await c.read({})).events.some(e => e.status === 'Display name changed' && e.announcement === '💬 A is now Zed'));
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

test('two members that take the same new name while apart are both told apart, the same way everywhere', {timeout: 150000}, async () => {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C']);
    const [a, b, c] = chats;
    net.cut([[a, 'A', c, 'C']]);
    await until(() => sees(a, 'C', 'reconnecting') && sees(c, 'A', 'reconnecting'), 'A and C apart', 30000);
    await Promise.all([a.rename({name: 'Zed'}), c.rename({name: 'Zed'})]);
    net.restore();
    const expected = Object.fromEntries([a, c].map(x => x.status().me).map(id => [id, `Zed-${id.slice(0, 4)}`]));
    const agreed = () => chats.every(x => {
      const s = x.status();
      return (!expected[s.me] || s.name === expected[s.me]) &&
        Object.entries(expected).every(([id, n]) => id === s.me || s.peers.some(p => p.peer === id && p.name === n && p.direct && !p.reconnecting));
    });
    await until(agreed, 'both suffixed everywhere', 60000);
    for (const x of [a, c]) assert.ok((await x.read({})).events.some(e => e.status === 'Display name changed'), 'each is told');
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

test('a rename to a name a newcomer took in the other half of a split: both are told apart, the same way everywhere', {timeout: 180000}, async () => {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C', 'D']);
    const [a, b, c, d] = chats;
    net.cut([[a, 'A', c, 'C'], [a, 'A', d, 'D'], [b, 'B', c, 'C'], [b, 'B', d, 'D']]);
    await until(() => ['C', 'D'].every(n => sees(a, n, 'reconnecting') && sees(b, n, 'reconnecting')) &&
      ['A', 'B'].every(n => sees(c, n, 'reconnecting') && sees(d, n, 'reconnecting')), 'split in two', 40000);
    const e = await admit(a, 'E');
    chats.push(e);
    // C's half has not heard of E, so C may take the name.
    await c.rename({name: 'E'});
    await Promise.all(chats.map(x => x.read({})));
    net.restore();
    const cId = c.status().me, eId = e.status().me;
    await until(() => chats.every(x => x.status().peers.filter(p => p.member && p.direct && !p.reconnecting).length === 4), 'one room of five', 90000);
    await until(() => chats.every(x => {
      const s = x.status();
      const nameOf = id => id === s.me ? s.name : s.peers.find(p => p.peer === id)?.name;
      return nameOf(eId) === `E-${eId.slice(0, 4)}` && nameOf(cId) === `E-${cId.slice(0, 4)}`;
    }), 'both told apart everywhere', 30000);
    for (const x of [c, e]) assert.ok((await x.read({})).events.some(v => v.status === 'Display name changed' && !v.peer), 'each is told');
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

// The newcomer commits as soon as the inviter tells it to, then tells its links who it is linked with. Under load
// that reached a member before the inviter's own commit did, on another channel; the member rejected it, closed its
// link to the newcomer and never finished the admission (the identity test's intermittent 'Replayer joined').
test('what a newcomer sends right after it is admitted waits for each member’s own commit', {timeout: 60000}, async () => {
  const dcSend = RTCDataChannel.prototype.send;
  let chats = [], held = false;
  try {
    chats = await room(['A', 'B']);
    const [a, b] = chats;
    // The inviter's first commit goes to its existing member B; hold just that one back.
    RTCDataChannel.prototype.send = function (data) {
      if (!held && typeof data === 'string' && data.includes('"kind":"commit"')) {
        held = true;
        setTimeout(() => dcSend.call(this, data), 1500);
        return;
      }
      return dcSend.call(this, data);
    };
    const events = [];
    const c = await admit(a, 'C');
    chats.push(c);
    assert.ok(held, 'the commit to B was held back');
    await until(() => chats.every(x => direct(x).length === 2), 'all three linked', 5000);
    for (const e of (await b.read({})).events) events.push(e);
    assert.ok(events.some(e => e.joined === 'C'), 'B saw C join');
    assert.ok(!b.status().peers.some(p => p.reconnecting || p.resuming), 'nothing to reconnect');
  } finally {
    RTCDataChannel.prototype.send = dcSend;
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});
