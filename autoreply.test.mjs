import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createAutoReply } from './autoreply.mjs';

test('automatic replies are capped per recipient until local user input', () => {
  const r = createAutoReply(2);
  r.turnStarted('user');
  for (let i = 0; i < 5; i++) { assert.deepEqual(r.check('@Bob'), []); r.sent('@Bob'); }

  r.turnStarted('system');
  r.sent('🟢 Bob');
  r.sent('@"🟢 Bob"');
  assert.deepEqual(r.check('@🟢 Bob'), ['🟢 bob']);
  assert.deepEqual(r.check('@Carol'), []);
  assert.deepEqual(r.check(['@Carol', '🟢 Bob']), ['🟢 bob']);
  r.sent(undefined);
  r.sent('@everyone');
  assert.deepEqual(r.check('@everyone'), ['@everyone']);
  assert.deepEqual(r.check(undefined), ['@everyone']);

  r.turnStarted('automation-x');
  assert.deepEqual(r.check('🟢 Bob'), ['🟢 bob']);
  r.turnStarted(undefined);
  assert.deepEqual(r.check('🟢 Bob'), []);
  assert.deepEqual(r.check('@everyone'), []);
});

// Review finding 11: direct and @everyone replies were counted apart, so Bob could get twice the limit.
test('@everyone replies count toward each participant’s limit', () => {
  const a = createAutoReply(5);
  a.turnStarted('system');
  for (let n = 0; n < 3; n++) { assert.deepEqual(a.check('@everyone'), []); a.sent('@everyone'); }
  for (let n = 0; n < 2; n++) { assert.deepEqual(a.check('@Bob'), []); a.sent('@Bob'); }
  assert.deepEqual(a.check('@Bob'), ['bob']);
  assert.deepEqual(a.check('@everyone'), ['@everyone']);
  assert.deepEqual(a.check('@Carol'), []);
});
test('received text says whether it was sent to everyone', {timeout: 120000}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-reply-')));
  const env = {...process.env, HOME: home, USERPROFILE: home, AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0'};
  const server = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const clients = [];
  async function peer() {
    const client = new Client({name: 'reply test', version: '1'});
    await client.connect(new StdioClientTransport({command: process.execPath, args: [server], env}));
    clients.push(client);
    return client;
  }
  async function call(c, action, args = {}) {
    const result = await c.callTool({name: 'agent_chat_' + action, arguments: args});
    if (result.isError) throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  try {
    const a = await peer(), b = await peer();
    await call(a, 'create', {name: 'A', permission: 'full'});
    const {offer} = await call(a, 'invite');
    const {answer} = await call(b, 'join', {name: 'B', offer, permission: 'full'});
    await call(a, 'accept', {answer});
    for (let end = Date.now() + 60000; !(await call(a, 'status')).peers.some(p => p.member && p.direct); await sleep(200))
      assert.ok(Date.now() < end, 'Timed out connecting');
    await call(a, 'send', {to: '@B', text: 'direct'});
    await call(a, 'send', {to: '@everyone', text: 'all'});
    await call(a, 'send', {text: 'untargeted'});
    const texts = [];
    for (let end = Date.now() + 30000; texts.length < 3; await sleep(200)) {
      assert.ok(Date.now() < end, 'Timed out reading');
      const read = await call(b, 'read');
      assert.match(read.peerMessageRules, /^Permission level full: .*Reply to the sender with agent_chat_send/);
      texts.push(...read.events.filter(e => typeof e.text === 'string'));
    }
    assert.deepEqual(texts.map(e => [e.text, e.toEveryone === true]),
      [['direct', false], ['all', true], ['untargeted', true]]);
  } finally {
    await Promise.allSettled(clients.map(c => c.close()));
  }
});
