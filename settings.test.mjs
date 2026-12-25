import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
const { createChat } = await import('./chat.mjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (ok, what, ms = 30000) => { for (const end = Date.now() + ms; !ok(); await sleep(100)) assert.ok(Date.now() < end, what); };
const peer = (chat, name) => chat.status().peers.find(p => p.name === name && p.member);

// Settings are local: create and join take an optional files setting (default ask), each side shows the
// other's, and nothing a peer sends changes this side's settings.
test('files on create and join, shown to peers, never changed by a peer', {timeout: 60000}, async () => {
  const a = createChat(() => {}, async () => true), b = createChat(() => {}, async () => true), c = createChat(() => {}, async () => true);
  try {
    assert.equal(a.create({name: 'A', permission: 'read'}).fileMode, 'ask', 'create defaults to ask');
    assert.throws(() => b.permissions({files: 'auto'}), /Not in a chat/);
    const admit = async (chat, name, files) => {
      const {offer} = await a.invite({});
      const {answer} = await chat.join({name, permission: 'full', offer, ...(files && {files})});
      await a.accept({answer});
      await until(() => chat.status().member && peer(a, name)?.direct, `${name} joined`);
    };
    await admit(b, 'B', 'auto');
    await admit(c, 'C');
    assert.equal(b.status().fileMode, 'auto', 'join with files=auto');
    assert.equal(c.status().fileMode, 'ask', 'join without files');
    await until(() => peer(a, 'B').fileMode === 'auto' && peer(a, 'C').fileMode === 'ask' && peer(c, 'B')?.fileMode === 'auto', 'peers see each files setting');
    assert.equal(peer(b, 'A').fileMode, 'ask');
    await assert.rejects(async () => b.join({name: 'X', permission: 'full', offer: 'p3s.x', files: 'yes'}), /files must be ask or auto|already/);

    // B raises its own settings; A and C only see B's change.
    const changed = b.permissions({messages: 'chat', files: 'ask'});
    assert.deepEqual([changed.messages, changed.files, changed.changed], ['chat', 'ask', true]);
    await until(() => peer(a, 'B').fileMode === 'ask' && peer(a, 'B').permission === 'chat', 'A sees B’s new settings');
    a.permissions({files: 'auto'});
    await until(() => peer(b, 'A').fileMode === 'auto' && peer(c, 'A').fileMode === 'auto', 'peers see A’s change');
    assert.deepEqual([b.status().fileMode, b.status().permission, c.status().fileMode, c.status().permission], ['ask', 'chat', 'ask', 'full'],
      'a peer’s change never changes this side');
    assert.equal(a.status().permission, 'read');
    assert.deepEqual(a.permissions({}), {messages: 'read', files: 'auto', changed: false,
      messagesText: a.permissions({}).messagesText, filesText: a.permissions({}).filesText}, 'no arguments shows the settings');
  } finally {
    await Promise.allSettled([a, b, c].map(chat => chat.leave()));
  }
});

// leave resets the settings: the next room starts with files=ask unless the local user asks again.
test('leave resets the settings', async () => {
  const chat = createChat(() => {}, async () => true);
  chat.create({name: 'Solo', permission: 'full', files: 'auto'});
  await chat.leave();
  assert.equal(chat.status().fileMode, null);
  assert.throws(() => chat.permissions({}), /Not in a chat/);
  chat.create({name: 'Solo', permission: 'chat'});
  assert.equal(chat.status().fileMode, 'ask');
  await chat.leave();
});

test('agent_chat_permissions replaces agent_chat_permission, and files is optional on create and join', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-chat-settings-mcp-'));
  const client = new Client({name: 'settings test', version: '1'});
  try {
    await client.connect(new StdioClientTransport({command: process.execPath, args: [fileURLToPath(new URL('./server.mjs', import.meta.url))],
      env: {...process.env, HOME: home, USERPROFILE: home}}));
    const {tools} = await client.listTools();
    const tool = name => tools.find(t => t.name === name);
    assert.equal(tool('agent_chat_permission'), undefined);
    assert.deepEqual(Object.keys(tool('agent_chat_permissions').inputSchema.properties), ['messages', 'files']);
    assert.deepEqual(tool('agent_chat_permissions').inputSchema.required, []);
    for (const name of ['agent_chat_create', 'agent_chat_join']) {
      assert.deepEqual(tool(name).inputSchema.properties.files.enum, ['ask', 'auto']);
      assert.ok(!tool(name).inputSchema.required.includes('files'));
    }
    const call = async (name, args) => {
      const r = await client.callTool({name, arguments: args});
      return r.isError ? Error(r.content[0].text) : JSON.parse(r.content[0].text);
    };
    const created = await call('agent_chat_create', {name: 'Host', permission: 'read', files: 'auto'});
    assert.equal(created.fileMode, 'auto');
    assert.match(created.nextStep, /files auto/);
    const shown = await call('agent_chat_permissions', {});
    assert.deepEqual([shown.messages, shown.files], ['read', 'auto']);
    // Shown as current settings, then how to change each with every option.
    assert.match(shown.permissionsMarkdown, /^💬 \*\*Agent Chat permissions\*\*\n\n- \*\*Messages:\*\* `read` - .*\n- \*\*Files:\*\* `auto` - /);
    for (const s of ['`/agent-chat permissions messages=<chat|read|full>`', '`/agent-chat permissions files=<ask|auto>`', '`chat`', '`full`', '`ask`', '`read` - read-only: may read files and search to answer; relays anything that changes things or uses the network to you *(current)*'])
      assert.ok(shown.permissionsMarkdown.includes(s), s);
    assert.match((await call('agent_chat_permissions', {messages: 'full'})).permissionsMarkdown, /permissions\*\* - updated; .*\n\n- \*\*Messages:\*\* `full`/);
    await call('agent_chat_permissions', {messages: 'read'});
    assert.match((await call('agent_chat_status', {includeInvitations: true})).statusMarkdown, /Host \(you\) - read-only .*; files auto/);
    assert.match((await call('agent_chat_permissions', {files: 'sometimes'})).message, /files must be ask or auto/);
  } finally {
    await client.close().catch(() => {});
    rmSync(home, {recursive: true, force: true});
  }
});

// An agent passed the whole copied line as the token. join and accept take the token from a pasted command.
test('join and accept accept a whole pasted command as the token', {timeout: 60000}, async () => {
  const a = createChat(() => {}, async () => true), b = createChat(() => {}, async () => true);
  try {
    a.create({name: 'A', permission: 'full'});
    const {offer} = await a.invite({});
    const {answer} = await b.join({name: 'SoakB', permission: 'full', offer: `/agent-chat join SoakB full ${offer}`});
    await a.accept({answer: `/agent-chat accept ${answer}`});
    await until(() => b.status().member && peer(a, 'SoakB')?.direct, 'joined from pasted commands');
    await assert.rejects(async () => b.join({name: 'X', permission: 'full', offer: 'see /agent-chat join X full p3s.abc'}), /Truncated or invalid|already/);
  } finally {
    await Promise.allSettled([a.leave(), b.leave()]);
  }
});
