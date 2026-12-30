// Test helpers for rooms in one process whose network paths can be cut. Import after setting the test environment.
import assert from 'node:assert/strict';
import dgram from 'node:dgram';

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const until = async (ok, what, ms = 20000) => { for (const end = Date.now() + ms; !ok(); await sleep(100)) assert.ok(Date.now() < end, what); };
// Reads until an event that matches arrives, and returns it. Waiting for any unread event and then expecting this one
// in a single read races with other events (a reconnect notice, say) that can come first.
export async function heard(chat, match, what, ms = 20000) {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const found = (await chat.read({})).events.find(match);
    if (found) return found;
    assert.ok(Date.now() < end, what);
  }
}

// Drops every UDP send between the port pairs of the given members' links: those links fail, the rest keep working,
// and a new link that happens to reuse one of their ports is not caught by the cut.
export function cutter() {
  const send = dgram.Socket.prototype.send, cut = new Set();
  dgram.Socket.prototype.send = function (...args) {
    let from;
    try { from = this.address().port; } catch {}
    const to = typeof args[1] === 'number' && typeof args[2] === 'number' && args.length >= 5 ? args[3] : args[1];
    if (!cut.has(`${from}>${to}`)) return send.apply(this, args);
    args.findLast(arg => typeof arg === 'function')?.(null);
  };
  const ports = (chat, other) => chat.status().peers.find(p => p.name === other).rawUdp.map(r => Number(r.socket.split(':').pop()));
  return {
    cut: pairs => {
      for (const [x, xn, y, yn] of pairs) for (const p of ports(x, yn)) for (const q of ports(y, xn)) cut.add(`${p}>${q}`).add(`${q}>${p}`);
    },
    restore: () => cut.clear(),
    undo: () => { dgram.Socket.prototype.send = send; }
  };
}
export async function room(names, notify = () => {}) {
  const { createChat } = await import('./chat.mjs');
  const chats = names.map((n, i) => createChat(i ? () => {} : notify, async () => true));
  const [a] = chats;
  // On failure the chats are left here, since the caller never gets them (open links would keep the test running).
  try {
    await a.create({name: names[0]});
    for (const [i, guest] of chats.entries()) {
      if (!i) continue;
      const {offer} = await a.invite({});
      const {answer} = await guest.join({name: names[i], offer});
      await a.accept({answer});
      await until(() => guest.status().member, `${names[i]} joined`, 60000);
    }
    await until(() => chats.every(c => c.status().peers.filter(p => p.member && p.direct).length === names.length - 1), 'everyone connected', 30000);
  } catch (e) {
    await Promise.allSettled(chats.map(c => c.leave()));
    throw e;
  }
  return chats;
}
// 'reconnecting' is a dropped link being resumed, not a brief disconnect the old connection may still recover from.
export const sees = (chat, name, state) => chat.status().peers.some(p => p.name === name && p.member && (state === 'direct' ? p.direct && !p.reconnecting : p.resuming));

