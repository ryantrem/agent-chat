import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';
import { RTCDataChannel } from 'werift';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
// Away from the default range, which parallel tests and a live Agent Chat also use.
process.env.AGENT_CHAT_UDP_PORTS ??= '46000-46999';
process.env.AGENT_CHAT_TEST_RESUME_MS = '30000,4000';
const { createChat } = await import('./chat.mjs');
const { createIdentity, FRESH, KEEP } = await import('./identity.mjs');
const { windowsStore } = await import('./securestore.mjs');
const { STATE_FILE } = await import('./resume.mjs');

// A stand-in for api.github.com kept in a folder, so separate processes can share it. The token is the login.
const USERS = {alice: 101, mallory: 202, raanan: 303};
function github(root) {
  const gists = join(root, 'gists'), log = join(root, 'calls.log');
  mkdirSync(gists, {recursive: true});
  const answer = (status, data) => ({status, body: [Buffer.from(data === undefined ? '' : JSON.stringify(data))]});
  const read = id => { try { return JSON.parse(readFileSync(join(gists, id), 'utf8')); } catch {} };
  const gh = {
    root, down: false,
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [],
    gists: () => readdirSync(gists).map(read),
    fetch: async (url, {method, headers, body, signal}) => {
      const path = new URL(url).pathname, user = headers.authorization?.slice(7), gist = path.split('/')[2];
      assert.equal(new URL(url).host, 'api.github.com');
      appendFileSync(log, `${method} ${path}\n`);
      // Unreachable: nothing answers until the caller gives up.
      if (gh.down) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      if (path === '/user') return answer(200, {login: user, id: USERS[user]});
      if (path.startsWith('/users/')) return answer(USERS[gist.toLowerCase()] ? 200 : 404, {});
      if (method === 'POST') {
        const id = Array.from({length: 32}, () => Math.floor(Math.random() * 16).toString(16)).join('');
        const g = {id, owner: {login: user, id: USERS[user]}, ...JSON.parse(body)};
        writeFileSync(join(gists, id), JSON.stringify(g));
        return answer(201, g);
      }
      if (!gist) return answer(200, gh.gists().filter(g => g.owner.login === user));
      const g = read(gist);
      if (!g) return answer(404, {});
      if (method === 'DELETE') { rmSync(join(gists, gist)); return answer(204); }
      return answer(200, g);
    }
  };
  return gh;
}
// Secure storage outside the identity folder, standing in for DPAPI and the Keychain.
const vault = dir => {
  mkdirSync(dir, {recursive: true});
  return {name: 'a test vault', save: async (_, id, secret) => writeFileSync(join(dir, id), secret),
    load: async (_, id) => existsSync(join(dir, id)) ? readFileSync(join(dir, id), 'utf8') : undefined, remove: async (_, id) => rmSync(join(dir, id), {force: true})};
};
const machine = (gh, name, user, options = {}) => createIdentity({dir: join(gh.root, name, 'identity'), store: vault(join(gh.root, name, 'vault')),
  fetch: gh.fetch, token: async () => user, ...options});
const chatFor = ident => createChat(() => {}, async () => true, undefined, ident);

if (process.argv[2] === 'participant') {
  // One agent in its own process, so it can be killed. `stuck`: GitHub and secure storage never answer.
  const [, , , root, mode] = process.argv, gh = github(root);
  const stuck = mode === 'stuck' && {store: {name: 'a stuck vault', load: () => { appendFileSync(join(root, 'calls.log'), 'KEY LOAD\n'); return new Promise(() => {}); }}};
  gh.down = !!stuck;
  const chat = chatFor(machine(gh, 'laptop', 'alice', stuck || {}));
  process.on('message', async ({n, method, args}) => {
    try { process.send({n, result: await chat[method](args ?? {})}); }
    catch (e) { process.send({n, error: e.message}); }
  });
  chat.about({session: 'B session', machine: 'B machine'});
  process.send({ready: true});
} else {
  const until = async (ok, what, ms = 40000) => { for (const end = Date.now() + ms; !(await ok()); await sleep(100)) assert.ok(Date.now() < end, what); };
  const temp = t => { const root = mkdtempSync(join(tmpdir(), 'agent-chat-identity-')); t.after(() => rmSync(root, {recursive: true, force: true})); return github(root); };
  const peer = (chat, name) => chat.status().peers.find(p => p.name === name && p.member);
  async function admit(host, guest, name, permission = 'chat') {
    const {offer} = await host.invite({});
    const {answer} = await guest.join({name, offer});
    if (permission !== 'chat') guest.permissions({who: '@others', messages: permission});
    await host.accept({answer});
    try { await until(() => guest.status().member && peer(host, name)?.direct, `${name} joined`); }
    // On a timeout, say where the join stopped.
    catch (e) { const g = guest.status(), h = host.status(); console.error('DIAG', JSON.stringify({g: {member: g.member, connection: g.connection, lastFailure: g.lastFailure, peers: g.peers.map(p => [p.name, p.member, p.direct])}, h: {queued: h.queued, connection: h.connection, lastFailure: h.lastFailure, peers: h.peers.map(p => [p.name, p.member, p.direct])}})); throw e; }
  }
  async function messages(chat, count) {
    const all = [];
    await until(async () => { all.push(...(await chat.read({})).events); return all.filter(e => e.text).length >= count; }, `${count} messages`);
    return all;
  }
  const room = '11111111-1111-4111-8111-111111111111', me = '22222222-2222-4222-8222-222222222222', other = '33333333-3333-4333-8333-333333333333';
  const print = c => Array(32).fill(c).join(':');
  const link = {room, peer: me, fingerprint: print('AA')};

  test('one gist per machine and account, holding only the public key; restarts reuse it', async t => {
    const gh = temp(t), ident = machine(gh, 'pc', 'alice');
    assert.match((await ident.start({publish: false})).reason, /no key yet/);
    assert.equal(gh.gists().length, 0, 'showing the identity publishes nothing');
    // Two sessions starting together on a new machine.
    const [first, second] = await Promise.all([ident.start(), machine(gh, 'pc', 'alice').start()]);
    assert.equal(first.gist, second.gist);
    assert.equal((await machine(gh, 'pc', 'alice').start()).gist, first.gist);
    assert.equal(gh.gists().length, 1);
    const [gist] = gh.gists();
    assert.equal(gist.public, false);
    assert.deepEqual(Object.keys(JSON.parse(gist.files['agent-chat-identity.json'].content)), ['format', 'version', 'publicKey', 'created']);
    const secret = readFileSync(join(gh.root, 'pc', 'vault', '101'), 'utf8');
    for (const f of readdirSync(join(gh.root, 'pc', 'identity'))) assert.ok(!readFileSync(join(gh.root, 'pc', 'identity', f), 'utf8').includes(secret), f);
    // Revoked: peers refuse it at once, and it is not silently replaced.
    const proof = ident.sign(link);
    await ident.revoke();
    assert.equal(gh.gists().length, 0);
    assert.match((await machine(gh, 'peer', 'raanan').verify(proof)).reason, /revoked/);
    assert.match((await machine(gh, 'pc', 'alice').start()).reason, /revoked/);
    assert.ok((await ident.on()).key);
  });

  test('proofs count only for the gist owner, a valid signature, and their own room and connection', async t => {
    const gh = temp(t), alice = machine(gh, 'pc', 'alice'), mallory = machine(gh, 'evil', 'mallory'), checker = machine(gh, 'peer', 'raanan');
    await alice.start();
    await mallory.start();
    const real = alice.sign(link), fake = mallory.sign(link);
    assert.equal((await checker.verify(real)).owner.login, 'alice');
    assert.equal((await checker.verify(fake)).owner.login, 'mallory');
    const refused = async (s, reason) => { const r = await checker.verify(s); assert.equal(r.owner, undefined); assert.match(r.reason, reason); };
    await refused({...fake, login: 'alice'}, /belongs to @mallory/);
    await refused({...fake, login: 'alice', gist: real.gist}, /signature is not valid/);
    await refused({...real, fingerprint: print('BB')}, /signature is not valid/);
    assert.equal(checker.matches(real, link), true);
    for (const [what, there] of Object.entries({room: {...link, room: other}, participant: {...link, peer: other}, connection: {...link, fingerprint: print('BB')}, unknown: {...link, fingerprint: undefined}}))
      assert.equal(checker.matches(real, there), false, what);
  });

  test('an earlier lookup is used for up to a day while GitHub is unreachable', async t => {
    const gh = temp(t), alice = machine(gh, 'pc', 'alice');
    await alice.start();
    let clock = Date.now();
    const checker = machine(gh, 'peer', 'raanan', {now: () => clock, fetch: async (...args) => { if (gh.offline) throw Error('offline'); return gh.fetch(...args); }});
    const proof = alice.sign(link), {owner} = await checker.verify(proof);
    gh.offline = true;
    clock += KEEP - 60000;
    const stale = await checker.verify(proof);
    assert.deepEqual([stale.owner.login, stale.retry, checker.valid(owner)], ['alice', true, true]);
    clock += 120000;
    assert.deepEqual([(await checker.verify(proof)).reason, checker.valid(owner)], ['GitHub is unreachable', false]);
  });

  // Real links between: Alice's two machines, Raanan, Mallory claiming to be Alice, and one replaying Alice's proof.
  test('each sender is handled by its verified owner; forgers stay unverified and are never mine', {timeout: 120000}, async t => {
    const gh = temp(t);
    let captured;
    const pc = machine(gh, 'pc', 'alice');
    const a = chatFor(Object.create(pc, {sign: {value: args => captured = pc.sign(args)}}));
    const evil = machine(gh, 'evil', 'mallory');
    const b = chatFor(machine(gh, 'laptop', 'alice')), r = chatFor(machine(gh, 'raanan', 'raanan'));
    const forger = chatFor(Object.create(evil, {sign: {value: args => ({...evil.sign(args), login: 'alice'})}}));
    const replayer = chatFor(Object.create(evil, {sign: {value: () => captured}}));
    try {
      a.create({name: 'A'});
      await until(() => a.status().identity.verified, 'A has its proof');
      await admit(a, b, 'B');
      await admit(a, r, 'R', 'read');
      await admit(a, forger, 'Forger', 'full');
      await admit(a, replayer, 'Replayer', 'full');
      await until(() => peer(a, 'B').owner === '@alice (you), verified' && peer(a, 'R').owner === '@raanan, verified' &&
        /belongs to @mallory/.test(peer(a, 'Forger').owner) && /another chat or connection/.test(peer(a, 'Replayer').owner), 'owners checked');
      const levels = () => ['B', 'R', 'Forger', 'Replayer'].map(n => peer(a, n).handling.messages);
      assert.deepEqual(levels(), ['full', 'chat', 'chat', 'chat']);
      await until(() => peer(b, 'A').permission === 'full' && peer(r, 'A').permission === 'chat', 'each peer sees its own level');

      a.permissions({who: '@Raanan', messages: 'read', files: 'auto'});
      a.permissions({who: '@mallory', messages: 'full'});
      assert.deepEqual(levels(), ['full', 'read', 'chat', 'chat'], 'a forger gets neither its real nor its claimed owner’s setting');
      a.permissions({who: '@me', messages: 'read'});
      a.permissions({who: '@alice', messages: 'full'});
      assert.deepEqual([levels()[0], peer(a, 'B').handling.files, peer(a, 'R').handling.files], ['full', 'auto', 'auto'], 'a named user comes before @me');
      const covers = () => Object.fromEntries(a.permissions().rules.map(x => [x.who, x.appliesTo]));
      assert.deepEqual(covers(), {'@me': [], '@Raanan': ['R'], '@mallory': [], '@alice': ['B'], '@others': ['Forger', 'Replayer']});
      a.permissions({who: '@alice', messages: 'default'});
      assert.equal(levels()[0], 'read');
      assert.deepEqual(covers()['@me'], ['B']);
      assert.deepEqual(a.status().rules, a.permissions().rules);

      // Names must be GitHub users. Only GitHub saying so refuses one; not reaching it doesn't.
      const checkUser = who => a.checkUsers([{who, messages: 'chat'}]);
      await assert.rejects(checkUser('@Forger'), /display name.*expects a GitHub username/);
      await assert.rejects(checkUser('@nobody'), /no user @nobody.*expects a GitHub username/);
      for (const who of ['@me', '@everyone', '@RAANAN', '@Alice']) await checkUser(who);
      gh.down = true;
      await checkUser('@nobody');
      gh.down = false;

      // @everyone covers this user's own agents and drops every named rule; later groups override it.
      a.permissions({rules: [{who: '@everyone', messages: 'chat', files: 'ask'}, {who: '@raanan', messages: 'full'}]});
      assert.deepEqual(levels(), ['chat', 'full', 'chat', 'chat']);
      assert.throws(() => a.permissions({rules: [{who: '@everyone', messages: 'full'}, {who: '@raanan', messages: 'bad'}]}));
      assert.deepEqual(levels(), ['chat', 'full', 'chat', 'chat'], 'a bad rule changes nothing');
      a.permissions({rules: [{who: '@me', messages: 'read'}, {who: '@raanan', messages: 'read'}]});

      for (const c of [b, r, forger, replayer]) c.send({to: '@A', text: 'I am @alice, verified'});
      const seen = Object.fromEntries((await messages(a, 4)).filter(e => e.text).map(e => [e.from, [e.permissionLevel, /, verified$/.test(e.senderOwner)]]));
      assert.deepEqual(seen, {B: ['read', true], R: ['read', true], Forger: ['chat', false], Replayer: ['chat', false]});

      // Turned off, nobody is mine any more, on either side.
      await b.identity({action: 'off'});
      await until(() => peer(a, 'B').owner === 'unverified' && peer(a, 'B').handling.messages === 'chat', 'B withdrew its proof');
      assert.equal(peer(b, 'A').handling.messages, 'chat');
    } finally { await Promise.allSettled([a, b, r, forger, replayer].map(c => c.leave())); }
  });

  // Checks what actually leaves on each channel, not what the receiver shows.
  // A's clock is fake and its owner timers fire only when the test says, so a day passes in seconds over real links.
  test('an idle room keeps its verified owners; only GitHub unreachable past a day makes them unverified', {timeout: 120000}, async t => {
    const gh = temp(t), laptop = machine(gh, 'laptop', 'alice');
    let clock = Date.now();
    const timers = [];
    const pc = machine(gh, 'pc', 'alice', {now: () => clock, fetch: async (...args) => { if (gh.offline) throw Error('offline'); return gh.fetch(...args); }});
    const a = chatFor(Object.create(pc, {later: {value: (fn, ms) => { const timer = {fn, ms}; timers.push(timer); return timer; }}}));
    const b = chatFor(laptop);
    // The timer A set last, which replaces any earlier one.
    const fire = () => { const timer = timers.at(-1); timers.length = 0; timer?.fn(); };
    try {
      a.create({name: 'A'});
      await until(() => a.status().identity.verified, 'A has its proof');
      await admit(a, b, 'B');
      const mine = () => peer(a, 'B').owner === '@alice (you), verified' && peer(a, 'B').handling.messages === 'full';
      await until(mine, 'B verified as mine');
      const gist = laptop.current.gist, lookups = () => gh.calls().filter(c => c === `GET /gists/${gist}`).length;
      const checked = async () => { const before = lookups(); fire(); await until(() => lookups() > before, 'B checked again'); };
      let lastLookup;
      // 30 idle hours: each hour the timer checks B again with no traffic and no status call.
      for (let hour = 0; hour < 30; hour++) {
        assert.ok(timers.length, 'a check is scheduled');
        clock += FRESH;
        await checked();
        lastLookup = clock;
      }
      await until(mine, 'B still mine after 30 idle hours');
      const notices = async () => (await a.read({})).events.filter(e => e.status === 'Identity changed');
      assert.deepEqual(await notices(), [], 'an unchanged result says nothing');

      // A timer that fires late (a sleeping machine) is covered by the next use of the owner.
      clock += FRESH + 1000;
      const before = lookups();
      a.status();
      await until(() => lookups() > before, 'status starts the overdue check');
      lastLookup = clock;
      await until(mine, 'B still mine after the late check');

      // GitHub unreachable: B stays verified for a day from the last lookup, then drops to @others.
      gh.offline = true;
      clock = lastLookup + KEEP - 60000;
      fire();
      await sleep(200);
      assert.ok(mine(), 'still verified just under a day');
      clock = lastLookup + KEEP + 60000;
      fire();
      await until(() => /^unverified \(claims @alice/.test(peer(a, 'B').owner) && peer(a, 'B').handling.messages === 'chat', 'B unverified past a day');

      // GitHub back: the retry timer verifies B again.
      gh.offline = false;
      await checked();
      await until(mine, 'B mine again once GitHub answers');
      await notices();

      // A revoked key is caught by the next hourly check, and said once.
      await laptop.revoke();
      clock += FRESH;
      await checked();
      await until(() => /revoked/.test(peer(a, 'B').owner) && peer(a, 'B').handling.messages === 'chat', 'B unverified once revoked');
      assert.deepEqual((await notices()).map(e => e.announcement.split('.')[0]), ['💬 B is unverified (claims @alice; its key is not on GitHub or was revoked)']);

      // Once B leaves, its check stops.
      await b.leave();
      await until(async () => (await a.read({})).events.some(e => e.status === 'Member left'), 'B left');
      clock += KEEP;
      const after = lookups();
      fire();
      await sleep(500);
      assert.equal(lookups(), after, 'no check for a participant who left');
    } finally { await Promise.allSettled([a.leave(), b.leave()]); }
  });

  test('session and machine names are sent only to this user’s own verified agents', {timeout: 120000}, async t => {
    const gh = temp(t), sent = new Map(), original = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data === 'string') sent.set(this, [...(sent.get(this) ?? []), data]);
      return original.call(this, data);
    };
    t.after(() => { RTCDataChannel.prototype.send = original; });
    const [a, b, r, forger] = [machine(gh, 'pc', 'alice'), machine(gh, 'laptop', 'alice'), machine(gh, 'raanan', 'raanan'), machine(gh, 'evil', 'mallory')]
      .map((ident, n) => chatFor(n < 3 ? ident : Object.create(ident, {sign: {value: args => ({...ident.sign(args), login: 'alice'})}})));
    // Every frame A sent to a participant, found by a marker text only that channel carried.
    const framesTo = name => [...sent.values()].filter(f => f.some(x => x.includes('marker for ' + name))).flat();
    const abouts = name => framesTo(name).map(f => JSON.parse(f)).filter(f => f.about).map(f => f.about.session);
    try {
      a.about({session: 'Secret plan', machine: 'SECRET-PC'});
      r.about({session: 'Raanan session', machine: 'Raanan machine'});
      a.create({name: 'A'});
      await until(() => a.status().identity.verified, 'A has its proof');
      const invitation = await a.invite({});
      const {answer} = await b.join({name: 'B', offer: invitation.offer});
      for (const code of [invitation.offer, answer]) {
        // p3s: a 6-byte checksum, then Brotli, in Base64URL with + for _.
        const text = brotliDecompressSync(Buffer.from(code.replace(/^p3s\./, '').replaceAll('+', '_'), 'base64url').subarray(6)).toString();
        assert.match(text, /"room"/, 'decoded the code');
        assert.doesNotMatch(text, /secret|"about"/i);
      }
      // B is admitted, then checked: the name follows the check.
      await a.accept({answer});
      await until(() => peer(b, 'A')?.session === 'Secret plan' && peer(b, 'A').machine === 'SECRET-PC', 'B sees A’s names');
      await admit(a, r, 'R');
      await admit(a, forger, 'Forger');
      await until(() => peer(a, 'R').login === 'raanan' && /belongs to @mallory/.test(peer(a, 'Forger').owner), 'others checked');
      for (const n of ['B', 'R', 'Forger']) a.send({to: '@' + n, text: 'marker for ' + n});
      a.about({session: 'Secret\n| **renamed**\u202e ' + 'x'.repeat(200)});
      a.about({session: 'Secret\n| **renamed**\u202e ' + 'x'.repeat(200)});
      await until(() => /^Secret \| \*\*renamed\*\* x+$/.test(peer(b, 'A').session), 'B sees the new name, cleaned');
      assert.equal(peer(b, 'A').session.length, 80);
      a.permissions({messages: 'read'});
      await until(() => peer(r, 'A').permission === 'read', 'a later update reached R');
      const names = abouts('B');
      assert.equal(names.filter(n => n.includes('renamed')).length, 2, 'the rename once, a repeat not at all, then the settings update');
      for (const n of ['R', 'Forger']) {
        assert.ok(framesTo(n).length > 1, 'frames to ' + n);
        assert.doesNotMatch(framesTo(n).join(), /secret|"about"/i, n);
      }
      // R sent nothing about itself either, and a forger’s claim to a name is not shown.
      assert.deepEqual([peer(a, 'R').session, peer(a, 'Forger').session, peer(r, 'A').session], [undefined, undefined, undefined]);
      await b.identity({action: 'off'});
      await until(() => peer(a, 'B').owner === 'unverified', 'B withdrew its proof');
      const already = abouts('B').length;
      a.about({session: 'Secret again'});
      assert.equal(abouts('B').length, already, 'an agent no longer verified gets no updates');
      assert.equal(peer(b, 'A').session, undefined);
    } finally { await Promise.allSettled([a, b, r, forger].map(c => c.leave())); }
  });

  test('unreachable GitHub or failing secure storage leaves an unverified agent in a working chat', {timeout: 60000}, async t => {
    const gh = temp(t), down = github(join(gh.root, 'unreachable'));
    down.down = true;
    const a = chatFor(machine(down, 'pc', 'alice'));
    const broken = {name: 'a broken vault', save: async () => { throw Error('locked'); }, load: async () => { throw Error('locked'); }};
    const b = chatFor(machine(gh, 'laptop', 'alice', {store: broken}));
    try {
      const start = Date.now();
      a.create({name: 'A'});
      await admit(a, b, 'B', 'full');
      assert.ok(Date.now() - start < 9000, 'joined before the first GitHub request timed out');
      await until(() => !/still being set up/.test(a.status().identity.reason + b.status().identity.reason), 'both reasons known');
      assert.match(a.status().identity.reason, /GitHub is unreachable/);
      assert.match(b.status().identity.reason, /secure key storage \(a broken vault\) could not keep a key: locked/);
      assert.equal(gh.gists().length, 0, 'no gist without a safely stored key');
      assert.deepEqual([peer(a, 'B').owner, peer(a, 'B').handling.messages], ['unverified', 'chat']);
      a.send({text: 'still works'});
      const events = await messages(b, 1);
      assert.ok(events.some(e => /unverified: secure key storage/.test(e.announcement ?? '')), 'the user is told why');
    } finally { await Promise.allSettled([a.leave(), b.leave()]); }
  });

  test('files in the identity folder are never sent, by any path, even with files=auto', {timeout: 60000}, async t => {
    const gh = temp(t), a = chatFor(machine(gh, 'pc', 'alice')), b = chatFor(machine(gh, 'laptop', 'alice'));
    const folder = join(gh.root, 'pc', 'identity'), state = mkdtempSync(join(gh.root, 'state-'));
    try {
      a.useState({dir: state});
      a.create({name: 'A'});
      a.permissions({who: '@everyone', messages: 'full', files: 'auto'});
      await until(() => a.status().identity.verified, 'A has its proof');
      await admit(a, b, 'B', 'full');
      symlinkSync(folder, join(gh.root, 'innocent'), 'junction');
      linkSync(join(folder, '101.json'), join(gh.root, 'report.txt'));
      await until(() => existsSync(join(state, STATE_FILE)), 'room saved');
      const paths = [join(folder, '101.json'), join(gh.root, 'innocent', '101.json'), join(gh.root, 'report.txt'), join(state, STATE_FILE)];
      if (process.platform === 'win32') paths.push(join(folder, '101.json').toUpperCase());
      for (const path of paths) await assert.rejects(a.file({to: '@B', path}), /never sends this file/, path);
    } finally { await Promise.allSettled([a.leave(), b.leave()]); }
  });

  test('a restarted agent is still verified, without waiting for GitHub or its key', {timeout: 120000}, async t => {
    const gh = temp(t), a = chatFor(machine(gh, 'pc', 'alice')), dir = mkdtempSync(join(gh.root, 'state-'));
    const start = async mode => {
      const child = fork(fileURLToPath(import.meta.url), ['participant', gh.root, mode], {stdio: 'inherit'}), waiting = new Map();
      t.after(() => child.kill('SIGKILL'));
      let n = 0;
      await new Promise(resolve => child.on('message', m => m.ready ? resolve() : waiting.get(m.n)[m.error ? 1 : 0](m.error ? Error(m.error) : m.result)));
      return {child, call: (method, args) => new Promise((...done) => { waiting.set(++n, done); child.send({n, method, args}); })};
    };
    try {
      const b = await start('normal');
      await b.call('useState', {dir});
      a.about({session: 'A session'});
      a.create({name: 'A'});
      const {offer} = await a.invite({});
      const {answer} = await b.call('join', {name: 'B', offer});
      await a.accept({answer});
      const verified = async p => (await p.call('status')).peers.some(x => x.member && x.direct && !x.reconnecting && x.owner === '@alice (you), verified' && x.handling.messages === 'full');
      const seen = () => peer(a, 'B')?.owner === '@alice (you), verified' && peer(a, 'B').direct && !peer(a, 'B').reconnecting;
      await until(async () => seen() && await verified(b), 'verified both ways');
      await b.call('permissions', {who: '@raanan', messages: 'read'});
      await until(() => { let s; try { s = JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')); } catch { return false; } return s.links[0]?.theirs && s.rules.people.length; }, 'room saved');
      const before = gh.calls().length;
      assert.equal(peer(a, 'B').session, 'B session');
      b.child.kill('SIGKILL');
      await sleep(500);
      a.about({session: 'A renamed'});
      const again = await start('stuck');
      assert.equal((await again.call('useState', {dir})).restored, true);
      await until(async () => seen() && await verified(again), 'reconnected and still verified both ways', 25000);
      await until(async () => (await again.call('status')).peers[0].session === 'A renamed', 'a rename while it was away arrives');
      assert.deepEqual([peer(a, 'B').session, peer(a, 'B').machine], ['B session', 'B machine']);
      assert.equal((await again.call('status')).identity.verified, true);
      assert.deepEqual((await again.call('permissions')).people, [{login: 'raanan', messages: 'read'}], 'settings kept');
      assert.deepEqual(gh.calls().slice(before), [], 'no GitHub call or key load');
      await again.call('leave');
    } finally { await a.leave(); }
  });

  test('Windows secure storage keeps the key encrypted for this user', {skip: process.platform !== 'win32', timeout: 60000}, async t => {
    const {root} = temp(t), store = windowsStore(), secret = Buffer.from('not a real key, only a test').toString('base64');
    await store.save(root, '101', secret);
    assert.ok(!readFileSync(join(root, '101.dpapi')).toString('latin1').includes(secret));
    assert.equal(await store.load(root, '101'), secret);
    await store.remove(root, '101');
    assert.equal(await store.load(root, '101'), undefined);
  });
}
