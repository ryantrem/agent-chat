import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { WorkerClientTransport } from './worker-transport.mjs';

// The desktop adapter runs server.mjs in a worker thread; WebRTC must work there end to end.
test('worker-thread servers connect directly and exchange a message', {timeout: 90000}, async () => {
  const peers = [];
  async function peer() {
    const transport = new WorkerClientTransport(new URL('./server.mjs', import.meta.url), {
      workerData: {agentChat: true}, env: {...process.env, AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0'}
    });
    const client = new Client({name: 'worker test', version: '1'});
    await client.connect(transport);
    peers.push({client, transport});
    return async (action, args = {}) => {
      const result = await client.callTool({name: 'agent_chat_' + action, arguments: args});
      if (result.isError) throw Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
  }
  try {
    const a = await peer(), b = await peer();
    await a('create', {name: 'Alpha', permission: 'full'});
    const {offer} = await a('invite');
    const {answer} = await b('join', {name: 'Bravo', offer, permission: 'full'});
    await a('accept', {answer});
    for (let i = 0; i < 150 && !(await b('status')).member; i++) await sleep(200);
    assert.equal((await b('status')).member, true);
    await b('send', {to: 'Alpha', text: 'hello from a worker'});
    let text;
    for (let i = 0; i < 100 && !text; i++) {
      text = (await a('read')).events.find(e => typeof e.text === 'string')?.text;
      if (!text) await sleep(200);
    }
    assert.equal(text, 'hello from a worker');
  } finally {
    // Closing asks each server to leave and its thread to exit.
    await Promise.all(peers.map(p => p.client.close()));
    assert.ok(peers.every(p => !p.transport.worker), 'worker threads exited');
  }
});
