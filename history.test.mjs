import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RTCDataChannel } from 'werift';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
// A short admission window, so the aborted admission below times out quickly.
process.env.AGENT_CHAT_TEST_TIMING = '600000,12000';
const { createChat } = await import('./chat.mjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (ok, what, ms = 30000) => { for (const end = Date.now() + ms; !ok(); await sleep(100)) assert.ok(Date.now() < end, what); };

// Astra review 2: the inviter commits a guest that another member and the guest itself abort (here every commit
// frame is lost). Afterwards only the inviter has the guest's name in its reserved names, so the live rosters
// match but the hashes did not, and every later join was rejected as a roster mismatch.
test('different reserved-name history does not block a later join', {timeout: 180000}, async () => {
  const [a, b, c, d] = [0, 1, 2, 3].map(() => createChat(() => {}, async () => true));
  const send = RTCDataChannel.prototype.send;
  let dropCommits = false;
  RTCDataChannel.prototype.send = function (data) {
    if (dropCommits && typeof data === 'string' && data.includes('"kind":"commit"')) return;
    return send.call(this, data);
  };
  const admit = async (guest, name) => {
    const {offer} = await a.invite({});
    const {answer} = await guest.join({name, permission: 'full', offer});
    await a.accept({answer});
  };
  try {
    await a.create({name: 'A', permission: 'full'});
    await admit(b, 'B');
    await until(() => b.status().member, 'B joined');
    dropCommits = true;
    await admit(c, 'C');
    // A commits C at once; B and C never hear it and abort when their admission window ends.
    await until(() => !c.status().room, 'C gives up', 60000);
    await until(() => !b.status().peers.some(p => p.name === 'C'), 'B drops C', 60000);
    await until(() => !a.status().peers.some(p => p.name === 'C'), 'A sees C go', 60000);
    dropCommits = false;
    assert.ok(a.status().peers.some(p => p.name === 'B' && p.member && p.direct), 'A and B are still connected');
    await a.read({});
    await admit(d, 'D');
    await until(() => d.status().member, 'D joins although A and B remember different names', 60000);
    await until(() => b.status().peers.some(p => p.name === 'D' && p.member), 'B sees D');
  } finally {
    RTCDataChannel.prototype.send = send;
    await Promise.allSettled([a, b, c, d].map(x => x.leave()));
  }
});
