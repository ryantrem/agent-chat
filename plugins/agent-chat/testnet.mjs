// Test helpers for rooms in one process whose network paths can be cut. Import after setting the test environment.
import assert from 'node:assert/strict';
import dgram from 'node:dgram';

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const until = async (ok, what, ms = 20000) => { for (const end = Date.now() + ms; !ok(); await sleep(100)) assert.ok(Date.now() < end, what); };

// Drops every UDP send from a cut local port: the links between the given members fail, the rest keep working.
export function cutter() {
  const send = dgram.Socket.prototype.send, cut = new Set();
  dgram.Socket.prototype.send = function (...args) {
    let port;
    try { port = this.address().port; } catch {}
    if (!cut.has(port)) return send.apply(this, args);
    args.findLast(arg => typeof arg === 'function')?.(null);
  };
  const ports = (chat, other) => chat.status().peers.find(p => p.name === other).rawUdp.map(r => Number(r.socket.split(':').pop()));
  return {
    cut: pairs => { for (const [x, xn, y, yn] of pairs) for (const port of [...ports(x, yn), ...ports(y, xn)]) cut.add(port); },
    restore: () => cut.clear(),
    undo: () => { dgram.Socket.prototype.send = send; }
  };
}
export async function room(names, notify = () => {}) {
  const { createChat } = await import('./chat.mjs');
  const chats = names.map((n, i) => createChat(i ? () => {} : notify, async () => true));
  const [a] = chats;
  await a.create({name: names[0], permission: 'full'});
  for (const [i, guest] of chats.entries()) {
    if (!i) continue;
    const {offer} = await a.invite({});
    const {answer} = await guest.join({name: names[i], permission: 'full', offer});
    await a.accept({answer});
    await until(() => guest.status().member, `${names[i]} joined`, 30000);
  }
  await until(() => chats.every(c => c.status().peers.filter(p => p.member && p.direct).length === names.length - 1), 'everyone connected', 30000);
  return chats;
}
// 'reconnecting' is a dropped link being resumed, not a brief disconnect the old connection may still recover from.
export const sees = (chat, name, state) => chat.status().peers.some(p => p.name === name && p.member && (state === 'direct' ? p.direct && !p.reconnecting : p.resuming));

