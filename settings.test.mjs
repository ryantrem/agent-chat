import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
const { createChat } = await import('./chat.mjs');
import { parsePermissions } from './permissionsyntax.mjs';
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
    const {messages, files, changed: none} = a.permissions({});
    assert.deepEqual({messages, files, none}, {messages: 'read', files: 'auto', none: false}, 'no arguments shows the settings');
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
    assert.deepEqual(Object.keys(tool('agent_chat_permissions').inputSchema.properties), ['settings']);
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
    // The rules in the order they apply, then how to change each with every option.
    const rules = r => r.permissionsMarkdown.split('### Your permissions\n\n')[1].split('\n\n')[0].split('\n').slice(2);
    assert.match(shown.permissionsMarkdown, /^💬 \*\*Agent Chat permissions\*\*\n\n### Your permissions\n\n\| Who \| Messages \| Files \| Applies to \|\n/);
    assert.deepEqual(rules(shown), ['| @me | full | auto | - |', '| @others | read | auto | - |']);
    for (const s of ['permissions @me messages=<chat|read|full>', 'permissions @others messages=<chat|read|full>', 'permissions @everyone messages=<chat|read|full>', '@<github-username> messages=default files=default', '`chat` - ', '`ask` - '])
      assert.ok(shown.permissionsMarkdown.includes(s), s);
    const updated = await call('agent_chat_permissions', {settings: '@Someone messages=chat'});
    assert.match(updated.permissionsMarkdown, /permissions\*\* - updated;/);
    assert.deepEqual(rules(updated), ['| @me | full | auto | - |', '| @Someone | chat | auto | - |', '| @others | read | auto | - |'], 'one person’s setting leaves everyone else’s alone');
    assert.deepEqual((await call('agent_chat_permissions', {settings: '@someone messages=default'})).people, []);
    assert.deepEqual(rules(await call('agent_chat_permissions', {settings: '@me messages=chat @RaananW messages=read files=ask @others files=ask'})),
      ['| @me | chat | auto | - |', '| @RaananW | read | ask | - |', '| @others | read | ask | - |'], '@others leaves this user’s own agents alone');
    // Left to right: @everyone clears what came before it, and what follows overrides it.
    const ordered = ['| @me | chat | ask | - |', '| @RaananW | read | ask | - |', '| @others | chat | ask | - |'];
    assert.deepEqual(rules(await call('agent_chat_permissions', {settings: '@me messages=full @Someone messages=full @everyone messages=chat files=ask @RaananW messages=read'})), ordered);
    // The old form is refused with the new one, and a mistake anywhere changes nothing.
    for (const [settings, error] of [['mine=full', /permissions @me messages=full`/], ['@RaananW=default', /@RaananW messages=default files=default`/], ['@everyone messages=full files=auto @-bad messages=read', /expects a GitHub username/], ['@everyone messages=full @me files=no', /files for @me must be/],
      ['files=auto', /@me .*@<github-username>.*@others .*@everyone.*permissions @others files=auto`\. Nothing was changed/], ['messages=full @me files=auto', /Say who `messages=full` is for/]]) {
      assert.match(String((await call('agent_chat_permissions', {settings})).message), error);
      assert.deepEqual(rules(await call('agent_chat_permissions', {})), ordered, settings);
    }
    const shownIdentity = await call('agent_chat_identity', {});
    assert.match(shownIdentity.identityMarkdown, /unverified: GitHub is not used in LAN-only mode/);
    await call('agent_chat_permissions', {settings: '@others messages=read files=auto'});
    const {statusMarkdown, machine} = await call('agent_chat_status', {includeInvitations: true});
    assert.equal(machine, hostname());
    assert.match(statusMarkdown, /\| \*\*Host\*\* \(you\) \| unverified \| - \| [^|]+ \| - \| - \| development \|/);
    assert.ok(statusMarkdown.includes('### Your permissions\n\n| Who | Messages | Files | Applies to |\n|---|---|---|---|\n| @me | chat | ask | - |\n| @RaananW | read | auto | - |\n| @others | read | auto | - |\n\n### Pending'), statusMarkdown);
    assert.match(statusMarkdown, /Others see this agent as unverified: GitHub is not used in LAN-only mode/);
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

test('permission settings follow the group they are for', () => {
  assert.deepEqual(parsePermissions(), []);
  assert.deepEqual(parsePermissions('@others files=ask  @Me messages=full @RaananW messages=read files=default @Everyone messages=chat'),
    [{who: '@others', files: 'ask'}, {who: '@me', messages: 'full'}, {who: '@RaananW', messages: 'read', files: 'default'}, {who: '@everyone', messages: 'chat'}]);
  for (const [text, error] of [['others=read files=auto', /permissions @others messages=read`/], ['mine=auto', /permissions @me files=auto`/], ['@bob=read', /permissions @bob messages=read`/], ['mine messages=full', /Use `@me`/],
    ['@me', /Say what to set for @me/], ['@me @bob files=ask', /Say what to set for @me/], ['full', /not a group or a setting/], ['Bob messages=full', /`Bob` is not a group/], ['@"Bob B" files=ask', /expects a GitHub username/],
    ['@others messages=default', /for @others must be chat, read or full/], ['@everyone files=default', /for @everyone must be ask or auto/], ['@me files=sometimes', /must be ask, auto or default/], ['@me files=ask files=auto', /given twice/]])
    assert.throws(() => parsePermissions(text), error, text);
});
