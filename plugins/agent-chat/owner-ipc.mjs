import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, open, unlink } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';

const loopback = '127.0.0.1';
const proof = (key, role, nonce) => createHmac('sha256', key).update(role).update(nonce).digest();
const rendezvous = root => join(root, 'agent-chat-owner-v1.json');

async function authenticate(socket, key, claim) {
  function read() {
    return new Promise((resolve, reject) => {
      function settle(error, value) {
        socket.off('readable', ready);
        socket.off('close', closed);
        socket.off('end', closed);
        socket.off('error', settle);
        if (error) reject(error); else resolve(value);
      }
      const closed = () => settle(Error('Owner authentication connection closed'));
      function ready() {
        const value = socket.read(32);
        if (value) settle(null, value);
      }
      socket.on('readable', ready).once('close', closed).once('end', closed).once('error', settle);
      ready();
    });
  }
  const timer = setTimeout(() => socket.destroy(Error('Owner authentication timed out')), 3000);
  try {
    if (claim) {
      const nonce = await read();
      socket.write(proof(key, 'owner', nonce));
      if (!timingSafeEqual(await read(), proof(key, 'adapter', nonce))) throw Error('Invalid adapter proof');
      claim();
      socket.write(proof(key, 'accepted', nonce));
    } else {
      const nonce = randomBytes(32);
      socket.write(nonce);
      if (!timingSafeEqual(await read(), proof(key, 'owner', nonce))) throw Error('Invalid owner proof');
      socket.write(proof(key, 'adapter', nonce));
      if (!timingSafeEqual(await read(), proof(key, 'accepted', nonce))) throw Error('Owner rejected adapter');
    }
  } finally { clearTimeout(timer); }
}

export async function connectOwner(root) {
  const path = rendezvous(root);
  let info;
  try { info = await lstat(path); }
  catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (!info.isFile() || info.size > 256 || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))))
    throw Error('Agent Chat owner registration is not private');
  const file = await open(path, 'r');
  let registration;
  try { registration = JSON.parse(await file.readFile('utf8')); }
  finally { await file.close(); }
  const {port, secret} = registration;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{64}$/.test(secret))
    throw Error('Invalid Agent Chat owner registration');
  return {
    async start() {
      const socket = this.socket = createConnection({host: loopback, port});
      const reader = new ReadBuffer();
      socket.on('error', error => this.onerror?.(error));
      socket.once('close', () => this.onclose?.());
      try { await authenticate(socket, Buffer.from(secret, 'hex')); }
      catch (e) {
        socket.destroy();
        throw Error('Could not attach to the Agent Chat owner. Check that the owner is running and no other adapter is attached.', {cause: e});
      }
      socket.on('data', data => {
        try {
          reader.append(data);
          for (let message; (message = reader.readMessage()) !== null;) this.onmessage?.(message);
        } catch (e) { socket.destroy(e); }
      });
    },
    async send(message) {
      const {socket} = this;
      if (!socket || socket.destroyed) throw Error('Agent Chat owner disconnected');
      await new Promise((resolve, reject) => socket.write(serializeMessage(message), error => error ? reject(error) : resolve()));
    },
    async close() { this.socket?.destroy(); }
  };
}

export async function serveOwner(root, attach, shutdown) {
  const key = randomBytes(32);
  const path = rendezvous(root);
  const sockets = new Set();
  const {promise: stopped, resolve: reportStopped} = Promise.withResolvers();
  let active, file, stopping = false;
  const server = createServer(socket => {
    if (!file || active || sockets.size >= 4) return socket.destroy();
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', e => { if (socket === active) console.error('Agent Chat adapter disconnected:', e.message); });
    void authenticate(socket, key, () => {
      if (active || stopping || socket.destroyed) throw Error('Owner already attached');
      active = socket;
      socket.once('close', () => { if (active === socket) active = undefined; });
    }).then(() => attach(socket).catch(e => socket.destroy(e)), () => socket.destroy());
  });
  async function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(expiry);
    for (const socket of sockets) socket.destroy();
    server.close();
    try { await shutdown(); }
    finally {
      await file?.close();
      if (file) await unlink(path);
    }
  }
  const expiry = setTimeout(() => {
    console.error('Agent Chat owner reached its 24-hour limit.');
    finish();
  }, 24 * 60 * 60 * 1000);
  function finish() {
    if (!stopping) void stop().then(() => reportStopped(), reportStopped);
  }
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({host: loopback, port: 0, exclusive: true}, resolve);
    });
    file = await open(path, 'wx', 0o600);
    await file.writeFile(JSON.stringify({port: server.address().port, secret: key.toString('hex')}));
  } catch (e) {
    await stop();
    throw e;
  }
  server.on('error', e => { console.error('Agent Chat owner stopped:', e.message); finish(); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, finish);
  return {stop: finish, stopped};
}
