import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const server = fileURLToPath(new URL('./server.mjs', import.meta.url));

test('a dropped member can rejoin with the same name; a connected holder cannot', {timeout: 180000}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-rejoin-')));
  // Its own UDP port range: under the full suite the shared default range (64 ports) can run out, and the
  // admission then fails with "No free UDP port" or times out.
  const env = {...process.env, HOME: home, USERPROFILE: home, AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0', AGENT_CHAT_TEST_RESUME_MS: '5000,1500',
    AGENT_CHAT_UDP_PORTS: '43800-43863'};
  const clients = [];
  async function peer() {
    const transport = new StdioClientTransport({command: process.execPath, args: [server], env});
    const client = new Client({name: 'rejoin test', version: '1'});
    await client.connect(transport);
    clients.push(client);
    return {client, transport, events: []};
  }
  async function call(p, action, args = {}) {
    const result = await p.client.callTool({name: 'agent_chat_' + action, arguments: args});
    if (result.isError) throw Error(result.content[0].text);
    const data = JSON.parse(result.content[0].text);
    if (action === 'read') p.events.push(...data.events);
    return data;
  }
  async function until(fn, ms = 60000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) return;
      await sleep(200);
    }
    assert.fail('Timed out');
  }
  const direct = async p => (await call(p, 'status')).peers.filter(x => x.member && x.direct).map(x => x.name).sort();
  async function admit(inviter, guest, name, others) {
    const {offer} = await call(inviter, 'invite');
    const {answer} = await call(guest, 'join', {name, offer, permission: 'full'});
    await call(inviter, 'accept', {answer});
    await until(async () => (await call(guest, 'status')).member &&
      (await direct(guest)).length === others.length &&
      (await Promise.all(others.map(direct))).every(names => names.includes(name)));
  }
  try {
    const mac = await peer(), other = await peer(), first = await peer();
    await call(mac, 'create', {name: 'Mac', permission: 'full'});
    await admit(mac, other, 'Other', [mac]);
    await admit(mac, first, 'MSDevBox1', [mac, other]);

    // While the original holder is connected, the name stays blocked.
    const impostor = await peer();
    const live = await call(mac, 'invite');
    await assert.rejects(call(impostor, 'join', {name: 'msdevbox1', offer: live.offer, permission: 'full'}), /in use by a connected participant/);
    await call(mac, 'cancel', {invitation: live.invitation});

    // Simulate an idle shutdown: the process dies without sending leave.
    process.kill(first.transport.pid, 'SIGKILL');
    // It is kept as reconnecting for the resume window, then dropped.
    const gone = async p => !(await call(p, 'status')).peers.some(x => x.name === 'MSDevBox1');
    await until(async () => await gone(mac) && await gone(other), 120000);
    for (const p of [mac, other]) {
      await call(p, 'read');
      assert.ok(!p.events.some(e => e.status === 'Member left'), 'A drop is not reported as leaving');
    }

    const second = await peer();
    await admit(mac, second, 'MSDevBox1', [mac, other]);
    for (const p of [mac, other]) {
      await until(async () => {
        await call(p, 'read');
        return p.events.some(e => e.status === 'direct connection open' && e.name === 'MSDevBox1' && e.rejoined === true);
      });
      assert.deepEqual(await direct(p), p === mac ? ['MSDevBox1', 'Other'] : ['MSDevBox1', 'Mac'], 'Exactly one MSDevBox1, no duplicate');
    }
    await call(second, 'send', {text: 'back again'});
    for (const p of [mac, other]) {
      await until(async () => {
        await call(p, 'read');
        return p.events.some(e => e.text === 'back again' && e.from === 'MSDevBox1');
      });
    }

    // The reclaimed name is now held again.
    const late = await call(mac, 'invite');
    await assert.rejects(call(impostor, 'join', {name: 'MSDevBox1', offer: late.offer, permission: 'full'}), /in use by a connected participant/);
  } finally {
    await Promise.allSettled(clients.map(c => c.close()));
    await rm(home, {recursive: true, force: true});
  }
});
