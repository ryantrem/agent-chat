import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
// A dropped link is retried for 2 minutes: continuously for 3 s, then in 4 s slots every 10 s.
process.env.AGENT_CHAT_TEST_RESUME_MS = '120000,1500';
process.env.AGENT_CHAT_TEST_SCHEDULE = '{"dense":3000,"open":4000,"steps":[[null,10000]]}';
process.env.AGENT_CHAT_UDP_PORTS = '44400-44527';
const { cutter, heard, room, sees, until } = await import('./testnet.mjs');
const { createChat } = await import('./chat.mjs');
const { RTCDataChannel } = await import('werift');

const direct = chat => chat.status().peers.filter(p => p.member && p.direct && !p.reconnecting);
// Everything a chat shows until `probe` (sent last on the same channel) arrives.
async function collect(chat, probe, ms = 60000) {
  const got = [], probes = [probe].flat();
  for (const end = Date.now() + ms; !probes.every(p => got.some(e => e.text === p)); await new Promise(r => setTimeout(r, 100))) {
    assert.ok(Date.now() < end, `${probe} arrives`);
    got.push(...(await chat.read({})).events);
  }
  return got;
}

test('messages sent while a member is away reach it from another member, in order, once, after the sender left', {timeout: 150000}, async () => {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C']);
    const [a, b, c] = chats;
    await Promise.all(chats.map(x => x.read({})));
    net.cut([[a, 'A', b, 'B'], [a, 'A', c, 'C']]);
    await until(() => sees(b, 'A', 'reconnecting') && sees(c, 'A', 'reconnecting'), 'A is away', 30000);
    const before = Date.now();
    await b.send({to: '@A', text: 'one for A'});
    await b.send({to: '@everyone', text: 'two for all'});
    await b.send({to: '@A', text: 'three for A'});
    await heard(c, e => e.text === 'two for all', 'C gets the broadcast');
    await b.leave();
    await heard(c, e => e.status === 'Member left', 'C sees B leave');
    net.restore();
    await until(() => sees(a, 'C', 'direct'), 'A is back with C', 60000);
    await c.send({to: '@A', text: 'probe'});
    const got = await collect(a, 'probe');
    const texts = got.filter(e => e.from === 'B' && e.text).map(e => e.text);
    assert.deepEqual(texts, ['one for A', 'two for all', 'three for A'], 'each once, in the sender\u2019s order');
    for (const e of got.filter(e => e.from === 'B' && e.text)) {
      assert.equal(e.delayed, true);
      assert.ok(Date.parse(e.sentAt) >= before - 1000 && Date.parse(e.sentAt) <= Date.now(), 'the original send time');
    }
    assert.equal(got.find(e => e.text === 'two for all').toEveryone, true);
    // C was a holder, never a recipient of the direct ones.
    const atC = (await c.read({})).events;
    assert.ok(!atC.some(e => /for A/.test(e.text ?? '')), 'C never shows messages to A');
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

// After a resume, the peer replays what it hasn't confirmed once this side's resume-hello arrives. A message sent
// in between must not overtake that replay: the recipient would take its number as the newest shown and drop the rest.
test('a message sent right after a resume does not overtake the replay of the ones sent while away', {timeout: 150000}, async () => {
  const net = cutter();
  const dcSend = RTCDataChannel.prototype.send;
  let chats = [];
  try {
    chats = await room(['A', 'B']);
    const [a, b] = chats;
    await Promise.all(chats.map(x => x.read({})));
    net.cut([[a, 'A', b, 'B']]);
    await until(() => sees(a, 'B', 'reconnecting') && sees(b, 'A', 'reconnecting'), 'A and B lost each other', 30000);
    for (const text of ['m1', 'm2', 'm3']) await b.send({to: '@A', text});
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data === 'string' && data.includes('"kind":"resume-hello"')) return void setTimeout(() => { try { dcSend.call(this, data); } catch {} }, 2000);
      return dcSend.call(this, data);
    };
    net.restore();
    await until(() => sees(a, 'B', 'direct') && sees(b, 'A', 'direct'), 'A and B are linked again', 60000);
    await b.send({to: '@A', text: 'probe'});
    const got = (await collect(a, ['m3', 'probe'], 20000)).filter(e => e.from === 'B' && e.text);
    assert.deepEqual(got.map(e => e.text), ['m1', 'm2', 'm3', 'probe'], 'each once, in order');
    assert.ok(got.slice(0, 3).every(e => e.delayed), 'the ones sent while away are marked delayed');
    assert.ok(!got[3].delayed, 'the one sent after the resume is not');
  } finally {
    RTCDataChannel.prototype.send = dcSend;
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

test('a member away from everyone gets each missed message once, whether from the sender or another member', {timeout: 150000}, async () => {
  const net = cutter();
  let chats = [];
  try {
    chats = await room(['A', 'B', 'C']);
    const [a, b, c] = chats;
    await Promise.all(chats.map(x => x.read({})));
    net.cut([[a, 'A', b, 'B'], [a, 'A', c, 'C']]);
    await until(() => sees(b, 'A', 'reconnecting') && sees(c, 'A', 'reconnecting'), 'A is away', 30000);
    for (let i = 1; i <= 5; i++) await b.send({to: '@A', text: `m${i}`});
    await c.send({to: '@everyone', text: 'from C'});
    net.restore();
    await until(() => sees(a, 'B', 'direct') && sees(a, 'C', 'direct'), 'A is back with both', 60000);
    await b.send({to: '@A', text: 'probe B'});
    await c.send({to: '@A', text: 'probe C'});
    const got = await collect(a, ['probe B', 'probe C']);
    const fromB = got.filter(e => e.from === 'B' && e.text).map(e => e.text);
    assert.deepEqual(fromB, ['m1', 'm2', 'm3', 'm4', 'm5', 'probe B'], 'no duplicates, in order');
    assert.deepEqual(got.filter(e => e.from === 'C' && e.text).map(e => e.text), ['from C', 'probe C']);
    assert.ok(got.filter(e => /^m\d$/.test(e.text ?? '')).every(e => e.delayed && e.sentAt));
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

test('a copy altered by the member passing it on is not shown', {timeout: 150000}, async () => {
  const net = cutter();
  const dcSend = RTCDataChannel.prototype.send;
  let chats = [], altered = 0;
  try {
    chats = await room(['A', 'B', 'C']);
    const [a, b, c] = chats;
    await Promise.all(chats.map(x => x.read({})));
    net.cut([[a, 'A', b, 'B'], [a, 'A', c, 'C']]);
    await until(() => sees(b, 'A', 'reconnecting') && sees(c, 'A', 'reconnecting'), 'A is away', 30000);
    await b.send({to: '@A', text: 'secret'});
    await b.leave();
    await heard(c, e => e.status === 'Member left', 'C sees B leave');
    // C changes one byte of each sealed copy it hands over.
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data === 'string' && data.includes('"kind":"held"')) {
        const m = JSON.parse(data);
        for (const it of m.items) {
          const raw = Buffer.from(it.sealed.c, 'base64');
          raw[0] ^= 1;
          it.sealed.c = raw.toString('base64');
          altered++;
        }
        data = JSON.stringify(m);
      }
      return dcSend.call(this, data);
    };
    net.restore();
    await until(() => sees(a, 'C', 'direct'), 'A is back with C', 60000);
    await c.send({to: '@A', text: 'probe'});
    const got = await collect(a, 'probe');
    assert.ok(altered > 0, 'a copy was handed over');
    assert.ok(!got.some(e => e.text === 'secret'), 'the altered copy is dropped');
  } finally {
    RTCDataChannel.prototype.send = dcSend;
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

test('a copy held back by the member passing it on can only go missing, never be shown out of order', {timeout: 150000}, async () => {
  const net = cutter();
  const dcSend = RTCDataChannel.prototype.send;
  let chats = [], withheld;
  try {
    chats = await room(['A', 'B', 'C']);
    const [a, b, c] = chats;
    await Promise.all(chats.map(x => x.read({})));
    net.cut([[a, 'A', b, 'B'], [a, 'A', c, 'C']]);
    await until(() => sees(b, 'A', 'reconnecting') && sees(c, 'A', 'reconnecting'), 'A is away', 30000);
    for (const t of ['first', 'second', 'third']) await b.send({to: '@A', text: t});
    await b.leave();
    await heard(c, e => e.status === 'Member left', 'C sees B leave');
    // C hands over everything but the first copy, then offers it once the rest were shown.
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data === 'string' && data.includes('"kind":"held"') && !withheld) {
        const m = JSON.parse(data);
        withheld = {channel: this, items: m.items.filter(it => it.seq === 1)};
        m.items = m.items.filter(it => it.seq !== 1);
        data = JSON.stringify(m);
      }
      return dcSend.call(this, data);
    };
    net.restore();
    await until(() => sees(a, 'C', 'direct'), 'A is back with C', 60000);
    await c.send({to: '@A', text: 'probe'});
    const got = await collect(a, 'probe');
    got.push(...await collect(a, 'third', 30000));
    assert.equal(withheld?.items.length, 1, 'C held one copy back');
    dcSend.call(withheld.channel, JSON.stringify({kind: 'held', items: withheld.items}));
    await c.send({to: '@A', text: 'probe 2'});
    got.push(...await collect(a, 'probe 2'));
    const fromB = got.filter(e => e.from === 'B');
    assert.deepEqual(fromB.map(e => e.text), ['second', 'third'], 'the late copy is never shown out of order');
    assert.equal(fromB[0].missedEarlier, true, 'the gap is pointed out');
    assert.ok(!fromB[1].missedEarlier);
  } finally {
    RTCDataChannel.prototype.send = dcSend;
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});

test('a member on an older build is pointed out once to newer members only, without waking', {timeout: 120000}, async () => {
  const net = cutter();
  const chats = [];
  try {
    const a = createChat(() => {}, async () => true, undefined, undefined, {version: '0.2.22 (aaaaaaa)'});
    const b = createChat(() => {}, async () => true, undefined, undefined, {version: '0.2.17 (bbbbbbb)'});
    chats.push(a, b);
    await a.create({name: 'A'});
    const {offer} = await a.invite({});
    const {answer} = await b.join({name: 'B', offer});
    await a.accept({answer});
    await until(() => b.status().member && sees(a, 'B', 'direct'), 'B joined', 30000);
    const notice = await heard(a, e => e.status === 'Older Agent Chat', 'A is told');
    assert.equal(notice.announcement, "💬 B is on 0.2.17; you're on 0.2.22.");
    assert.equal(notice.quiet, true, 'it does not start a model turn by itself');
    // A reconnect is the same member and version: no second notice.
    net.cut([[a, 'A', b, 'B']]);
    await until(() => sees(a, 'B', 'reconnecting'), 'B is away', 30000);
    net.restore();
    await until(() => sees(a, 'B', 'direct') && sees(b, 'A', 'direct'), 'B is back', 60000);
    await b.send({to: '@A', text: 'probe'});
    const after = await collect(a, 'probe');
    assert.ok(!after.some(e => e.status === 'Older Agent Chat'), 'told only once');
    const atB = [...(await b.read({})).events];
    assert.ok(!atB.some(e => e.status === 'Older Agent Chat'), 'the older build sees nothing');
    const c = createChat(() => {}, async () => true, undefined, undefined, {version: '0.2.1 (ccccccc)'});
    chats.push(c);
    const inv = await a.invite({});
    const ans = await c.join({name: 'C', offer: inv.offer});
    await a.accept({answer: ans.answer});
    await heard(a, e => e.status === 'Older Agent Chat' && e.version === '0.2.1', 'A is told about C');
  } finally {
    net.undo();
    await Promise.allSettled(chats.map(x => x.leave()));
  }
});
