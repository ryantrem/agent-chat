import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { connectOwner } from './owner-ipc.mjs';

const server = fileURLToPath(new URL('./server.mjs', import.meta.url));

test('independent owner retains direct identity and unread events after adapter replacement', {timeout: 65000}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-owner-')));
  const id = '0aa00000-0000-4000-8000-000000000001';
  const root = join(home, '.copilot', 'session-state', id);
  const env = {...process.env, HOME: home, USERPROFILE: home, AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0'};
  const clients = [];
  let owner, stopped;
  async function connect(transport, options) {
    const client = new Client({name: 'Agent Chat lifecycle test', version: '1'});
    clients.push(client);
    await client.connect(transport, options);
    return client;
  }
  async function call(client, action, args = {}) {
    const result = await client.callTool({name: 'agent_chat_' + action, arguments: args});
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  async function until(fn) {
    for (let i = 0; i < 250; i++) {
      if (await fn()) return;
      await sleep(100);
    }
    assert.fail('Timed out waiting for the peer event');
  }
  try {
    await mkdir(root, {recursive: true});
    owner = spawn(process.execPath, [server, '--owner', id], {env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true});
    stopped = once(owner, 'exit');
    let output = '';
    for await (const chunk of owner.stdout.iterator({destroyOnReturn: false})) {
      output += chunk;
      if (output.includes('owner ready.')) break;
    }
    assert.match(output, /owner ready/);
    const {port} = JSON.parse(await readFile(join(root, 'agent-chat-owner-v1.json'), 'utf8'));
    const unauthenticated = createConnection({host: '127.0.0.1', port});
    const closed = once(unauthenticated, 'close');
    unauthenticated.write(Buffer.alloc(32));
    const [challenge] = await once(unauthenticated, 'data');
    assert.equal(challenge.length, 32);
    unauthenticated.write(Buffer.alloc(32));
    await closed;
    // As in extension.mjs: the owner is already running, so attaching is quick. Starting a process has no such limit.
    const attaching = {timeout: 5000};
    const adapter = await connect(await connectOwner(root), attaching);
    await assert.rejects(async () => connect(await connectOwner(root), attaching), /Could not attach/);
    const peer = await connect(new StdioClientTransport({command: process.execPath, args: [server], env}));
    await call(adapter, 'create', {name: 'Owner', permission: 'full'});
    const {offer} = await call(adapter, 'invite');
    const {answer} = await call(peer, 'join', {name: 'Peer', offer, permission: 'full'});
    await call(adapter, 'accept', {answer});
    await until(async () => (await call(adapter, 'status')).peers.some(p => p.member && p.direct) &&
      (await call(peer, 'status')).peers.some(p => p.member && p.direct));
    const {me, room} = await call(adapter, 'status');
    await call(adapter, 'read');
    await call(peer, 'read');
    await adapter.close();
    for (const text of ['one', 'two', 'three']) await call(peer, 'send', {text});
    await until(async () => (await call(peer, 'status')).peers.some(p => p.peer === me && p.member && p.direct));
    assert.deepEqual((await call(peer, 'read')).events, []);
    const replacement = await connect(await connectOwner(root), attaching);
    const restored = await call(replacement, 'status');
    assert.equal(restored.me, me);
    assert.equal(restored.room, room);
    assert.ok(restored.peers.some(p => p.member && p.direct));
    await until(async () => (await call(replacement, 'status')).unread === 3);
    assert.deepEqual((await call(replacement, 'read')).events.map(e => e.text), ['one', 'two', 'three']);
    assert.deepEqual((await call(replacement, 'read')).events, []);
    await call(replacement, 'leave');
    await until(async () => (await call(peer, 'read')).events.some(e => e.status === 'Member left'));
    assert.equal((await call(replacement, 'status')).member, false);
    owner.stdin.end('stop\n');
    const watchdog = setTimeout(() => owner.kill(), 8000);
    try { assert.deepEqual(await stopped, [0, null]); } finally { clearTimeout(watchdog); }
    await assert.rejects(access(join(root, 'agent-chat-owner-v1.json')), {code: 'ENOENT'});
  } finally {
    await Promise.all(clients.map(client => client.close()));
    if (owner?.exitCode === null) {
      if (owner.signalCode === null) owner.kill();
      await stopped;
    }
    await rm(home, {recursive: true, force: true});
  }
});
