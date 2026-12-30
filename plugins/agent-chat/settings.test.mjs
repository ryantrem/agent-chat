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

// Settings are local: create and join take no settings (others get chat and ask, this user's own agents full and
// auto), only /agent-chat permissions changes them, each side shows the other's, and nothing a peer sends changes them.
test('create and join use the defaults; only permissions changes them, shown to peers, never changed by a peer', {timeout: 60000}, async () => {
  const a = createChat(() => {}, async () => true), b = createChat(() => {}, async () => true), c = createChat(() => {}, async () => true);
  try {
    const created = a.create({name: 'A'});
    assert.deepEqual([created.permission, created.fileMode], ['chat', 'ask'], 'create uses the defaults');
    assert.deepEqual(a.permissions({}).mine, {messages: 'full', files: 'auto', login: undefined}, 'own agents: full and auto');
    assert.throws(() => b.permissions({files: 'auto'}), /Not in a chat/);
    // The suffix form is kept for telling same-name members apart, on create and join as on rename.
    const suffix = /kept for telling two participants/;
    assert.throws(() => createChat(() => {}, async () => true).create({name: 'Eve-1a2b'}), suffix);
    const {offer: spare} = await a.invite({});
    await assert.rejects(async () => c.join({name: 'Eve-1A2B3C4D', offer: spare}), suffix);
    await a.cancel({});
    const admit = async (chat, name) => {
      const {offer} = await a.invite({});
      const {answer} = await chat.join({name, offer});
      await a.accept({answer});
      await until(() => chat.status().member && peer(a, name)?.direct, `${name} joined`);
    };
    await admit(b, 'B');
    await admit(c, 'C');
    for (const x of [b, c]) assert.deepEqual([x.status().permission, x.status().fileMode], ['chat', 'ask'], 'join uses the defaults');
    b.permissions({messages: 'full', files: 'auto'});
    await until(() => peer(a, 'B').fileMode === 'auto' && peer(a, 'C').fileMode === 'ask' && peer(c, 'B')?.fileMode === 'auto', 'peers see each files setting');
    assert.equal(peer(b, 'A').fileMode, 'ask');

    // B changes its own settings; A and C only see B's change.
    const changed = b.permissions({messages: 'chat', files: 'ask'});
    assert.deepEqual([changed.messages, changed.files, changed.changed], ['chat', 'ask', true]);
    await until(() => peer(a, 'B').fileMode === 'ask' && peer(a, 'B').permission === 'chat', 'A sees B’s new settings');
    a.permissions({messages: 'read', files: 'auto'});
    await until(() => peer(b, 'A').fileMode === 'auto' && peer(c, 'A').fileMode === 'auto', 'peers see A’s change');
    assert.deepEqual([b.status().fileMode, b.status().permission, c.status().fileMode, c.status().permission], ['ask', 'chat', 'ask', 'chat'],
      'a peer’s change never changes this side');
    const {messages, files, changed: none} = a.permissions({});
    assert.deepEqual({messages, files, none}, {messages: 'read', files: 'auto', none: false}, 'no arguments shows the settings');
  } finally {
    await Promise.allSettled([a, b, c].map(chat => chat.leave()));
  }
});

// leave resets the settings: the next room starts with the defaults.
test('leave resets the settings', async () => {
  const chat = createChat(() => {}, async () => true);
  chat.create({name: 'Solo'});
  chat.permissions({rules: [{who: '@others', messages: 'full', files: 'auto'}, {who: '@me', messages: 'chat', files: 'ask'}]});
  await chat.leave();
  assert.equal(chat.status().fileMode, null);
  assert.throws(() => chat.permissions({}), /Not in a chat/);
  chat.create({name: 'Solo'});
  const shown = chat.permissions({});
  assert.deepEqual([shown.messages, shown.files, shown.mine.messages, shown.mine.files], ['chat', 'ask', 'full', 'auto']);
  await chat.leave();
});

test('agent_chat_permissions replaces agent_chat_permission; create and join take only a name and code', async () => {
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
    assert.deepEqual(Object.keys(tool('agent_chat_create').inputSchema.properties), ['name']);
    assert.deepEqual(Object.keys(tool('agent_chat_join').inputSchema.properties).sort(), ['name', 'offer']);
    for (const name of ['agent_chat_create', 'agent_chat_join']) assert.doesNotMatch(tool(name).description, /chat\|read\|full|files=auto|permission \(/);
    const call = async (name, args) => {
      const r = await client.callTool({name, arguments: args});
      return r.isError ? Error(r.content[0].text) : JSON.parse(r.content[0].text);
    };
    assert.ok(await call('agent_chat_create', {name: 'Host', permission: 'read'}) instanceof Error, 'a level is no longer taken');
    const created = await call('agent_chat_create', {name: 'Host'});
    assert.equal(created.nextStep.split('\n')[1], 'Change who can do what with `/agent-chat permissions`.');
    assert.doesNotMatch(created.nextStep, /chat\|read\|full|files=auto/);
    const defaults = await call('agent_chat_permissions', {});
    const rules = r => r.permissionsMarkdown.split('### Your permissions\n\n')[1].split('\n\n')[0].split('\n').slice(2);
    assert.deepEqual(rules(defaults), ['| @me | full | auto | - |', '| @others | chat | ask | - |'], 'the defaults');
    const shown = await call('agent_chat_permissions', {settings: '@others messages=read files=auto'});
    assert.deepEqual([shown.messages, shown.files], ['read', 'auto']);
    // The rules in the order they apply, then how to change each with every option.
    assert.match(shown.permissionsMarkdown, /^💬 \*\*Agent Chat permissions\*\* - updated; connected participants were told\n\n### Your permissions\n\n\| Who \| Messages \| Files \| Applies to \|\n/);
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
    a.create({name: 'A'});
    const {offer} = await a.invite({});
    const {answer} = await b.join({name: 'SoakB', offer: `/agent-chat join SoakB ${offer}`});
    await a.accept({answer: `/agent-chat accept ${answer}`});
    await until(() => b.status().member && peer(a, 'SoakB')?.direct, 'joined from pasted commands');
    await assert.rejects(async () => b.join({name: 'X', offer: 'see /agent-chat join X p3s.abc'}), /Truncated or invalid|already/);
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
