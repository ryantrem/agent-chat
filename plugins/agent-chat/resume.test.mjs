import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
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
export async function joinSession({tools, hooks}) {
  const defs = new Map(tools.definitions.map(d => [d.name, d]));
  const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
  emit({defs: tools.definitions.map(d => ({name: d.name, defer: d.defer}))});
  const listeners = new Map();
  const fire = (type, data) => { for (const f of listeners.get(type) ?? []) f({type, data}); };
  let buffer = '', ids = 0, busy = false, task = false;
  // Modeled on runtime 1.0.126-4 as observed in review: a prompt sent during a turn waits for the turn to end.
  // At the end, assistant.idle fires; without a running keep-alive task the waiting prompts then run and
  // session.idle fires, but with one they stay stuck, later sends queue behind them, and only the next user
  // prompt flushes them. Queued system sends are not listed and cannot be withdrawn.
  let waiting = [], stuck = [];
  // As in the runtime, the prompt hook runs as each prompt starts; a block records no user.message.
  const deliver = async (m, messageId) => {
    const out = await hooks?.onUserPromptSubmitted?.({prompt: m.prompt}, {sessionId: process.env.FAKE_SESSION_ID});
    if (out?.decision === 'block') { emit({blocked: m}); return; }
    emit({send: m}); fire('user.message', {messageId, source: m.source});
  };
  // A turn the fake runs to completion at once (the fake model does not call tools).
  const run = async items => {
    busy = true;
    for (const item of items) await deliver(...item);
    endTurn();
  };
  function endTurn() {
    busy = false;
    fire('assistant.idle', {});
    if (task) { stuck.push(...waiting); waiting = []; return; }
    const next = waiting;
    waiting = [];
    if (next.length) return void run(next);
    fire('session.idle', {});
  }
  process.stdin.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    for (let i; (i = buffer.indexOf('\\n')) >= 0;) {
      const {id, name, args, hangNext, hold, release, leftover, turn, idle, userPrompt, stickNext, rename} = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      // Wakes an earlier process left stuck (same display text, older prompt), next to the user's own message.
      if (leftover) {
        for (let n = 0; n < leftover; n++) stuck.push([{source: 'system', displayPrompt: '💬 Agent Chat', prompt: '💬 Agent Chat: drain agent_chat_read. (older build)'}, 'old' + ++ids]);
        stuck.push([{source: 'user', prompt: 'user message'}, 'user' + ++ids]);
        continue;
      }
      if (rename) { fire('session.title_changed', {title: rename}); continue; }
      if (hangNext) { globalThis.hangNext = true; continue; }
      if (stickNext) { globalThis.stickNext = true; continue; }
      if (hold) { globalThis.held = []; continue; }
      if (release) { for (const [m, resolve] of globalThis.held) { const messageId = 'm' + ++ids; resolve(messageId); send2(m, messageId); } globalThis.held = undefined; continue; }
      // The local user starts a turn, which stays running until idle.
      if (turn) { busy = true; fire('user.message', {messageId: 'turn' + ++ids, source: turn === 'system' ? 'system' : 'user'}); continue; }
      if (idle) { endTurn(); continue; }
      // The next user prompt runs everything stuck first, oldest first, then itself.
      if (userPrompt) { const items = stuck; stuck = []; void run([...items, [{source: 'user', prompt: 'typed'}, 'typed' + ++ids]]); continue; }
      defs.get(name).handler(args).then(result => emit({id, result}));
    }
  });
  function send2(message, messageId) {
    if (globalThis.stickNext) { globalThis.stickNext = false; emit({stuckSend: message}); stuck.push([message, messageId]); return; }
    if (stuck.length) { emit({stuckSend: message}); stuck.push([message, messageId]); return; }
    if (busy) { emit({queuedSend: message}); waiting.push([message, messageId]); return; }
    void run([[message, messageId]]);
  }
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
      send2(message, messageId);
      return messageId;
    },
    rpc: {name: {async get() { if (process.env.FAKE_TITLE === 'fail') throw Error('unsupported'); return process.env.FAKE_TITLE ? {name: process.env.FAKE_TITLE} : null; }}, tasks: {
      async register() { task = true; return {task: {id: 'task', sequence: 0, status: 'running'}}; },
      async update({update}) { task = false; return {task: {status: update.kind}}; }
    }, queue: {
      async pendingItems() {
        return {steeringMessages: [], items: [...waiting, ...stuck].filter(([m]) => m.source !== 'system')
          .map(([m, messageId]) => ({id: 'q-' + messageId, messageId, kind: 'message', displayText: m.displayPrompt ?? m.prompt, source: m.source}))};
      },
      async withdrawMessage() { return {removed: false, interrupted: false}; }
    }}
  };
}`;

// Every test starts the extension through this, so invitations are copied to a file in the test's home, never
// to the user's clipboard.
const clipboardFile = env => join(env.HOME, 'clipboard.txt');
const startExtension = (code, env, stdio = ['pipe', 'pipe', 'inherit']) =>
  spawn(process.execPath, [join(code, 'extension.mjs')], {env: {...env, AGENT_CHAT_TEST_CLIPBOARD: clipboardFile(env)}, stdio});
const copied = async env => (await readFile(clipboardFile(env), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(l => JSON.parse(l));

test('every test starts the extension through startExtension, so none can reach the clipboard', async () => {
  const dir = fileURLToPath(new URL('.', import.meta.url));
  const spawns = [];
  for (const file of (await readdir(dir)).filter(f => f.endsWith('.test.mjs')))
    for (const line of (await readFile(join(dir, file), 'utf8')).split('\n'))
      if (/spawn|fork|exec/.test(line) && /extension\.mjs/.test(line) && !line.trim().startsWith('assert')) spawns.push(`${file}: ${line.trim()}`);
  assert.deepEqual(spawns, ["resume.test.mjs: spawn(process.execPath, [join(code, 'extension.mjs')], {env: {...env, AGENT_CHAT_TEST_CLIPBOARD: clipboardFile(env)}, stdio});"]);
});

async function bundle(dir) {
  const sdk = {name: 'fake-sdk', setup(b) {
    b.onResolve({filter: /^@microsoft\/copilot-sdk\/extension$/}, () => ({path: 'sdk', namespace: 'fake'}));
    b.onLoad({filter: /.*/, namespace: 'fake'}, () => ({contents: fakeSdk, loader: 'js'}));
  }};
  await build({entryPoints: ['extension.mjs', 'server.mjs'], outdir: dir, outExtension: {'.js': '.mjs'},
    platform: 'node', format: 'esm', bundle: true, plugins: [sdk], logLevel: 'error',
    banner: {js: `import {createRequire} from 'node:module';const require=createRequire(import.meta.url);`}});
}

test('status shows this chat’s current session name, or none when Copilot has none', {timeout: 60000}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-title-')));
  const children = [];
  try {
    await bundle(home);
    const start = FAKE_TITLE => {
      const child = startExtension(home, {...process.env, HOME: home, USERPROFILE: home, FAKE_TITLE, AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0'});
      children.push(child);
      const lines = createInterface({input: child.stdout});
      const say = value => child.stdin.write(JSON.stringify(value) + '\n');
      return {say, status: async () => {
        const reply = new Promise(resolve => lines.on('line', l => { const v = JSON.parse(l); if (v.id === 's') resolve(v.result); }));
        say({id: 's', name: 'agent_chat_status', args: {}});
        return JSON.parse((await reply).textResultForLlm);
      }};
    };
    const shows = async (p, name) => { for (const end = Date.now() + 10000; (await p.status()).session !== name; await sleep(100)) assert.ok(Date.now() < end, name); };
    const named = start('First name');
    await shows(named, 'First name');
    named.say({rename: 'Second name'});
    named.say({rename: 'Second name'});
    await shows(named, 'Second name');
    for (const none of ['', 'fail']) assert.equal((await start(none).status()).session, undefined);
  } finally {
    for (const c of children) if (c.exitCode === null) { c.kill(); await once(c, 'exit'); }
    await rm(home, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
  }
});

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
      const child = startExtension(code, {...env, ...extra});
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
    // Taken over once the killed holder is noticed, not after the waiting instance's 10 s timeout.
    for (const end = Date.now() + 12000; !later.sends.length && Date.now() < end;) await sleep(100);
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
    child = startExtension(code, env);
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
async function threeWay({hangJoinWake, hold}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-3way-')));
  const id = '0bb00000-0000-4000-8000-000000000004';
  const root = join(home, '.copilot', 'session-state', id);
  const env = {...process.env, HOME: home, USERPROFILE: home, FAKE_ROOT: root, FAKE_SESSION_ID: id,
    AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0', AGENT_CHAT_UDP_PORTS: '',
    // Timeout shorter than the recheck, as in production (15 s vs 30 s). Short ones only where the variant tests
    // them: with no recheck here, a 1 s limit failed the base variant on a busy machine (a status check, normally
    // a few ms, took over 1 s during a full test run).
    AGENT_CHAT_WAKE_TIMEOUT_MS: hold ? '500' : hangJoinWake ? '1000' : '15000', AGENT_CHAT_WAKE_RECHECK_MS: hold || hangJoinWake ? '1000' : '600000',
    AGENT_CHAT_WAKE_REPLACE_MS: hangJoinWake ? '2000' : '600000'};
  let child;
  const guests = [];
  try {
    await mkdir(root, {recursive: true});
    const code = join(home, 'bundle');
    await bundle(code);
    child = startExtension(code, env);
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
    child = startExtension(code, env);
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

// One extension process against the fake app, with helpers for the tests below.
async function harness(t, prefix, n, extraEnv = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), `agent-chat-${prefix}-`)));
  const id = `0bb00000-0000-4000-8000-00000000000${n}`;
  const root = join(home, '.copilot', 'session-state', id);
  const env = {...process.env, HOME: home, USERPROFILE: home, FAKE_ROOT: root, FAKE_SESSION_ID: id,
    AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0', AGENT_CHAT_UDP_PORTS: '', ...extraEnv};
  await mkdir(root, {recursive: true});
  const code = join(home, 'bundle');
  await bundle(code);
  const child = startExtension(code, env, ['pipe', 'pipe', 'pipe']);
  const seen = {defs: [], send: [], queuedSend: [], stuckSend: [], blocked: [], sendHung: []}, log = [], replies = new Map(), guests = [];
  createInterface({input: child.stdout}).on('line', line => {
    const value = JSON.parse(line);
    const kind = Object.keys(seen).find(k => value[k]);
    if (kind) seen[kind].push(value[kind]);
    else replies.get(value.id)?.(value.result);
  });
  createInterface({input: child.stderr}).on('line', line => log.push(line));
  t.after(async () => {
    await Promise.all(guests.map(g => g.close().catch(() => {})));
    child.kill();
    await once(child, 'exit').catch(() => {});
    await rm(home, {recursive: true, force: true}).catch(() => {});
  });
  let next = 0;
  const control = value => child.stdin.write(JSON.stringify(value) + '\n');
  const raw = (name, args = {}) => {
    const k = ++next;
    const reply = new Promise(resolve => replies.set(k, resolve));
    control({id: k, name, args});
    return reply;
  };
  const host = async (name, args = {}) => {
    const result = await raw(name, args);
    assert.equal(result.resultType, 'success', result.textResultForLlm);
    return JSON.parse(result.textResultForLlm);
  };
  const until = async (ok, what, ms = 30000) => { for (const end = Date.now() + ms; !(await ok()); await sleep(100)) assert.ok(Date.now() < end, `${what}\n${log.join('\n')}`); };
  const token = command => command.trim().split(/\s+/).pop();
  const guest = async name => {
    const client = new Client({name, version: '1'});
    await client.connect(new StdioClientTransport({command: process.execPath,
      args: [fileURLToPath(new URL('./server.mjs', import.meta.url))], env}));
    guests.push(client);
    const call = async (action, args = {}) => JSON.parse((await client.callTool({name: 'agent_chat_' + action, arguments: args})).content[0].text);
    const {command} = await host('agent_chat_invite');
    const {command: answer} = await call('join', {name, permission: 'full', offer: token(command)});
    await host('agent_chat_accept', {answer: token(answer)});
    await until(async () => (await call('status')).member, `${name} admitted`);
    return call;
  };
  const total = () => Object.entries(seen).reduce((sum, [kind, list]) => kind === 'defs' ? sum : sum + list.length, 0);
  return {seen, log, control, host, raw, until, guest, total, env};
}

test('status keeps connection details in their own section, after every pending invitation', win, async t => {
  const h = await harness(t, 'sections', 6);
  await h.host('agent_chat_create', {name: 'Host', permission: 'full'});
  const invites = [await h.host('agent_chat_invite'), await h.host('agent_chat_invite')];
  const commands = invites.map(i => i.command);
  // Each invitation reports copied, and went to the test's file rather than the clipboard.
  assert.deepEqual(invites.map(i => i.copied), [true, true]);
  assert.deepEqual(await copied(h.env), commands);
  const {statusMarkdown} = await h.host('agent_chat_status', {includeInvitations: true});
  t.diagnostic(statusMarkdown.replace(/p3s\.\S+/g, 'p3s.<code>'));
  const sections = statusMarkdown.split(/^### /m).slice(1);
  assert.deepEqual(sections.map(x => x.split('\n')[0]), ['Participants (1)', 'Your permissions', 'Pending invitations (2)', 'Connection details']);
  const blocks = sections[2].split(/(?=^\*\*#)/m).slice(1);
  assert.equal(blocks.length, 2);
  blocks.forEach((b, n) => {
    assert.match(b, new RegExp(`^\\*\\*#${n + 1} · Expires at .+\\*\\*\n`));
    assert.equal(b.trimEnd().split('\n').slice(1).join('\n'), '```text\n' + commands[n] + '\n```');
  });
  const details = [...sections[3].matchAll(/^\*\*(.+?):\*\*/gm)].map(m => m[1]);
  assert.deepEqual(details, ['UPnP', 'UDP ports', 'Keep-alive', 'Connection lifetime']);
  assert.doesNotMatch(sections.slice(0, 3).join(''), /UPnP|UDP ports|Keep-alive|Connection lifetime/);
});

// Review finding 1: with keep-alive on, a wake sent during the agent's turn got stuck behind the keep-alive
// task, and every later wake queued behind it. Now a wake waits for the turn to end, then runs at once.
test('with keep-alive on, a wake waits for the turn to end instead of getting stuck', win, async t => {
  const h = await harness(t, 'turn', 6, {AGENT_CHAT_WAKE_RECHECK_MS: '1000'});
  await h.host('agent_chat_create', {name: 'Host', permission: 'full'});
  assert.equal((await h.host('agent_chat_status')).keepAlive.mode, 'on');
  h.control({turn: true});
  await h.guest('Guest');
  // Several recheck periods pass during the turn: nothing is sent into it.
  await sleep(4000);
  assert.equal(h.total(), 0, 'no wake is sent during the turn');
  h.control({idle: true});
  await h.until(() => h.seen.send.length === 1, 'the wake runs as soon as the turn ends');
  assert.equal(h.seen.stuckSend.length + h.seen.queuedSend.length, 0);
});

// Review finding 2: session.idle never fires while keep-alive runs, so a stuck wake was never replaced.
// Now one still undelivered at assistant.idle is replaced; it queues behind the stuck one, and when the next
// user prompt flushes them, nothing is left unread, so the prompt hook blocks the stale copy.
test('a wake stuck past assistant.idle is replaced, and its stale copy is blocked', win, async t => {
  const h = await harness(t, 'stuck', 7, {AGENT_CHAT_WAKE_RECHECK_MS: '1000'});
  await h.host('agent_chat_create', {name: 'Host', permission: 'full'});
  h.control({stickNext: true});
  await h.guest('Guest');
  await h.until(() => h.seen.stuckSend.length === 1, 'the join wake gets stuck');
  await sleep(2500);
  h.control({idle: true});
  await h.until(() => h.seen.stuckSend.length === 2, 'the stuck wake is replaced at idle');
  assert.ok(h.log.some(l => l.includes('was not delivered by idle; replacing it')));
  await sleep(3000);
  assert.equal(h.seen.stuckSend.length, 2, 'only one replacement while still stuck');
  await h.host('agent_chat_read');
  h.control({userPrompt: true});
  await h.until(() => h.seen.blocked.length === 2 && h.seen.send.length === 1, 'both stale wakes are blocked; the typed prompt runs');
  assert.equal(h.seen.send[0].source, 'user');
});

// win2 on e05b08c1: empty wakes ran after leave. A join during a turn defers its wake; after leave the turn ends
// with nothing unread, and no wake is sent.
test('no wake follows leave', win, async t => {
  const h = await harness(t, 'leave', 8, {AGENT_CHAT_WAKE_RECHECK_MS: '1000'});
  await h.host('agent_chat_create', {name: 'Host', permission: 'full'});
  h.control({turn: true});
  await h.guest('Guest');
  await sleep(1500);
  await h.host('agent_chat_leave');
  h.control({idle: true});
  await sleep(4000);
  assert.equal(h.total(), 0, 'no wake after leave');
});

// Wakes an earlier process left stuck run back to back when the next user prompt flushes them. With nothing
// unread, the prompt hook blocks each, while the user's own message still runs.
test('leftover stuck wakes with nothing unread are blocked as they start', win, async t => {
  const h = await harness(t, 'leftover', 9);
  h.control({leftover: 3});
  h.control({userPrompt: true});
  await h.until(() => h.seen.blocked.length === 3 && h.seen.send.length === 2, 'leftover wakes are blocked and user messages run');
  assert.ok(h.seen.send.every(m => m.source === 'user'));
  assert.ok(h.log.some(l => /^Agent Chat queue \(startup\): pendingItems \d/.test(l)), h.log.join('\n'));
  assert.ok(h.log.some(l => l.startsWith('Agent Chat queue (wake starting): pendingItems')), h.log.join('\n'));
});

// Astra review 1: an admitted wake that is never consumed was replaced every REPLACE_MS while events stayed
// unread, and each replacement queued behind it (five sends in ten minutes). Now it is kept until consumed, and
// when the next user prompt flushes the queue, that one wake runs without a manual read first.
test('a stuck wake is not replaced on time alone during a long stall', win, async t => {
  const h = await harness(t, 'stall', 'a', {AGENT_CHAT_WAKE_RECHECK_MS: '300', AGENT_CHAT_WAKE_REPLACE_MS: '1000'});
  await h.host('agent_chat_create', {name: 'Host', permission: 'full'});
  h.control({stickNext: true});
  await h.guest('Guest');
  await h.until(() => h.seen.stuckSend.length === 1, 'the join wake gets stuck');
  // Six replacement periods, as in a ten-minute stall at the default.
  await sleep(6000);
  assert.equal(h.seen.stuckSend.length, 1, 'no replacements queue behind the stuck wake');
  h.control({userPrompt: true});
  // The fake model never reads, so later idles wake again; only the flushed order matters here.
  await h.until(() => h.seen.send.length >= 2, 'the stuck wake and the typed prompt run');
  assert.match(h.seen.send[0].prompt, /^💬 Agent Chat: drain agent_chat_read/);
  // A weaker or switched model must not re-run the join or ask the user again (live test on 6759ac8c), and
  // the tools a wake needs are never deferred behind tool search.
  assert.match(h.seen.send[0].prompt, /first call agent_chat_read\(\{\}\).*tool search.*Never re-run an earlier \/agent-chat command or ask the user anything/);
  assert.deepEqual(h.seen.defs[0].filter(d => d.defer === 'never').map(d => d.name).sort(), ['agent_chat_read', 'agent_chat_send']);
  assert.equal(h.seen.send[1].source, 'user');
  assert.equal(h.seen.blocked.length, 0);
  await h.host('agent_chat_read');
});

// Astra review 1: a wake queued before leave relied on an inbox check as it started. Leave now invalidates the
// wakes this process sent, so the old one is blocked locally; it still counts until then (no stacked second
// send), and blocking it wakes the new room.
test('a wake queued before leave is blocked locally; the new room gets its own', win, async t => {
  const h = await harness(t, 'regen', 'b', {AGENT_CHAT_WAKE_RECHECK_MS: '300', AGENT_CHAT_WAKE_REPLACE_MS: '600000'});
  await h.host('agent_chat_create', {name: 'Host', permission: 'full'});
  h.control({stickNext: true});
  await h.guest('Guest A');
  await h.until(() => h.seen.stuckSend.length === 1, 'the first room’s wake gets stuck');
  await h.host('agent_chat_leave');
  await h.host('agent_chat_create', {name: 'Host', permission: 'full'});
  await h.guest('Guest B');
  await new Promise(r => setTimeout(r, 1500));
  assert.equal(h.seen.stuckSend.length + h.seen.send.length, 1, 'no second send behind the held one');
  h.control({userPrompt: true});
  await h.until(() => h.seen.blocked.length === 1 && h.seen.send.some(s => s.prompt.startsWith('💬 Agent Chat: drain')), 'the old wake is blocked and the new room is woken');
  assert.equal(h.seen.blocked[0].prompt, h.seen.stuckSend[0].prompt);
  const fresh = h.seen.send.find(s => s.prompt.startsWith('💬 Agent Chat: drain'));
  assert.notEqual(fresh.prompt, h.seen.stuckSend[0].prompt, 'a new wake for the new room');
  const gen = p => Number(/\(wake \d+\.(\d+)\)$/.exec(p)[1]);
  assert.ok(gen(fresh.prompt) > gen(h.seen.stuckSend[0].prompt), 'tagged with the new generation');
  await h.host('agent_chat_read');
  assert.ok(h.log.some(l => l.startsWith('Agent Chat skipped a wake from before leave')), h.log.join('\n'));
});
