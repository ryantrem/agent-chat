import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { RTCPeerConnection } from 'werift';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
// A fixed range, so gathers take the gather lock on every platform.
process.env.AGENT_CHAT_UDP_PORTS = '43100-43355';
// 60 s invitations, a 5 s admission window, the default queue window and a 3 s gather limit.
process.env.AGENT_CHAT_TEST_TIMING = '60000,5000,0,3000';
const { createChat } = await import('./chat.mjs');
const until = async (ok, what, ms = 20000) => { for (const end = Date.now() + ms; !ok(); await sleep(100)) assert.ok(Date.now() < end, what); };

function slowOffers(delay, {hang = 0} = {}) {
  const original = RTCPeerConnection.prototype.createOffer;
  const counts = {offers: 0};
  RTCPeerConnection.prototype.createOffer = async function (...args) {
    counts.offers++;
    if (hang > 0) { hang--; return new Promise(() => {}); }
    await sleep(delay);
    return original.apply(this, args);
  };
  counts.restore = () => { RTCPeerConnection.prototype.createOffer = original; };
  return counts;
}

// Astra review 5: a link cancelled while its gather waited for the lock still gathered afterwards.
test('a gather queued behind another does not run once its link is cancelled', {timeout: 30000}, async () => {
  const a = createChat(() => {}, async () => true);
  const slow = slowOffers(500);
  try {
    await a.create({name: 'A', permission: 'full'});
    const first = a.invite({}), second = a.invite({});
    a.cancel({invitation: '2'});
    await first;
    await assert.rejects(second);
    assert.equal(slow.offers, 1, 'only the live invitation gathered');
  } finally {
    slow.restore();
    await a.leave();
  }
});

// Astra review 5: a gather that never finishes held the lock, so every later link in the range hung too.
test('a hung gather fails its link and releases the lock', {timeout: 30000}, async () => {
  const a = createChat(() => {}, async () => true);
  const slow = slowOffers(0, {hang: 1});
  try {
    await a.create({name: 'A', permission: 'full'});
    const started = Date.now();
    await assert.rejects(a.invite({}), /Direct negotiation failed/);
    assert.ok(Date.now() - started < 8000, 'failed at the gather limit');
    const {offer} = await a.invite({});
    assert.ok(offer);
  } finally {
    slow.restore();
    await a.leave();
  }
});

// Astra review 5: the guest gathers one offer per existing member, one at a time, inside a fixed admission
// window, so joining a larger room could time out on gathering alone. The window now grows per member.
test('a guest that gathers slowly still joins a four-member room', {timeout: 120000}, async () => {
  const chats = [0, 1, 2, 3, 4].map(() => createChat(() => {}, async () => true));
  const [a] = chats;
  const admit = async (guest, name) => {
    const {offer} = await a.invite({});
    const {answer} = await guest.join({name, permission: 'full', offer});
    await a.accept({answer});
    await until(() => guest.status().member, `${name} joined`, 40000);
  };
  try {
    await a.create({name: 'A', permission: 'full'});
    for (const [i, name] of ['B', 'C', 'D'].entries()) await admit(chats[i + 1], name);
    // Each of E's three introduction offers takes 2 s, one at a time: 6 s of gathering in a 5 s window.
    const slow = slowOffers(2000);
    try { await admit(chats[4], 'E'); }
    finally { slow.restore(); }
    assert.equal(chats[4].status().peers.filter(p => p.member).length, 4);
  } finally {
    await Promise.allSettled(chats.map(chat => chat.leave()));
  }
});
