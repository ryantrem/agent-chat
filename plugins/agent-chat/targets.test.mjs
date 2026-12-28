import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChat } from './chat.mjs';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (ok, what, ms = 30000) => { for (const end = Date.now() + ms; !ok(); await sleep(100)) assert.ok(Date.now() < end, what); };

async function room(names) {
  const chats = names.map(() => createChat(() => {}, async () => true));
  await chats[0].create({name: names[0], permission: 'full'});
  for (const [i, guest] of chats.slice(1).entries()) {
    const {offer} = await chats[0].invite({});
    const {answer} = await guest.join({name: names[i + 1], permission: 'full', offer});
    await chats[0].accept({answer});
    await until(() => guest.status().member, `${names[i + 1]} joined`);
  }
  await until(() => chats.every(c => c.status().peers.filter(p => p.member && p.direct).length === names.length - 1), 'full mesh');
  return chats;
}

// Astra review 8: emoji removal turned 🔵-Alice into -Alice, which failed name validation while matching, so a
// send to any @shorthand recipient threw.
test('a name whose emoji-free form is invalid does not break other mentions', {timeout: 90000}, async () => {
  const chats = await room(['Host', '🔵-Alice', 'Bob']);
  try {
    assert.deepEqual(chats[0].send({to: '@Bob', text: 'hi'}).queuedTo, ['Bob']);
    assert.deepEqual(chats[0].send({to: '🔵-Alice', text: 'hi'}).queuedTo, ['🔵-Alice']);
    assert.throws(() => chats[0].send({to: '@-Alice', text: 'hi'}));
  } finally {
    await Promise.allSettled(chats.map(c => c.leave()));
  }
});
