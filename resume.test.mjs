import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Runs the real extension against a stand-in for the desktop SDK to simulate shutdown and resume.
const fakeSdk = `
export async function joinSession({tools}) {
  const defs = new Map(tools.definitions.map(d => [d.name, d]));
  const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
  let buffer = '';
  process.stdin.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    for (let i; (i = buffer.indexOf('\\n')) >= 0;) {
      const {id, name, args} = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      defs.get(name).handler(args).then(result => emit({id, result}));
    }
  });
  return {
    sessionId: process.env.FAKE_SESSION_ID, workspacePath: process.env.FAKE_ROOT, capabilities: {}, ui: {},
    async send(message) {
      if (process.env.FAKE_SEND === 'fail') throw Error('Pending response rejected since connection got disposed');
      if (process.env.FAKE_SEND === 'hang') return new Promise(() => {});
      // The first send never settles, as seen in the app when an immediate send raced the end of a turn.
      if (process.env.FAKE_SEND === 'hang-first' && !globalThis.hungOnce) { globalThis.hungOnce = true; emit({sendHung: message}); return new Promise(() => {}); }
      emit({send: message});
      return 'message';
    },
    rpc: {tasks: {
      async register() { return {task: {id: 'task', sequence: 0, status: 'running'}}; },
      async update({update}) { return {task: {status: update.kind}}; }
    }}
  };
}`;

async function bundle(dir) {
  const sdk = {name: 'fake-sdk', setup(b) {
    b.onResolve({filter: /^@microsoft\/copilot-sdk\/extension$/}, () => ({path: 'sdk', namespace: 'fake'}));
    b.onLoad({filter: /.*/, namespace: 'fake'}, () => ({contents: fakeSdk, loader: 'js'}));
  }};
  await build({entryPoints: ['extension.mjs', 'server.mjs'], outdir: dir, outExtension: {'.js': '.mjs'},
    platform: 'node', format: 'esm', bundle: true, plugins: [sdk], logLevel: 'error',
    banner: {js: `import {createRequire} from 'node:module';const require=createRequire(import.meta.url);`}});
}

test('a resumed chat reports a lost room once, and not after leave or owner reattach', {timeout: 90000}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-resume-')));
  const id = '0bb00000-0000-4000-8000-000000000002';
  const root = join(home, '.copilot', 'session-state', id);
  const env = {...process.env, HOME: home, USERPROFILE: home, FAKE_ROOT: root, FAKE_SESSION_ID: id,
    AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0', AGENT_CHAT_NOTICE_GRACE_MS: '300'};
  const running = new Set();
  try {
    await mkdir(root, {recursive: true});
    const code = join(home, 'bundle');
    await bundle(code);
    function start(extra = {}) {
      const child = spawn(process.execPath, [join(code, 'extension.mjs')], {env: {...env, ...extra}, stdio: ['pipe', 'pipe', 'inherit']});
      running.add(child);
      child.once('exit', () => running.delete(child));
      const sends = [], pending = new Map();
      let next = 0;
      createInterface({input: child.stdout}).on('line', line => {
        const value = JSON.parse(line);
        if (value.send) sends.push(value.send);
        else pending.get(value.id)?.(value.result);
      });
      return {
        sends, child,
        async call(name, args = {}) {
          const id = ++next;
          const reply = new Promise(resolve => pending.set(id, resolve));
          child.stdin.write(JSON.stringify({id, name, args}) + '\n');
          const result = await reply;
          assert.equal(result.resultType, 'success', result.textResultForLlm);
          return JSON.parse(result.textResultForLlm);
        },
        async kill() { child.kill(); await once(child, 'exit'); }
      };
    }
    const settle = () => sleep(1500);

    const first = start();
    await first.call('agent_chat_create', {name: 'MSDevBox1', permission: 'full'});
    await first.kill();
    const resumed = [start(), start(), start()];
    await settle();
    const notices = resumed.flatMap(r => r.sends);
    assert.equal(notices.length, 1, 'exactly one notice across concurrently resumed instances');
    assert.match(notices[0].prompt, /💬 You were disconnected .* as MSDevBox1/);
    assert.match(notices[0].prompt, /Only if it reports previousRoomLost with name "MSDevBox1" and member is false/);
    assert.doesNotMatch(notices[0].displayPrompt, /disconnected/, 'the timeline never shows a possibly stale notice');
    for (const r of resumed) {
      const status = await r.call('agent_chat_status');
      assert.equal(status.member, false);
      assert.equal(status.previousRoomLost.name, 'MSDevBox1');
      assert.match(status.nextStep, /\/agent-chat join MSDevBox1 <chat\|read\|full> <invitation-code>/);
    }

    const [active, ...idle] = resumed;
    await Promise.all(idle.map(r => r.kill()));
    await active.call('agent_chat_create', {name: 'MSDevBox1', permission: 'full'});
    assert.equal((await active.call('agent_chat_status')).previousRoomLost, undefined);
    await active.kill();

    // Desktop disposed the first resumed instance mid-send; a surviving instance must still notify.
    const disposed = start({FAKE_SEND: 'fail'});
    // Start the survivor once the disposed instance has claimed the loss, as in the desktop case.
    for (const end = Date.now() + 10000; Date.now() < end; await sleep(50))
      if ((await readdir(root)).includes('agent-chat-membership-lost-v1.json')) break;
    const survivor = start();
    // The survivor waits for the disposed instance to release the notice lock; allow for a loaded machine.
    for (const end = Date.now() + 10000; !survivor.sends.length && Date.now() < end;) await sleep(100);
    assert.deepEqual(disposed.sends, []);
    assert.equal(survivor.sends.length, 1, 'the survivor reports the loss after a failed send');
    await disposed.kill();
    await survivor.call('agent_chat_create', {name: 'MSDevBox1', permission: 'full'});
    await survivor.kill();

    // An instance killed while its send is pending must not hold the notice forever.
    const killed = start({FAKE_SEND: 'hang'});
    await sleep(800);
    const later = start();
    await sleep(200);
    await killed.kill();
    await sleep(11500);
    assert.equal(later.sends.length, 1, 'a later instance reports the loss after the deliverer is killed');
    const again = start();
    await settle();
    assert.deepEqual(again.sends, [], 'no repeat after delivery');
    await again.kill();
    const active2 = later;
    await active2.call('agent_chat_create', {name: 'MSDevBox1', permission: 'full'});
    await active2.call('agent_chat_leave');
    await active2.kill();
    const afterLeave = start();
    await settle();
    assert.deepEqual(afterLeave.sends, [], 'no notice after an explicit leave');
    assert.equal((await afterLeave.call('agent_chat_status')).previousRoomLost, undefined);
    await afterLeave.kill();

    // An older pending notice is superseded when the chat is in a room again before it is sent.
    const rejoined = start({AGENT_CHAT_NOTICE_GRACE_MS: '1500'});
    await rejoined.call('agent_chat_create', {name: 'MSDevBox1', permission: 'full'});
    await writeFile(join(root, 'agent-chat-membership-lost-v1.json'), JSON.stringify({name: 'Old room', others: []}));
    await sleep(2500);
    assert.deepEqual(rejoined.sends, [], 'no stale notice while the chat is in a room');
    assert.deepEqual((await readdir(root)).filter(n => n.includes('lost')), [], 'the superseded notice is cleared');
    await rejoined.call('agent_chat_leave');
    await rejoined.kill();

    const owner = spawn(process.execPath, [join(code, 'server.mjs'), '--owner', id], {env, stdio: ['pipe', 'pipe', 'inherit']});
    running.add(owner);
    owner.once('exit', () => running.delete(owner));
    const [ready] = await once(owner.stdout, 'data');
    assert.match(String(ready), /owner ready/);
    const withOwner = start();
    await withOwner.call('agent_chat_create', {name: 'MSDevBox1', permission: 'full'});
    await withOwner.kill();
    const reattached = start();
    await settle();
    assert.deepEqual(reattached.sends, [], 'no lost-room notice when the owner reattaches');
    const status = await reattached.call('agent_chat_status');
    assert.equal(status.member, true);
    assert.equal(status.connectionLifetime, 'independent local owner');
    await reattached.call('agent_chat_leave');
    await reattached.kill();
    owner.stdin.end('stop\n');
    await once(owner, 'exit');
    assert.deepEqual((await readdir(root)).filter(n => n.startsWith('agent-chat-')), []);
  } finally {
    for (const child of running) child.kill();
    await sleep(200);
    await rm(home, {recursive: true, force: true});
  }
});

test('the adapter starts its server without node on PATH', {timeout: 60000}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-nopath-')));
  const id = '0bb00000-0000-4000-8000-000000000003';
  const root = join(home, '.copilot', 'session-state', id);
  const empty = join(home, 'empty-bin');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  Object.assign(env, {PATH: empty, HOME: home, USERPROFILE: home, FAKE_ROOT: root, FAKE_SESSION_ID: id,
    AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0'});
  let child;
  try {
    await mkdir(root, {recursive: true});
    await mkdir(empty);
    const code = join(home, 'bundle');
    await bundle(code);
    child = spawn(process.execPath, [join(code, 'extension.mjs')], {env, stdio: ['pipe', 'pipe', 'inherit']});
    const replies = new Map();
    createInterface({input: child.stdout}).on('line', line => {
      const value = JSON.parse(line);
      replies.get(value.id)?.(value.result);
    });
    const call = (n, name, args = {}) => {
      const reply = new Promise(resolve => replies.set(n, resolve));
      child.stdin.write(JSON.stringify({id: n, name, args}) + '\n');
      return reply;
    };
    const created = await call(1, 'agent_chat_create', {name: 'No PATH', permission: 'full'});
    assert.equal(created.resultType, 'success', created.textResultForLlm);
    const status = JSON.parse((await call(2, 'agent_chat_status')).textResultForLlm);
    assert.equal(status.member, true);
    assert.equal(status.name, 'No PATH');
  } finally {
    if (child) { child.kill(); await once(child, 'exit'); }
    await rm(home, {recursive: true, force: true}).catch(() => {});
  }
});

// Windows only: invite copies to the clipboard, which this test disables by pointing SystemRoot elsewhere.
test('a wake send that never settles does not block later wakes', {timeout: 90000, skip: process.platform !== 'win32'}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-stuckwake-')));
  const id = '0bb00000-0000-4000-8000-000000000004';
  const root = join(home, '.copilot', 'session-state', id);
  const env = {...process.env, HOME: home, USERPROFILE: home, FAKE_ROOT: root, FAKE_SESSION_ID: id,
    AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0', AGENT_CHAT_UDP_PORTS: '', FAKE_SEND: 'hang-first',
    AGENT_CHAT_WAKE_TIMEOUT_MS: '1000', AGENT_CHAT_WAKE_RECHECK_MS: '600000'};
  const hostEnv = {...env, SystemRoot: join(home, 'no-windows')};
  let child, peer;
  try {
    await mkdir(root, {recursive: true});
    const code = join(home, 'bundle');
    await bundle(code);
    child = spawn(process.execPath, [join(code, 'extension.mjs')], {env: hostEnv, stdio: ['pipe', 'pipe', 'inherit']});
    const sends = [], hung = [], replies = new Map();
    let next = 0;
    createInterface({input: child.stdout}).on('line', line => {
      const value = JSON.parse(line);
      if (value.send) sends.push(value.send);
      else if (value.sendHung) hung.push(value.sendHung);
      else replies.get(value.id)?.(value.result);
    });
    const host = async (name, args = {}) => {
      const n = ++next;
      const reply = new Promise(resolve => replies.set(n, resolve));
      child.stdin.write(JSON.stringify({id: n, name, args}) + '\n');
      const result = await reply;
      assert.equal(result.resultType, 'success', result.textResultForLlm);
      return JSON.parse(result.textResultForLlm);
    };
    peer = new Client({name: 'stuck wake peer', version: '1'});
    await peer.connect(new StdioClientTransport({command: process.execPath,
      args: [fileURLToPath(new URL('./server.mjs', import.meta.url))], env}));
    const guest = async (action, args = {}) => {
      const r = await peer.callTool({name: 'agent_chat_' + action, arguments: args});
      if (r.isError) throw Error(r.content[0].text);
      return JSON.parse(r.content[0].text);
    };
    const until = async (ok, what) => { for (const end = Date.now() + 30000; !ok(); await sleep(100)) assert.ok(Date.now() < end, what); };

    await host('agent_chat_create', {name: 'Host', permission: 'full'});
    const {command} = await host('agent_chat_invite');
    const {command: answer} = await guest('join', {name: 'Guest', permission: 'full', offer: command.trim().split(/\s+/).pop()});
    await host('agent_chat_accept', {answer: answer.trim().split(/\s+/).pop()});
    // The join event's wake is the one that never settles.
    await until(() => hung.length === 1, 'first wake send hangs');
    assert.equal(hung[0].mode, 'immediate');
    const before = sends.length;
    await guest('send', {text: 'reply after the stuck wake'});
    await until(() => sends.length > before, 'a later message still wakes the chat');
    const read = await host('agent_chat_read');
    assert.ok(read.events.some(e => e.text === 'reply after the stuck wake'));
  } finally {
    await peer?.close().catch(() => {});
    if (child) { child.kill(); await once(child, 'exit'); }
    await rm(home, {recursive: true, force: true}).catch(() => {});
  }
});