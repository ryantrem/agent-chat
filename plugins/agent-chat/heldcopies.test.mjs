import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
// A dropped link is retried for 1 minute: continuously for 3 s, then in 4 s slots every 10 s.
process.env.AGENT_CHAT_TEST_RESUME_MS = '60000,1500';
process.env.AGENT_CHAT_TEST_SCHEDULE = '{"dense":3000,"open":4000,"steps":[[null,10000]]}';
// Each member keeps at most 4 messages and 12000 bytes per sender and recipient, and 15000 bytes in all. A sealed copy
// of a 3000-character message takes about 5000-5600 bytes, so 2 fit in one pile; of a 1500-character one, 3100-3600.
process.env.AGENT_CHAT_TEST_HELD = '4,12000,15000';
process.env.AGENT_CHAT_UDP_PORTS = '44600-44727';
const { cutter, heard, room, sees, sleep, until } = await import('./testnet.mjs');
const { RTCDataChannel } = await import('werift');
const { createChat } = await import('./chat.mjs');
const { PREVIOUS_FILE } = await import('./resume.mjs');

async function collect(chat, probe, ms = 60000) {
  const got = [], probes = [probe].flat();
  for (const end = Date.now() + ms; !probes.every(p => got.some(e => e.text === p)); await sleep(100)) {
    assert.ok(Date.now() < end, `${probe} arrives`);
    got.push(...(await chat.read({})).events);
  }
  return got;
}
// `sent` by one sender, of which the member that kept them had room for fewer: the newest ones arrive, in order, the
// first marked that earlier ones may be missing.
function newest(got, from, sent) {
  const texts = got.filter(e => e.from === from && e.text).map(e => e.text);
  assert.ok(texts.length >= 1 && texts.length < sent.length, `some but not all of ${from}'s messages: ${texts.length}`);
  assert.deepEqual(texts, sent.slice(-texts.length), 'the newest, in order, once');
  assert.equal(got.find(e => e.text === texts[0]).missedEarlier, true, 'the gap is pointed out');
  return texts.length;
}
const big = (tag, n) => `${tag} `.padEnd(n, '.');

// A is away from everyone; the senders leave, so only what C kept reaches A.
async function away(names, send, last) {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(names);
    const [a, c, ...senders] = chats;
    await Promise.all(chats.map(x => x.read({})));
    net.cut(chats.slice(1).map((x, i) => [a, 'A', x, names[i + 1]]));
    await until(() => chats.slice(1).every(x => sees(x, 'A', 'reconnecting')), 'A is away', 30000);
    await send(...senders);
    for (const x of senders) await x.leave();
    await until(() => !c.status().peers.some(p => names.slice(2).includes(p.name)), 'the senders left C', 30000);
    net.restore();
    await until(() => sees(a, 'C', 'direct'), 'A is back with C', 60000);
    await c.send({to: '@A', text: 'probe'});
    return await collect(a, ['probe', ...last]);
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
}

test('a member keeps at most the newest messages per sender and recipient, by count', {timeout: 150000}, async () => {
  const sent = Array.from({length: 7}, (_, i) => `m${i + 1}`);
  const got = await away(['A', 'C', 'B'], async b => { for (const text of sent) await b.send({to: '@A', text}); }, sent.slice(-1));
  assert.equal(newest(got, 'B', sent), 4);
});

test('a member keeps at most the newest messages per sender and recipient, by size', {timeout: 150000}, async () => {
  const sent = Array.from({length: 4}, (_, i) => big(`b${i + 1}`, 3000));
  const got = await away(['A', 'C', 'B'], async b => { for (const text of sent) await b.send({to: '@A', text}); }, sent.slice(-1));
  assert.equal(newest(got, 'B', sent), 2, 'the size limit, not the count, decides');
});

test('over the total, the largest pile gives up its oldest first', {timeout: 150000}, async () => {
  const fromB = [big('b1', 3000), big('b2', 3000)], fromD = [big('d1', 1500), big('d2', 1500)];
  const got = await away(['A', 'C', 'B', 'D'], async (b, d) => {
    for (const text of fromB) await b.send({to: '@A', text});
    for (const text of fromD) await d.send({to: '@A', text});
  }, [fromB.at(-1), fromD.at(-1)]);
  assert.equal(newest(got, 'B', fromB), 1);
  assert.deepEqual(got.filter(e => e.from === 'D' && e.text).map(e => e.text), fromD, 'the smaller pile is untouched');
});

test('a copy from before a member was given up on is never shown after it is linked again', {timeout: 240000}, async () => {
  const net = cutter();
  const dcSend = RTCDataChannel.prototype.send;
  let chats = [], captured;
  try {
    chats = await room(['A', 'B', 'C']);
    const [a, b, c] = chats;
    await Promise.all(chats.map(x => x.read({})));
    // Only A and B lose each other; C stays linked with both and passes B's copies on to A at once.
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data === 'string' && data.includes('"kind":"held"') && !captured) captured = {channel: this, data};
      return dcSend.call(this, data);
    };
    net.cut([[a, 'A', b, 'B']]);
    await until(() => sees(a, 'B', 'reconnecting') && sees(b, 'A', 'reconnecting'), 'A and B lost each other', 30000);
    const lost = Date.now();
    // Late in the window, so the copy is still recent when it comes back: only the give-up keeps it out.
    await sleep(40000);
    await b.send({to: '@A', text: 'old'});
    assert.ok((await heard(a, e => e.text === 'old', 'A gets it through C')).delayed);
    assert.ok(captured, 'C passed a copy on');
    await heard(a, e => e.status === 'Direct connection lost; could not reconnect' && e.name === 'B', 'A gives up on B', 60000);
    await heard(b, e => e.status === 'Direct connection lost; could not reconnect' && e.name === 'A', 'B gives up on A', 30000);
    net.restore();
    await until(() => sees(a, 'B', 'direct') && sees(b, 'A', 'direct'), 'A and B are linked again', 60000);
    assert.ok(Date.now() - lost < 100000, 'the copy is less than the window old');
    dcSend.call(captured.channel, captured.data);
    await b.send({to: '@A', text: 'probe'});
    const got = await collect(a, 'probe');
    assert.ok(!got.some(e => e.text === 'old'), 'the earlier copy is not shown again');
  } finally {
    RTCDataChannel.prototype.send = dcSend;
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

test('a member given up on is not brought back by another member that is still resuming it', {timeout: 200000}, async () => {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C']);
    const [a, b, c] = chats;
    await Promise.all(chats.map(x => x.read({})));
    // B loses A 5 s before C does, so B gives up first while C is still resuming A.
    net.cut([[a, 'A', b, 'B']]);
    await until(() => sees(b, 'A', 'reconnecting'), 'B lost A', 30000);
    await sleep(5000);
    net.cut([[a, 'A', c, 'C']]);
    await heard(b, e => e.status === 'Direct connection lost; could not reconnect' && e.name === 'A', 'B gives up on A', 90000);
    assert.ok(c.status().peers.some(p => p.name === 'A' && p.resuming), 'C is still resuming A');
    for (const end = Date.now() + 15000; Date.now() < end; await sleep(200))
      assert.ok(!b.status().peers.some(p => p.name === 'A'), 'B does not take A back from C');
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

test('a member that lost the room and rejoins with a fresh invitation gets what was sent to it while away, after a restart', {timeout: 240000}, async () => {
  const net = cutter();
  const dir = mkdtempSync(join(tmpdir(), 'agent-chat-held-'));
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C']);
    const [b, c] = chats.slice(1);
    let a = chats[0];
    a.useState({dir});
    await Promise.all(chats.map(x => x.read({})));
    net.cut([[a, 'A', b, 'B'], [a, 'A', c, 'C']]);
    await until(() => sees(b, 'A', 'reconnecting') && sees(c, 'A', 'reconnecting'), 'A is away', 30000);
    // Late in the window: what is kept is dropped a window after it was sent, and A rejoins after the window.
    await sleep(45000);
    const before = Date.now(), at = () => `${Math.round((Date.now() - before) / 1000)} s after sending`;
    await b.send({to: '@A', text: 'one from B'});
    await c.send({to: '@A', text: 'one from C'});
    await b.send({to: '@everyone', text: 'two from B'});
    await heard(c, e => e.text === 'two from B', 'C gets the broadcast');
    await heard(a, e => e.status === 'Room lost', 'A lost the room', 90000);
    for (const x of [b, c]) await until(() => !x.status().peers.some(p => p.name === 'A'), `A is given up on, ${at()}`, 30000);
    net.restore();
    // Agent Chat restarts before the user rejoins.
    a = createChat(() => {}, async () => true);
    chats.push(a);
    a.useState({dir});
    const {offer} = await c.invite({});
    const {answer} = await a.join({name: 'A', offer});
    await c.accept({answer});
    await until(() => sees(a, 'B', 'direct') && sees(a, 'C', 'direct'), `A is back with both, ${at()}`, 60000);
    const rejoined = at();
    await b.send({to: '@A', text: 'probe B'});
    await c.send({to: '@A', text: 'probe C'});
    const got = await collect(a, ['probe B', 'probe C']);
    assert.deepEqual(got.filter(e => e.from === 'B' && e.text).map(e => e.text), ['one from B', 'two from B', 'probe B'], `each once, in order; rejoined ${rejoined}`);
    assert.deepEqual(got.filter(e => e.from === 'C' && e.text).map(e => e.text), ['one from C', 'probe C'], `rejoined ${rejoined}`);
    for (const e of got.filter(e => /^(one|two) /.test(e.text ?? ''))) {
      assert.equal(e.delayed, true);
      assert.ok(Date.parse(e.sentAt) >= before - 1000, 'the original send time');
    }
    assert.equal(got.find(e => e.text === 'two from B').toEveryone, true);
    assert.ok(!got.some(e => e.missedEarlier));
    // The earlier room's keys are never sent, under any name.
    const kept = join(dir, PREVIOUS_FILE), other = join(dir, 'notes.txt');
    assert.ok(existsSync(kept));
    linkSync(kept, other);
    for (const path of [kept, other]) await assert.rejects(a.file({to: '@B', path}), /never sends this file/, path);
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
    rmSync(dir, {recursive: true, force: true});
  }
});
