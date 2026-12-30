import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { heard } from './testnet.mjs';

process.env.AGENT_CHAT_LAN_ONLY = '1';
process.env.AGENT_CHAT_UPNP = '0';
process.env.AGENT_CHAT_UDP_PORTS = '43600-43663';
// 30 s to resume; rebuild after the production delay once werift reports a link disconnected.
// A participant process may be given a different window (see participant).
process.env.AGENT_CHAT_TEST_RESUME_MS = process.env.AGENT_CHAT_CHILD_RESUME_MS ?? '30000,4000';
const { createChat } = await import('./chat.mjs');
const { RTCDataChannel } = await import('werift');
const { STATE_FILE } = await import('./resume.mjs');

// Child mode: one participant in its own process, driven over IPC, so it can be killed like Copilot does.
if (process.argv[2] === 'participant') {
  const chat = createChat(() => {}, async () => true);
  // Killed within milliseconds of reconnecting, before anything after the resume can be agreed or saved.
  if (process.argv[3] === 'die-on-resume') setInterval(() => {
    if (chat.status().peers.some(p => p.direct && !p.reconnecting)) process.kill(process.pid, 'SIGKILL');
  }, 1);
  process.on('message', async ({n, method, args}) => {
    try { process.send({n, result: await chat[method](args ?? {})}); }
    catch (e) { process.send({n, error: e.message}); }
  });
  process.send({ready: true});
} else {
  const until = async (ok, what, ms = 60000) => { for (const end = Date.now() + ms; !(await ok()); await sleep(200)) assert.ok(Date.now() < end, what); };
  function participant(mode, resumeMs) {
    const child = fork(fileURLToPath(import.meta.url), ['participant', ...(mode ? [mode] : [])],
      {stdio: 'inherit', env: {...process.env, ...(resumeMs && {AGENT_CHAT_CHILD_RESUME_MS: resumeMs})}});
    const waiting = new Map();
    let n = 0;
    const ready = new Promise(resolve => child.on('message', m => {
      if (m.ready) return resolve();
      const w = waiting.get(m.n);
      waiting.delete(m.n);
      if (m.error) w?.reject(Error(m.error)); else w?.resolve(m.result);
    }));
    const call = (method, args) => new Promise((resolve, reject) => {
      waiting.set(++n, {resolve, reject});
      child.send({n, method, args});
    });
    return {child, ready, call};
  }
  const texts = events => events.filter(e => typeof e.text === 'string').map(e => e.text);
  const drain = async read => { const all = []; for (let r; !r || r.remaining; ) { r = await read(); all.push(...r.events); if (!r.events.length) break; } return all; };

  // Copilot restarts an extension by killing its process and all it started, while the chat goes on (for
  // example an hourly managed-settings refresh). The room must survive: the restarted process rejoins from the
  // session directory with the same identity and links, with no invitation, departure or lost-room notice.
  test('a participant killed and restarted from its session directory rejoins its room', {timeout: 180000}, async () => {
    const dirs = [0, 1, 2].map(() => mkdtempSync(join(tmpdir(), 'agent-chat-restart-')));
    const a = createChat(() => {}, async () => true), c = createChat(() => {}, async () => true);
    let b = participant(), b2;
    try {
      await b.ready;
      a.useState({dir: dirs[0]});
      c.useState({dir: dirs[2]});
      await b.call('useState', {dir: dirs[1]});
      await a.create({name: 'A'});
      const admit = async (join, name) => {
        const {offer} = await a.invite({});
        const {answer} = await join({name, offer});
        await a.accept({answer});
      };
      // B changed its settings for others; they must survive its restart.
      await admit(async args => {
        const r = await b.call('join', args);
        await b.call('permissions', {who: '@others', messages: 'full', files: 'auto'});
        return r;
      }, 'B');
      await until(async () => (await b.call('status')).member, 'B joined');
      await admit(args => c.join(args), 'C');
      await until(() => c.status().member && c.status().peers.filter(p => p.member && p.direct).length === 2, 'C joined');
      // Both of B's links have agreed resume identities.
      let saved;
      await until(async () => {
        try { saved = JSON.parse(readFileSync(join(dirs[1], STATE_FILE), 'utf8')).links; } catch { return false; }
        return saved.filter(l => l.theirs && l.mine).length === 2;
      }, 'B saved its resume identities', 60000).catch(async e => {
        // Which link lacks which identity, and how B sees its links, if this ever times out again.
        const peers = (await b.call('status')).peers.map(p => ({name: p.name, member: p.member, direct: p.direct, reconnecting: p.reconnecting}));
        e.message += ` ${JSON.stringify({saved: saved?.map(l => ({name: l.name, mine: !!l.mine, theirs: !!l.theirs})), peers})}`;
        throw e;
      });
      await drain(() => a.read({}));
      await drain(() => c.read({}));

      c.send({to: '@B', text: 'unread before the restart'});
      await sleep(500);
      b.child.kill('SIGKILL');
      a.send({to: '@everyone', text: 'sent while B was down'});
      await sleep(1000);
      b2 = participant();
      await b2.ready;
      const restarted = Date.now();
      const restored = await b2.call('useState', {dir: dirs[1]});
      assert.equal(restored.restored, true);
      assert.deepEqual(restored.reconnecting.sort(), ['A', 'C']);
      const back = s => s.peers.filter(p => p.member && p.direct && !p.reconnecting).map(p => p.name).sort();
      await until(async () => back(await b2.call('status')).join() === 'A,C', 'B reconnected to A and C');
      await until(() => back(a.status()).join() === 'B,C' && back(c.status()).join() === 'A,B', 'A and C see B again');
      // About 6 s for werift to see the old link disconnect, 4 s to give it up, then the resume. Their old
      // connections must not take B's new checks on the same ports as signs of life (that took 40-85 s).
      console.error('reconnected in', Date.now() - restarted, 'ms');
      assert.ok(Date.now() - restarted < 20000, `reconnected in ${Date.now() - restarted} ms`);

      const received = texts(await drain(() => b2.call('read')));
      assert.deepEqual(received.sort(), ['sent while B was down', 'unread before the restart'], 'each message once');
      await b2.call('send', {to: '@everyone', text: 'B is back'});
      await until(() => a.status().unread && c.status().unread, 'B’s message arrives');
      const aEvents = await drain(() => a.read({})), cEvents = await drain(() => c.read({}));
      assert.deepEqual(texts(aEvents), ['B is back']);
      assert.deepEqual(texts(cEvents), ['sent while B was down', 'B is back']);
      for (const e of [...aEvents, ...cEvents]) assert.ok(!/left|lost|failed/i.test(`${e.status} ${e.announcement}`), JSON.stringify(e));
      assert.equal((await b2.call('status')).room, a.status().room);
      assert.deepEqual([(await b2.call('status')).fileMode, (await b2.call('status')).permission], ['auto', 'full'], 'settings kept');
      assert.equal(a.status().peers.find(p => p.name === 'B').fileMode, 'auto', 'A still sees B’s setting');

      await b2.call('leave');
      assert.equal(existsSync(join(dirs[1], STATE_FILE)), false, 'leave removes the saved room');
      await until(async () => (await drain(() => a.read({}))).some(e => e.announcement === '💬 B left the chat'), 'A sees B leave');
    } finally {
      b.child.kill('SIGKILL');
      b2?.child.kill('SIGKILL');
      await Promise.allSettled([a.leave(), c.leave()]);
      for (const dir of dirs) rmSync(dir, {recursive: true, force: true});
    }
  });

  // The restarted inviter (the controlling side) sends its resume checks to the guest's port, on the same
  // addresses as the guest's old connection. That old connection must not take them as signs of life, or it is
  // given up only after 40-85 s instead of about 10 s.
  test('a restarted inviter is reconnected within seconds', {timeout: 120000}, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-chat-restart-'));
    const g = createChat(() => {}, async () => true);
    let h = participant(), h2;
    try {
      await h.ready;
      await h.call('useState', {dir});
      await h.call('create', {name: 'Host'});
      const {offer} = await h.call('invite');
      const {answer} = await g.join({name: 'Guest', offer});
      await h.call('accept', {answer});
      await until(() => g.status().member, 'Guest joined');
      await until(() => { try { return JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')).links[0]?.theirs; } catch { return false; } }, 'tickets agreed');
      h.child.kill('SIGKILL');
      await sleep(1000);
      h2 = participant();
      await h2.ready;
      const restarted = Date.now();
      assert.equal((await h2.call('useState', {dir})).restored, true);
      await until(() => g.status().peers.some(p => p.name === 'Host' && p.direct && !p.reconnecting) &&
        !g.status().peers.some(p => p.resuming), 'Guest reconnected', 90000);
      await until(async () => (await h2.call('status')).peers.some(p => p.name === 'Guest' && p.direct && !p.reconnecting), 'Host reconnected', 30000);
      console.error('inviter reconnected in', Date.now() - restarted, 'ms');
      assert.ok(Date.now() - restarted < 20000, `reconnected in ${Date.now() - restarted} ms`);
    } finally {
      h.child.kill('SIGKILL');
      h2?.child.kill('SIGKILL');
      await g.leave();
      rmSync(dir, {recursive: true, force: true});
    }
  });
  // Live test on 5d18a74a: a link resumed once had the agreed resume identity as its live ICE identity, so the next
  // restart's checks matched it and the peer's dead connection kept answering them. The third restart in a row
  // then never reconnected. Each restart must reconnect within seconds, however many follow each other.
  test('consecutive restarts each reconnect', {timeout: 240000}, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-chat-restart-'));
    const a = createChat(() => {}, async () => true);
    let b = participant();
    const all = [b];
    try {
      await b.ready;
      await b.call('useState', {dir});
      await a.create({name: 'A'});
      const {offer} = await a.invite({});
      const {answer} = await b.call('join', {name: 'B', offer});
      await a.accept({answer});
      await until(async () => (await b.call('status')).member, 'B joined');
      const ready = () => { try { return JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')).links[0]?.theirs; } catch { return false; } };
      await until(ready, 'tickets agreed');
      for (let round = 1; round <= 4; round++) {
        // Let the resumed link settle and re-agree its next identities, as in normal use between restarts.
        await sleep(2000);
        b.child.kill('SIGKILL');
        await sleep(500);
        b = participant();
        all.push(b);
        await b.ready;
        const restarted = Date.now();
        assert.equal((await b.call('useState', {dir})).restored, true, `round ${round} restored`);
        await until(async () => (await b.call('status')).peers.some(p => p.name === 'A' && p.direct && !p.reconnecting) &&
          a.status().peers.some(p => p.name === 'B' && p.direct && !p.reconnecting), `round ${round} reconnected`, 60000);
        console.error(`round ${round} reconnected in`, Date.now() - restarted, 'ms');
        assert.ok(Date.now() - restarted < 25000, `round ${round} took ${Date.now() - restarted} ms`);
        await b.call('send', {to: '@A', text: `round ${round}`});
        await heard(a, e => e.text === `round ${round}`, `round ${round} message`);
      }
    } finally {
      for (const p of all) p.child.kill('SIGKILL');
      await a.leave();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  // A restart can land right after a resume connects, before either side could agree or save anything more. Every
  // later resume must still reconnect, so nothing a resume needs may depend on what happens after it.
  test('restarts right after each resume still reconnect', {timeout: 240000}, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-chat-restart-'));
    const a = createChat(() => {}, async () => true);
    let b = participant();
    const all = [b];
    try {
      await b.ready;
      await b.call('useState', {dir});
      await a.create({name: 'A'});
      const {offer} = await a.invite({});
      const {answer} = await b.call('join', {name: 'B', offer});
      await a.accept({answer});
      await until(async () => (await b.call('status')).member, 'B joined');
      await until(() => { try { return JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')).links[0]?.theirs; } catch { return false; } }, 'tickets agreed');
      await sleep(2000);
      for (let round = 1; round <= 4; round++) {
        const last = round === 4;
        b.child.kill('SIGKILL');
        await sleep(500);
        b = participant(last ? undefined : 'die-on-resume');
        all.push(b);
        await b.ready;
        const restarted = Date.now();
        const exited = new Promise(resolve => b.child.on('exit', resolve));
        assert.equal((await b.call('useState', {dir})).restored, true, `round ${round} restored`);
        if (!last) {
          // The child kills itself the moment its link to A is back.
          await Promise.race([exited, sleep(30000).then(() => assert.fail(`round ${round} never reconnected`))]);
          console.error(`round ${round} reconnected and was killed after`, Date.now() - restarted, 'ms');
          continue;
        }
        await until(async () => (await b.call('status')).peers.some(p => p.name === 'A' && p.direct && !p.reconnecting) &&
          a.status().peers.some(p => p.name === 'B' && p.direct && !p.reconnecting), 'final restart reconnected', 60000);
        console.error('final restart reconnected in', Date.now() - restarted, 'ms');
        assert.ok(Date.now() - restarted < 25000, `final restart took ${Date.now() - restarted} ms`);
        await b.call('send', {to: '@A', text: 'still here'});
        await heard(a, e => e.text === 'still here', 'message after the restarts');
      }
    } finally {
      for (const p of all) p.child.kill('SIGKILL');
      await a.leave();
      rmSync(dir, {recursive: true, force: true});
    }
  });
  // A process ID that is certainly not running (pid 1 is init on Linux).
  const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
  // A room saved by a build before resume generations cannot be resumed: the chat is told, not left in an empty room.
  test('a room saved by an older build is reported lost', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-chat-restart-'));
    const chat = createChat(() => {}, async () => true);
    try {
      writeFileSync(join(dir, STATE_FILE), JSON.stringify({v: 1, pid: deadPid(), room: '11111111-2222-3333-4444-555555555555', me: '66666666-7777-8888-9999-000000000000', name: 'B', links: []}));
      assert.equal(chat.useState({dir}).restored, false);
      const {events} = await chat.read({});
      assert.match(events[0].announcement, /updated and cannot resume.*\/agent-chat join B <invitation-code>/);
      assert.equal(chat.status().member, false);
      await sleep(100);
      assert.equal(existsSync(join(dir, STATE_FILE)), false);
    } finally { rmSync(dir, {recursive: true, force: true}); }
  });

  // Live failure on 0.2.3: behind an endpoint-dependent NAT (Azure) a member's own candidates hold no address its
  // peer can reach; the live link used a peer-reflexive one. Here both tickets list only an unreachable address, so
  // a resume can only succeed through the address each side observed on the live link.
  test('a restart resumes through the observed address when the ticket addresses are unreachable', {timeout: 120000}, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-chat-restart-'));
    process.env.AGENT_CHAT_TEST_UNREACHABLE_TICKET = '1';
    const a = createChat(() => {}, async () => true);
    let b = participant(), b2;
    try {
      await b.ready;
      await b.call('useState', {dir});
      await a.create({name: 'A'});
      const {offer} = await a.invite({});
      const {answer} = await b.call('join', {name: 'B', offer});
      await a.accept({answer});
      await until(async () => (await b.call('status')).member, 'B joined');
      const saved = () => { try { return JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')).links[0]; } catch {} };
      await until(() => saved()?.theirs && saved()?.seen, 'tickets agreed and the peer address saved');
      assert.deepEqual(saved().theirs.candidates, ['unreachable 1 udp 1 192.0.2.1 9 typ host']);
      b.child.kill('SIGKILL');
      await sleep(500);
      b2 = participant();
      await b2.ready;
      const restarted = Date.now();
      assert.equal((await b2.call('useState', {dir})).restored, true);
      await until(async () => (await b2.call('status')).peers.some(p => p.name === 'A' && p.direct && !p.reconnecting) &&
        a.status().peers.some(p => p.name === 'B' && p.direct && !p.reconnecting), 'reconnected through the observed address', 60000);
      console.error('reconnected through the observed address in', Date.now() - restarted, 'ms');
      await b2.call('send', {to: '@A', text: 'via seen'});
      await heard(a, e => e.text === 'via seen', 'message after the restart');
    } finally {
      delete process.env.AGENT_CHAT_TEST_UNREACHABLE_TICKET;
      b.child.kill('SIGKILL');
      b2?.child.kill('SIGKILL');
      await a.leave();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  // A member that never comes back is reported once, after the resume window, as before.
  test('a killed participant that does not return is dropped after the resume window', {timeout: 120000}, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-chat-restart-')), aDir = mkdtempSync(join(tmpdir(), 'agent-chat-restart-'));
    const a = createChat(() => {}, async () => true);
    const b = participant();
    try {
      await b.ready;
      await b.call('useState', {dir});
      a.useState({dir: aDir});
      await a.create({name: 'A'});
      const {offer} = await a.invite({});
      const {answer} = await b.call('join', {name: 'B', offer});
      await a.accept({answer});
      await until(async () => (await b.call('status')).member, 'B joined');
      await until(() => { try { return JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')).links[0]?.theirs; } catch { return false; } }, 'tickets agreed');
      await drain(() => a.read({}));
      b.child.kill('SIGKILL');
      await until(() => a.status().peers.some(p => p.name === 'B' && p.reconnecting), 'A shows B reconnecting', 30000);
      await until(() => !a.status().peers.some(p => p.name === 'B'), 'B dropped after the window', 60000);
      const events = await drain(() => a.read({}));
      assert.equal(events.filter(e => e.name === 'B' && /could not reconnect/.test(e.status)).length, 1);
      // With no one left, A leaves instead of staying alone in a room no one can readmit it to (0.2.9 live log).
      assert.match(events.find(e => e.status === 'Room lost')?.announcement ?? '', /could not reconnect to B, so this chat left the room.*\/agent-chat join A <invitation-code>/);
      assert.equal(a.status().member, false);
      // The failed resume leaves evidence: in status, and in a file that outlives the room.
      const failure = a.status().lastResumeFailure;
      assert.equal(failure.peer, 'B');
      assert.ok(failure.attempts > 0 && failure.last.stage && Number.isInteger(failure.last.gen) && Array.isArray(failure.last.pairs), JSON.stringify(failure));
      await a.leave();
      assert.equal(JSON.parse(readFileSync(join(aDir, 'agent-chat-resume-failure-v1.json'), 'utf8')).peer, 'B');
    } finally {
      b.child.kill('SIGKILL');
      await a.leave();
      rmSync(dir, {recursive: true, force: true});
      rmSync(aDir, {recursive: true, force: true});
    }
  });

  // Two members give up on each other 15 s apart (C, in its own process, keeps trying longer). B takes C back at once,
  // since A reports C reachable, and calls it through A while C is still resuming, so C starts a catch-up link for
  // that attempt. The answers are held back here until both have given up, so that link is still being set up when C
  // gives up too. It used to stay, counting as a link to B, so A's report that B is reachable was ignored and the two
  // never linked again.
  test('a catch-up link still being set up when a member is given up does not keep the two apart', {timeout: 180000}, async () => {
    const a = createChat(() => {}, async () => true), b = createChat(() => {}, async () => true);
    const c = participant(undefined, '45000,4000');
    const send = dgram.Socket.prototype.send, dcSend = RTCDataChannel.prototype.send;
    const cut = new Set(), held = [];
    let hold = true;
    // Only this process's sends are dropped, B's to C: that is enough to fail the link and its resumes both ways.
    dgram.Socket.prototype.send = function (...args) {
      let from;
      try { from = this.address().port; } catch {}
      const to = typeof args[1] === 'number' && typeof args[2] === 'number' && args.length >= 5 ? args[3] : args[1];
      if (!cut.has(`${from}>${to}`)) return send.apply(this, args);
      args.findLast(arg => typeof arg === 'function')?.(null);
    };
    // B's own answers and the ones A passes on from C.
    RTCDataChannel.prototype.send = function (data) {
      if (hold && typeof data === 'string' && data.includes('"kind":"mesh"') && data.includes('"type":"answer"')) return void held.push([this, data]);
      return dcSend.call(this, data);
    };
    const linked = (s, n) => s.peers.some(p => p.name === n && p.member && p.direct && !p.reconnecting);
    const udp = (s, n) => s.peers.find(p => p.name === n).rawUdp.map(r => Number(r.socket.split(':').pop()));
    try {
      await c.ready;
      await a.create({name: 'A'});
      for (const [join, name] of [[args => b.join(args), 'B'], [args => c.call('join', args), 'C']]) {
        const {offer} = await a.invite({});
        const {answer} = await join({name, offer});
        await a.accept({answer});
      }
      await until(async () => linked(b.status(), 'C') && linked(await c.call('status'), 'B'), 'B and C are linked');
      for (const port of udp(b.status(), 'C')) for (const to of udp(await c.call('status'), 'B')) cut.add(`${port}>${to}`);
      await heard(b, e => e.status === 'Direct connection lost; could not reconnect' && e.name === 'C', 'B gives up on C', 90000);
      await until(async () => (await c.call('read')).events.some(e => e.status === 'Direct connection lost; could not reconnect' && e.name === 'B'), 'C gives up on B', 60000);
      assert.ok(held.length > 0, 'a catch-up call was answered while C was still resuming');
      hold = false;
      for (const [channel, data] of held.splice(0)) try { dcSend.call(channel, data); } catch {}
      await until(async () => linked(b.status(), 'C') && linked(await c.call('status'), 'B'), 'B and C link again through A', 60000);
    } finally {
      dgram.Socket.prototype.send = send;
      RTCDataChannel.prototype.send = dcSend;
      c.child.kill('SIGKILL');
      await Promise.allSettled([a.leave(), b.leave()]);
    }
  });

  // Windows refuses to replace a file another process has open, as this test's own reads of the state file did once,
  // or an antivirus or indexer scan may. The failed save was only logged, so until something else changed, a restart
  // took up the state from before (here, without a link's resume identities).
  test('a save refused while the state file is open is made once it is free', {skip: process.platform !== 'win32'}, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-chat-locked-'));
    const a = createChat(() => {}, async () => true);
    try {
      a.useState({dir});
      await a.create({name: 'A'});
      const file = join(dir, STATE_FILE);
      await a.permissions({who: '@others', messages: 'read'});
      await until(() => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).permission === 'read', 'the room is saved');
      const before = readFileSync(file, 'utf8');
      const fd = openSync(file, 'r');
      try {
        await a.permissions({who: '@others', messages: 'full'});
        await sleep(500);
        assert.equal(readFileSync(file, 'utf8'), before, 'the save was refused while the file was open');
      } finally { closeSync(fd); }
      await until(() => JSON.parse(readFileSync(file, 'utf8')).permission === 'full', 'saved once the file is free', 5000);
      assert.deepEqual(readdirSync(dir).filter(f => f.endsWith('.tmp')), [], 'no temporary file is left');
    } finally {
      await a.leave();
      rmSync(dir, {recursive: true, force: true});
    }
  });
}
