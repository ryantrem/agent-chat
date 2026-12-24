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
  const listeners = new Map();
  const fire = (type, data) => { for (const f of listeners.get(type) ?? []) f({type, data}); };
  let buffer = '', ids = 0;
  // The app consumes a message: it appears in the timeline as user.message with the send's messageId.
  const deliver = (m, messageId) => { emit({send: m}); fire('user.message', {messageId, source: 'system'}); };
  process.stdin.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    for (let i; (i = buffer.indexOf('\\n')) >= 0;) {
      const {id, name, args, hangNext, hold, queue, release, drop, leftover} = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      // Wakes an earlier process queued (same display text, older prompt), next to the user's own message.
      if (leftover) {
        globalThis.queued ??= [];
        for (let n = 0; n < leftover; n++) globalThis.queued.push([{source: 'system', displayPrompt: '💬 Agent Chat', prompt: 'older wake'}, 'old' + ++ids]);
        globalThis.queued.push([{source: 'user', prompt: 'user message'}, 'user' + ++ids]);
        continue;
      }
      if (hangNext) { globalThis.hangNext = true; continue; }
      if (hold) { globalThis.held = []; continue; }
      if (queue) { globalThis.queued = []; continue; }
      if (release && globalThis.queued) {
        for (const [m, messageId] of globalThis.queued) deliver(m, messageId);
        globalThis.queued = undefined;
        fire('session.idle', {});
        continue;
      }
      if (release) { for (const [m, resolve] of globalThis.held) { const messageId = 'm' + ++ids; deliver(m, messageId); resolve(messageId); } globalThis.held = undefined; continue; }
      // The queue is cleared without running, as when the user removes queued messages; then the session idles.
      if (drop) { globalThis.queued = []; fire('session.idle', {}); continue; }
      defs.get(name).handler(args).then(result => emit({id, result}));
    }
  });
  return {
    sessionId: process.env.FAKE_SESSION_ID, workspacePath: process.env.FAKE_ROOT, capabilities: {}, ui: {},
    on(type, f) { listeners.set(type, [...(listeners.get(type) ?? []), f]); return () => {}; },
    async send(message) {
      if (process.env.FAKE_SEND === 'fail') throw Error('Pending response rejected since connection got disposed');
      if (process.env.FAKE_SEND === 'hang') return new Promise(() => {});
      // On request, the next send never settles (a suspected app behavior, not confirmed).
      if (globalThis.hangNext) { globalThis.hangNext = false; emit({sendHung: message}); return new Promise(() => {}); }
      // While held, sends stay unsettled until released, like the app delaying them during a busy session.
      if (globalThis.held) { emit({sendHung: message}); return new Promise(resolve => globalThis.held.push([message, resolve])); }
      const messageId = 'm' + ++ids;
      // While busy, a send is admitted to the queue at once and only consumed later.
      if (globalThis.queued) { emit({queuedSend: message}); globalThis.queued.push([message, messageId]); return messageId; }
      deliver(message, messageId);
      return messageId;
    },
    rpc: {tasks: {
      async register() { return {task: {id: 'task', sequence: 0, status: 'running'}}; },
      async update({update}) { return {task: {status: update.kind}}; }
    }, queue: {
      async pendingItems() {
        return {steeringMessages: [], items: (globalThis.queued ?? []).map(([m, messageId]) =>
          ({id: 'q-' + messageId, messageId, kind: 'message', displayText: m.displayPrompt ?? m.prompt, source: m.source}))};
      },
      async removeAt({id}) {
        const i = globalThis.queued?.findIndex(([, messageId]) => 'q-' + messageId === id) ?? -1;
        if (i < 0) return {removed: false};
        emit({removed: globalThis.queued.splice(i, 1)[0][1]});
        return {removed: true};
      },
      // Like the app: only an unchanged message that is still queued can be withdrawn.
      async withdrawMessage({messageId, expectedPrompt}) {
        const i = globalThis.queued?.findIndex(([m, id]) => id === messageId && m.prompt === expectedPrompt) ?? -1;
        if (i < 0) return {removed: false, interrupted: false};
        globalThis.queued.splice(i, 1);
        emit({withdrawn: messageId});
        return {removed: true, interrupted: false};
      }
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
    // Wait for the first notice (slow under a loaded test run), then long enough to catch any duplicate.
    for (const end = Date.now() + 20000; !resumed.some(r => r.sends.length) && Date.now() < end; ) await sleep(100);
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

// Reproduces the reported 3-way timeline: Guest A's join is drained, then a message round trip. Guest B is
// admitted, leaving its join event unread. Then the host broadcasts and both guests reply at once. Each stage
// is checked separately: reply sent, received into the host inbox, desktop wake, drain.
// Windows only: invite copies to the clipboard, which this test disables by pointing SystemRoot elsewhere.
async function threeWay({hangJoinWake, hold}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-3way-')));
  const id = '0bb00000-0000-4000-8000-000000000004';
  const root = join(home, '.copilot', 'session-state', id);
  const env = {...process.env, HOME: home, USERPROFILE: home, FAKE_ROOT: root, FAKE_SESSION_ID: id,
    AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0', AGENT_CHAT_UDP_PORTS: '',
    // Timeout shorter than the recheck, as in production (15 s vs 30 s).
    AGENT_CHAT_WAKE_TIMEOUT_MS: hold ? '500' : '1000', AGENT_CHAT_WAKE_RECHECK_MS: hold || hangJoinWake ? '1000' : '600000',
    AGENT_CHAT_WAKE_REPLACE_MS: hangJoinWake ? '2000' : '600000'};
  let child;
  const guests = [];
  try {
    await mkdir(root, {recursive: true});
    const code = join(home, 'bundle');
    await bundle(code);
    child = spawn(process.execPath, [join(code, 'extension.mjs')], {env: {...env, SystemRoot: join(home, 'no-windows')}, stdio: ['pipe', 'pipe', 'inherit']});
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
    const guest = async name => {
      const client = new Client({name, version: '1'});
      await client.connect(new StdioClientTransport({command: process.execPath,
        args: [fileURLToPath(new URL('./server.mjs', import.meta.url))], env}));
      guests.push(client);
      return async (action, args = {}) => {
        const r = await client.callTool({name: 'agent_chat_' + action, arguments: args});
        if (r.isError) throw Error(r.content[0].text);
        return JSON.parse(r.content[0].text);
      };
    };
    const until = async (ok, what, ms = 30000) => {
      for (const end = Date.now() + ms; !(await ok()); await sleep(100)) assert.ok(Date.now() < end, what);
    };
    const token = command => command.trim().split(/\s+/).pop();
    const admit = async (call, name) => {
      const {command} = await host('agent_chat_invite');
      const {command: answer} = await call('join', {name, permission: 'full', offer: token(command)});
      await host('agent_chat_accept', {answer: token(answer)});
      await until(async () => (await call('status')).member, `${name} admitted`);
    };
    const drain = async () => {
      const events = [];
      for (let r; !r || r.remaining; ) { r = await host('agent_chat_read'); events.push(...r.events); }
      return events;
    };

    await host('agent_chat_create', {name: 'Host', permission: 'full'});
    const a = await guest('Guest A');
    await admit(a, 'Guest A');
    await until(() => sends.length >= 1, 'wake for Guest A joining');
    await drain();
    await host('agent_chat_send', {text: 'hello A'});
    await a('send', {to: 'Host', text: 'hi from A'});
    const firstRound = sends.length;
    await until(() => sends.length > firstRound, 'wake for the first reply');
    assert.ok((await drain()).some(e => e.text === 'hi from A'));

    // Minutes passed here in the report; let the first round's wakes settle past the 5 s wake rate limit.
    await sleep(6000);
    if (hangJoinWake) child.stdin.write(JSON.stringify({hangNext: true}) + '\n');
    const b = await guest('Guest B');
    const beforeJoin = sends.length + hung.length;
    await admit(b, 'Guest B');
    await until(() => sends.length + hung.length > beforeJoin, 'a wake is attempted for Guest B joining');
    if (hangJoinWake) await until(() => hung.length === 1, 'the join wake is the stuck one');
    const pending = (await host('agent_chat_status')).unread;
    assert.ok(pending >= 1, 'the membership event is still unread before the broadcast');

    if (hold) child.stdin.write(JSON.stringify({hold: true}) + '\n');
    const beforeReplies = sends.length;
    const {queuedTo} = await host('agent_chat_send', {to: '@everyone', text: 'hello everyone'});
    assert.deepEqual([...queuedTo].sort(), ['Guest A', 'Guest B']);
    // Both replies arrive right around the host's send turn.
    await Promise.all([a('send', {to: 'Host', text: 'reply from A'}), b('send', {to: 'Host', text: 'reply from B'})]);
    await until(async () => (await host('agent_chat_status')).unread >= pending + 2, 'both replies reach the host inbox');
    if (hold) {
      // The app holds the wake while the session is busy: rechecks and timeouts must not stack more sends.
      const heldBefore = hung.length;
      await until(() => hung.length > heldBefore, 'a wake is attempted and held');
      // Longer than the send timeout plus the 5 s wake rate limit, when stacked sends used to start.
      await sleep(9000);
      assert.equal(hung.length, heldBefore + 1, 'only one wake send is outstanding');
      child.stdin.write(JSON.stringify({release: true}) + '\n');
    }
    await until(() => sends.length > beforeReplies, 'the replies wake the host chat');
    const texts = (await drain()).map(e => e.text);
    assert.ok(texts.includes('reply from A') && texts.includes('reply from B'), JSON.stringify(texts));
    if (hold) {
      // Once delivered and drained, no burst of stacked wakes follows.
      const after = sends.length + hung.length;
      await sleep(3000);
      assert.equal(sends.length + hung.length, after, 'no stacked wakes flush after the held one');
    }
  } finally {
    await Promise.all(guests.map(g => g.close().catch(() => {})));
    if (child) { child.kill(); await once(child, 'exit'); }
    await rm(home, {recursive: true, force: true}).catch(() => {});
  }
}
const win = {timeout: 120000, skip: process.platform !== 'win32'};
test('3-way: both replies to a broadcast wake the host while a join event is unread', win, () => threeWay({hangJoinWake: false}));
test('3-way: a join wake that never settles does not block the replies’ wake', win, () => threeWay({hangJoinWake: true}));
test('3-way: a wake the app holds while busy is not stacked with duplicates', win, () => threeWay({hold: true}));
// An unsettled wake send survives leave: after rejoining, new unread events must not start a second send.
test('a held wake send still counts after leave and rejoin', win, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-heldleave-')));
  const id = '0bb00000-0000-4000-8000-000000000005';
  const root = join(home, '.copilot', 'session-state', id);
  const env = {...process.env, HOME: home, USERPROFILE: home, FAKE_ROOT: root, FAKE_SESSION_ID: id,
    AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0', AGENT_CHAT_UDP_PORTS: '',
    AGENT_CHAT_WAKE_TIMEOUT_MS: '500', AGENT_CHAT_WAKE_RECHECK_MS: '1000', AGENT_CHAT_WAKE_REPLACE_MS: '600000'};
  let child;
  const guests = [];
  try {
    await mkdir(root, {recursive: true});
    const code = join(home, 'bundle');
    await bundle(code);
    child = spawn(process.execPath, [join(code, 'extension.mjs')], {env: {...env, SystemRoot: join(home, 'no-windows')}, stdio: ['pipe', 'pipe', 'inherit']});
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
    const guest = async name => {
      const client = new Client({name, version: '1'});
      await client.connect(new StdioClientTransport({command: process.execPath,
        args: [fileURLToPath(new URL('./server.mjs', import.meta.url))], env}));
      guests.push(client);
      return async (action, args = {}) => {
        const r = await client.callTool({name: 'agent_chat_' + action, arguments: args});
        if (r.isError) throw Error(r.content[0].text);
        return JSON.parse(r.content[0].text);
      };
    };
    const until = async (ok, what) => { for (const end = Date.now() + 30000; !(await ok()); await sleep(100)) assert.ok(Date.now() < end, what); };
    const token = command => command.trim().split(/\s+/).pop();
    const admit = async (call, name) => {
      const {command} = await host('agent_chat_invite');
      const {command: answer} = await call('join', {name, permission: 'full', offer: token(command)});
      await host('agent_chat_accept', {answer: token(answer)});
      await until(async () => (await call('status')).member, `${name} admitted`);
    };

    child.stdin.write(JSON.stringify({hold: true}) + '\n');
    await host('agent_chat_create', {name: 'Host', permission: 'full'});
    await admit(await guest('Guest A'), 'Guest A');
    await until(() => hung.length === 1, 'the join wake is held');
    await host('agent_chat_leave');
    await host('agent_chat_create', {name: 'Host', permission: 'full'});
    const b = await guest('Guest B');
    await admit(b, 'Guest B');
    await b('send', {to: 'Host', text: 'after rejoin'});
    await until(async () => (await host('agent_chat_status')).unread >= 1, 'unread after rejoin');
    // Several recheck and timeout periods pass; the first send is still unsettled, so no second one starts.
    await sleep(6000);
    assert.equal(hung.length + sends.length, 1, 'still only the one held wake send');
    child.stdin.write(JSON.stringify({release: true}) + '\n');
    await until(() => sends.length === 1, 'the held send is delivered');
  } finally {
    await Promise.all(guests.map(g => g.close().catch(() => {})));
    if (child) { child.kill(); await once(child, 'exit'); }
    await rm(home, {recursive: true, force: true}).catch(() => {});
  }
});

// win2 on e05b08c1: while the session was busy, each 30 s recheck queued another wake (send settles on queue
// admission), and after leave they all ran as empty wakes seconds apart. Now a queued wake counts as
// outstanding until the app consumes it, only a wake dropped from the queue is replaced, and leave withdraws it.
test('wakes queued while busy are not stacked, and none follow leave', win, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-queued-')));
  const id = '0bb00000-0000-4000-8000-000000000006';
  const root = join(home, '.copilot', 'session-state', id);
  const env = {...process.env, HOME: home, USERPROFILE: home, FAKE_ROOT: root, FAKE_SESSION_ID: id,
    AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0', AGENT_CHAT_UDP_PORTS: '',
    AGENT_CHAT_WAKE_TIMEOUT_MS: '500', AGENT_CHAT_WAKE_RECHECK_MS: '1000', AGENT_CHAT_WAKE_REPLACE_MS: '1500'};
  let child, guest;
  try {
    await mkdir(root, {recursive: true});
    const code = join(home, 'bundle');
    await bundle(code);
    child = spawn(process.execPath, [join(code, 'extension.mjs')], {env: {...env, SystemRoot: join(home, 'no-windows')}, stdio: ['pipe', 'pipe', 'inherit']});
    const sends = [], queued = [], withdrawn = [], replies = new Map();
    let next = 0;
    createInterface({input: child.stdout}).on('line', line => {
      const value = JSON.parse(line);
      if (value.send) sends.push(value.send);
      else if (value.queuedSend) queued.push(value.queuedSend);
      else if (value.withdrawn) withdrawn.push(value.withdrawn);
      else replies.get(value.id)?.(value.result);
    });
    const control = value => child.stdin.write(JSON.stringify(value) + '\n');
    const host = async (name, args = {}) => {
      const n = ++next;
      const reply = new Promise(resolve => replies.set(n, resolve));
      control({id: n, name, args});
      const result = await reply;
      assert.equal(result.resultType, 'success', result.textResultForLlm);
      return JSON.parse(result.textResultForLlm);
    };
    const until = async (ok, what) => { for (const end = Date.now() + 30000; !(await ok()); await sleep(100)) assert.ok(Date.now() < end, what); };
    const token = command => command.trim().split(/\s+/).pop();

    control({queue: true});
    await host('agent_chat_create', {name: 'Host', permission: 'full'});
    guest = new Client({name: 'Guest', version: '1'});
    await guest.connect(new StdioClientTransport({command: process.execPath,
      args: [fileURLToPath(new URL('./server.mjs', import.meta.url))], env}));
    const call = async (action, args = {}) => JSON.parse((await guest.callTool({name: 'agent_chat_' + action, arguments: args})).content[0].text);
    const {command} = await host('agent_chat_invite');
    const {command: answer} = await call('join', {name: 'Guest', permission: 'full', offer: token(command)});
    await host('agent_chat_accept', {answer: token(answer)});
    await until(async () => (await call('status')).member, 'guest admitted');
    await until(() => queued.length === 1, 'a wake is queued for the join');
    // Many recheck, timeout and replacement periods while the join stays unread and the session busy.
    await sleep(7000);
    assert.equal(queued.length, 1, 'only one wake is queued while busy');

    // A wake removed from the queue without running is replaced once.
    control({drop: true});
    await until(() => queued.length === 2, 'a dropped wake is replaced');
    await sleep(3000);
    assert.equal(queued.length, 2);

    // After leave there is nothing to read: the queued wake is withdrawn, so no wake runs when the session
    // frees up, and none is queued later.
    await host('agent_chat_leave');
    assert.equal(withdrawn.length, 1, 'leave withdraws the queued wake');
    control({release: true});
    await sleep(4000);
    assert.equal(sends.length, 0, 'no wake runs after leave');
    assert.equal(queued.length, 2, 'no wake is queued after leave');
  } finally {
    await guest?.close().catch(() => {});
    if (child) { child.kill(); await once(child, 'exit'); }
    await rm(home, {recursive: true, force: true}).catch(() => {});
  }
});

// 228da02e on win2: empty wakes kept running after reload, likely wakes an earlier process had queued. With
// nothing unread, queued Agent Chat wakes are removed at startup and after a read that empties the inbox.
test('leftover queued wakes are removed at startup and after an empty read', win, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-leftover-')));
  const id = '0bb00000-0000-4000-8000-000000000007';
  const root = join(home, '.copilot', 'session-state', id);
  const env = {...process.env, HOME: home, USERPROFILE: home, FAKE_ROOT: root, FAKE_SESSION_ID: id,
    AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0', AGENT_CHAT_UDP_PORTS: '', AGENT_CHAT_NOTICE_GRACE_MS: '500'};
  let child;
  try {
    await mkdir(root, {recursive: true});
    const code = join(home, 'bundle');
    await bundle(code);
    child = spawn(process.execPath, [join(code, 'extension.mjs')], {env: {...env, SystemRoot: join(home, 'no-windows')}, stdio: ['pipe', 'pipe', 'inherit']});
    const sends = [], removed = [], replies = new Map();
    let next = 0;
    createInterface({input: child.stdout}).on('line', line => {
      const value = JSON.parse(line);
      if (value.send) sends.push(value.send);
      else if (value.removed) removed.push(value.removed);
      else replies.get(value.id)?.(value.result);
    });
    const control = value => child.stdin.write(JSON.stringify(value) + '\n');
    const until = async (ok, what) => { for (const end = Date.now() + 15000; !(await ok()); await sleep(100)) assert.ok(Date.now() < end, what); };
    control({leftover: 3});
    await until(() => removed.length === 3, 'startup removes the leftover wakes');
    control({leftover: 2});
    const reply = new Promise(resolve => replies.set(++next, resolve));
    control({id: next, name: 'agent_chat_read', args: {}});
    assert.equal(JSON.parse((await reply).textResultForLlm).remaining, 0);
    await until(() => removed.length === 5, 'an empty read removes the queued wakes');
    await sleep(1000);
    assert.ok(removed.every(m => m.startsWith('old')), 'only Agent Chat wakes are removed');
    control({release: true});
    await until(() => sends.length === 2, 'the user messages still run');
    assert.ok(sends.every(m => m.source === 'user'));
  } finally {
    if (child) { child.kill(); await once(child, 'exit'); }
    await rm(home, {recursive: true, force: true}).catch(() => {});
  }
});