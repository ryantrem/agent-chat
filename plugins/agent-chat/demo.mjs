import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema, ListRootsRequestSchema, LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm, rename, realpath } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { once, EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

const dir = await mkdtemp(join(tmpdir(), 'agent-chat-demo-'));
const clients = [];
function legacy(token) {
  if (!token.startsWith('p3s.') || token.includes('_')) throw Error('Expected Markdown-safe compact token');
  return brotliDecompressSync(Buffer.from(token.slice(4).replaceAll('+', '_'), 'base64url').subarray(6),
    {maxOutputLength: 48000}).toString('base64url');
}
function escapedOldToken(plain) {
  // Vary insignificant JSON whitespace until the old alphabet has a mid-token double underscore.
  const bytes = Buffer.from(plain, 'base64url');
  for (let n = 1; n <= 512; n++) {
    const whitespace = randomBytes(96).map(b => b & 1 ? 32 : 9);
    const compressed = brotliCompressSync(Buffer.concat([whitespace, bytes]),
      {params: {[constants.BROTLI_PARAM_QUALITY]: 3}});
    const checksum = createHash('sha256').update(compressed).digest().subarray(0, 6);
    const token = 'p3.' + Buffer.concat([checksum, compressed]).toString('base64url');
    if (token.includes('__') && !token.endsWith('__')) return token.replaceAll('__', '\\_\\_');
  }
  throw Error('Could not construct a double underscore example');
}
async function start(name, home = join(dir, name)) {
  await mkdir(home, {recursive: true});
  const workspace = await realpath(await mkdtemp(join(home, 'session-')));
  const client = new Client({name, version: '1'}, {capabilities: {elicitation: {form: {}}, roots: {}}});
  client.setRequestHandler(ListRootsRequestSchema, () => ({roots: [{name: 'agent-chat-session', uri: pathToFileURL(workspace).href}]}));
  let approval, incoming, saving, reading = false;
  client.setRequestHandler(ElicitRequestSchema, async ({params}) => {
    if (params.message.startsWith('💬 Save this received file')) {
      const expected = saving;
      saving = undefined;
      return expected && params.message.endsWith(`Receipt: #${expected}`) ?
        {action: 'accept', content: {send: true}} : {action: 'decline'};
    }
    if (params.message.startsWith('💬 Receive and save')) {
      if (!reading) throw Error('Prompt outside active read');
      const expected = incoming;
      incoming = undefined;
      if (!expected || !params.message.endsWith(expected.details) ||
          params.requestedSchema.properties.destination?.default !== 'session') return {action: 'decline'};
      if (expected.folder === null) return {action: 'cancel'};
      if (expected.folder === false) return {action: 'cancel', _meta: {invalidChoice: true}};
      if (expected.folder === true) throw Error('UI unavailable');
      return {action: 'accept', content: expected.folder === undefined ?
        {destination: 'session'} : {destination: 'custom', folder: expected.folder}};
    }
    const expected = approval;
    approval = undefined;
    if (!expected || !params.message.includes(`File: ${await realpath(expected.path)}\n`) ||
        !params.message.endsWith(`Recipients: ${expected.names.join(', ')}`))
      return {action: 'decline'};
    await expected.change?.();
    return {action: 'accept', content: {send: true}};
  });
  function approve(path, names, change) { approval = {path, names, change}; }
  clients.push(client);
  const events = new EventEmitter();
  let dirty = false;
  const buffered = [];
  let review = Promise.resolve();
  client.setNotificationHandler(LoggingMessageNotificationSchema, ({params}) => {
    if (params.data === 'file-ready') {
      review = review.then(async () => {
        if (!(await call('status')).unread) throw Error('No wake for file offer');
        reading = true;
        try {
          const result = await call('read');
          if (result.events.some(e => e.status?.startsWith('File transfer stopped')) && result.nextStep)
            throw Error('Unexpected roster advice');
          buffered.push(...result.events);
          if (buffered.length) { dirty = true; events.emit('ready'); }
        } finally { reading = false; }
      });
    }
    if (params.data === 'inbox-ready') { dirty = true; events.emit('ready'); }
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('./server.mjs', import.meta.url))],
    env: {AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0', USERPROFILE: home, HOME: home}
  }));
  async function call(action, args = {}) {
    const r = await client.callTool({name: 'agent_chat_' + action, arguments: args});
    if (r.isError) throw Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  }
  async function until(predicate) {
    const signal = AbortSignal.timeout(55000);
    for (;;) {
      if (!dirty) await once(events, 'ready', {signal});
      await review;
      dirty = false;
      const {events: batch, nextStep} = await call('read');
      batch.unshift(...buffered.splice(0));
      const opened = batch.findLast(e => e.status === 'direct connection open');
      if (batch.some(e => e.status === 'You joined') && (batch.length !== 1 || nextStep))
        throw Error('Expected one self-contained guest announcement');
      if (opened && nextStep?.includes('/agent-chat message') &&
          !(nextStep.startsWith(`💬 ${opened.joined} joined the chat.\n\n### Participants (`) && nextStep.includes(`\n\n### Your permissions\n\n`) &&
            nextStep.includes(`\n\nSend a message:\n\`/agent-chat message @"${opened.name}" Hello\``)))
        throw Error('Wrong confirmed join announcement');
      for (const event of batch) {
        if (predicate(event)) return event;
        if (event.status && !['direct connection open', 'Member left', 'direct channel closed', 'Direct connection closed; no relay', 'Direct connection disconnected; no relay'].includes(event.status)
          && !/^(Concurrent join|Admission cancelled)/.test(event.status))
          throw Error(event.status);
      }
    }
  }
  async function reject(action, args, expected) {
    const r = await client.callTool({name: 'agent_chat_' + action, arguments: args});
    if (!r.isError) throw Error(`Unexpectedly accepted ${action}`);
    if (expected && !r.content[0].text.includes(expected)) throw Error(r.content[0].text);
  }
  function receive(from, file, size, folder) { incoming = {details: `From: ${from}\nFile: ${file}\nSize: ${size} bytes`, folder}; }
  return {home, workspace, call, until, reject, approve, receive, approveSave(n) { saving = n; }, name, me: (await call('status')).me};
}
try {
  const a = await start('🛰️ Alice'), b = await start('Bob 👩🏽‍💻', a.home), c = await start('🛰️ Carol'), d = await start('🚀');
  if (process.argv.includes('--multiple')) {
    const e = await start('Erin', a.home), f = await start('Everyone'), g = await start('Mac5');
    const first = await a.call('create', {name: a.name});
    const issue = p => p.call('invite');
    const joinWith = (p, offer, name = p.name) => p.call('join', {name, offer: offer.offer});
    const accept = (p, r) => p.call('accept', {answer: r.answer});
    async function checkReport(p, others, invitations) {
      const automatic = await p.call('status');
      if (JSON.stringify(automatic).includes('p3s.') || automatic.statusMarkdown)
        throw Error('Automatic check exposed invitations');
      const report = await p.call('status', {includeInvitations: true});
      const expected = [
        '💬 **Agent Chat**',
        `### Participants (${others.length + 1})\n- ${p.name} (you)` + others.map(o => `\n- ${o.name}`).join(''),
        `### Pending invitations (${invitations.length})`,
        invitations.map(i => `**#${i.invitation} · ${i.expiryLabel}**\n\`\`\`text\n${i.command}\n\`\`\``).join('\n\n') || 'None'
      ].join('\n\n');
      if (report.statusMarkdown !== expected || invitations.some(i =>
        !report.pendingInvites.some(r => r.invitation === i.invitation && r.expiresAt === i.expiresAt)))
        throw Error('Incorrect status roster, commands or deadlines');
    }
    await checkReport(a, [], []);
    const mesh = async peers => {
      const until = Date.now() + 30000;
      while (Date.now() < until) {
        const states = await Promise.all(peers.map(p => p.call('status')));
        if (states.every((s, i) => s.room === first.room && s.member && !s.queued.length &&
            s.peers.length === peers.length - 1 && peers.every((p, j) => i === j ||
              s.peers.some(l => l.name === p.name && l.peer === p.me && l.member && l.direct)))) {
          console.log('Full mesh after overlapping accepts:', peers.length);
          return;
        }
        await sleep(100);
      }
      throw Error('Timed out waiting for complete multi-invite mesh');
    };
    const [one, two, three, four, remove, duplicate, spare] = await Promise.all(
      Array.from({length: 7}, () => issue(a)));
    await a.reject('invite', {}, 'slots');
    await a.reject('cancel', {}, 'number');
    await a.call('cancel', {invitation: remove.invitation});
    await checkReport(a, [], [one, two, three, four, duplicate, spare]);
    const unused = (await a.call('status')).pendingInvites;
    if (unused.length !== 6 || unused.some(p => !p.expiryLabel || p.invitation === remove.invitation))
      throw Error('Cancellation affected another invitation');
    const [rb, rc, rd, rf] = await Promise.all([
      joinWith(b, one), joinWith(c, two), joinWith(d, three), joinWith(f, duplicate, b.name)]);
    const accepted = await Promise.all([rd, rb, rc].map(r => accept(a, r)));
    if (!accepted.some(r => r.queued)) throw Error('Expected an internally queued answer');
    await a.reject('accept', {answer: rd.answer}, 'already used');
    await a.reject('accept', {answer: rf.answer});
    await f.call('leave');
    await a.call('cancel', {invitation: duplicate.invitation});
    await mesh([a,b,c,d]);
    await accept(a, await joinWith(e, four));
    await mesh([a,b,c,d,e]);
    await d.call('leave');
    await mesh([a,b,c,e]);
    const other = await issue(c);
    await checkReport(a, [b,c,e], [spare]);
    await checkReport(b, [a,c,e], []);
    await checkReport(c, [a,b,e], [other]);
    const [late, second] = await Promise.all([joinWith(f, spare), joinWith(g, other)]);
    await Promise.all([accept(a, late), accept(c, second)]);
    const peers = [a,b,c,e,f,g];
    await mesh(peers);
    await Promise.all(peers.map(p => p.call('read')));
    await g.call('send', {text: 'all direct'});
    await Promise.all(peers.slice(0,-1).map(p => p.until(ev => ev.from === g.name && ev.text === 'all direct')));
    await b.call('send', {to:f.name, text:'direct reply'});
    await f.until(ev => ev.from === b.name && ev.text === 'direct reply');
    const group = join(a.home, 'group report.txt');
    await writeFile(group, 'group');
    for (const to of [['@everyone', '@bob'], ['@everyone', '@everyone'], ['@bob', '@missing'],
      ['@bob', b.name], '@Everyone', '@everyone ', '@ everyone', '@everyone,', '@@everyone']) {
      await a.reject('send', {to, text:'unexpected'});
      await a.reject('file', {to, path:group});
    }
    for (const to of ['Everyone', ['@bob', '@mac5'], '@everyone']) {
      const expected = to === 'Everyone' ? [f] : Array.isArray(to) ? [b,g] : peers.slice(1);
      const text = `Keep @everyone literal ${expected.length}`;
      const message = await a.call('send', {to, text});
      a.approve(group, expected.map(p => p.name));
      for (const p of expected) p.receive(a.name, 'group report.txt', 5);
      const file = await a.call('file', {to, path:group});
      for (const result of [message, file]) {
        if (result.queuedTo.length !== expected.length || expected.some(p => !result.queuedTo.includes(p.name)))
          throw Error('Incorrect queued audience');
      }
      await a.call('send', {text:'end'});
      for (const p of peers.slice(1)) {
        const seen = [];
        await p.until(ev => {
          if (ev.text === 'end') return true;
          seen.push(ev);
          return false;
        });
        if (expected.includes(p)) {
          if (seen.length !== 2 || seen[0].text !== text || seen[1].sha256 !== file.sha256 ||
              seen[1].name !== 'group report.txt' || await readFile(seen[1].path, 'utf8') !== 'group')
            throw Error('Wrong targeted message or file');
        } else if (seen.length) throw Error('Unintended delivery');
      }
    }
    console.log('Verified @everyone, literal Everyone, named subsets, unchanged body and rejected mixed targets');
    console.log('Portable handoffs, status, cancellation, duplicates, departure, competing inviters and messages verified');
    for (const p of peers) await p.call('leave');
    await Promise.all([a,b,c,d].map(p => p.call('read')));
  }
  await a.reject('create', {}, 'display name');
  await a.reject('create', {name: '<your-display-name>'}, 'display name');
  await a.reject('create', {name: '  '});
  await a.reject('create', {name: 'A\u200dB'});
  const {room, nextStep} = await a.call('create', {name: a.name});
  if (!nextStep.includes('/agent-chat invite') || nextStep.includes(room)) throw Error('Wrong create guidance');
  console.log(nextStep);
  const stale = await a.call('invite');
  const expired = JSON.parse(Buffer.from(legacy(stale.offer), 'base64url'));
  expired.deadline = Date.now() - 1;
  await b.reject('join', {name: b.name, offer: Buffer.from(JSON.stringify(expired)).toString('base64url')}, 'expired');
  await a.call('cancel');
  const members = [a];
  async function admit(inviter, guest, oldFormat = false, escaped = false) {
    const local = inviter.home === guest.home;
    const invitation = await inviter.call('invite');
    const {offer: compact} = invitation;
    if (invitation.command !== `/agent-chat join <your-display-name> ${compact}`)
      throw Error('Wrong invitation command');
    const offer = escaped ? escapedOldToken(legacy(compact)) : oldFormat ? legacy(compact) : compact;
    if (escaped) await guest.reject('join', {offer: offer.split('\\')[0], name: guest.name}, 'Truncated or invalid');
    await guest.reject('join', {offer: offer.slice(0, -53), name: guest.name}, 'Truncated or invalid');
    await guest.reject('join', {offer}, 'display name');
    await guest.reject('join', {offer, name: ' '});
    await guest.reject('join', {offer, name: ` ${members.at(-1).name.toLowerCase()} `});
    const joinCode = invitation.command.split(' ').at(-1);
    const responseInfo = await guest.call('join', {offer: oldFormat || escaped ? offer : joinCode, name: guest.name});
    const {answer} = responseInfo;
    if (responseInfo.inviter !== inviter.name || !responseInfo.nextStep.includes(`back to ${inviter.name} `) ||
        responseInfo.command !== `/agent-chat accept ${answer}`)
      throw Error('Wrong accept guidance');
    if (local) console.log(invitation.nextStep, responseInfo.nextStep);
    await inviter.reject('accept', {answer: answer.slice(0, -1)}, 'Truncated or invalid');
    if (escaped && !answer.startsWith('p3.')) throw Error('Expected original compact answer');
    const plainAnswer = escaped ? brotliDecompressSync(Buffer.from(answer.slice(3), 'base64url').subarray(6),
      {maxOutputLength: 48000}).toString('base64url') : oldFormat ? answer : legacy(answer);
    if (oldFormat && answer.startsWith('p3.')) throw Error('Legacy inviter needs a legacy answer');
    if (members.length === 1) {
      console.log(`Same v3 payload, legacy -> compact characters: offer ${legacy(offer).length} -> ${offer.length}; answer ${plainAnswer.length} -> ${answer.length}`);
    }
    const forged = JSON.parse(Buffer.from(plainAnswer, 'base64url'));
    // A live member's name stays blocked, ignoring case; departed names are reclaimable.
    forged.name = inviter.name.toUpperCase();
    await inviter.reject('accept', {answer: Buffer.from(JSON.stringify(forged)).toString('base64url')}, 'in use by a connected participant');
    const response = escaped ? escapedOldToken(plainAnswer) : responseInfo.command.split(' ').at(-1);
    if (escaped) await inviter.reject('accept', {answer: response.split('\\')[0]}, 'Truncated or invalid');
    const accepted = await inviter.call('accept', {answer: response});
    if (!accepted.nextStep.includes('/agent-chat status') || accepted.nextStep.includes('joined the chat'))
      throw Error('Premature connection guidance');
    await inviter.reject('accept', {answer: response}, 'already used');
    await Promise.all(members.map(p => p.until(e => e.peer === guest.me && e.name === guest.name && e.status === 'direct connection open')));
    await verifyGuest(guest);
    members.push(guest);
    if (local) {
      const connected = await inviter.call('status');
      if (!connected.nextStep.includes(`/agent-chat message @"${guest.name}"`) ||
          !connected.nextStep.includes(`/agent-chat file @"${guest.name}" "${join(inviter.home, 'Downloads', 'example.txt')}"`))
        throw Error('Missing connected guidance');
      console.log(accepted.nextStep, connected.nextStep);
      await inviter.call('send', {to: guest.name, text: 'Hello'});
      await guest.until(e => e.from === inviter.name && e.text === 'Hello');
      const path = join(inviter.home, 'example.txt');
      await writeFile(path, 'example');
      await inviter.reject('file', {to: guest.name, path: 'example.txt'}, 'absolute');
      await inviter.reject('file', {to: guest.name}, 'Invalid tool or arguments');
      await inviter.reject('file', {path}, 'Invalid tool or arguments');
      await inviter.reject('file', {to: guest.name, path, approved: true}, 'Invalid tool or arguments');
      await inviter.reject('file', {to: guest.name, path}, 'not approved');
      inviter.approve(path, [guest.name], () => writeFile(path, 'new bytes'));
      await inviter.reject('file', {to: guest.name, path}, 'changed');
      if ((await guest.call('status')).files.length) throw Error('Sent file without confirmation');
      // Force a failed session save to exercise recovery of pending files.
      const folder = join(guest.workspace, 'files');
      await mkdir(folder, {recursive: true});
      const prior = (await readdir(folder)).length;
      await rename(folder, join(guest.workspace, 'prior'));
      await writeFile(folder, 'blocked', {flag: 'wx'});
      guest.receive(inviter.name, 'example.txt', 9);
      inviter.approve(path, [guest.name]);
      const sent = await inviter.call('file', {to: guest.name, path});
      await inviter.reject('file', {to: guest.name, path}, 'not approved');
      const received = await guest.until(e => e.from === inviter.name && e.name === 'example.txt' && e.sha256 === sent.sha256);
      if (!received.announcement.includes(`Save "example.txt" from ${inviter.name} (receipt #${received.receipt})`))
        throw Error('Missing actionable file receipt');
      const selector = {from: inviter.name, filename: 'example.txt'};
      await guest.reject('save', selector, 'not approved');
      guest.receive(inviter.name, 'example.txt', 9);
      inviter.approve(path, [guest.name]);
      await inviter.call('file', {to: guest.name, path});
      const second = await guest.until(e => e.name === 'example.txt');
      await guest.reject('save', selector, 'Multiple matching');
      await rm(folder);
      await rename(join(guest.workspace, 'prior'), folder);
      for (const [notice, expected] of [[received, 'example.txt'], [second, 'example (1).txt']]) {
        guest.approveSave(notice.receipt);
        const saved = await guest.call('save', {...selector, receipt: notice.receipt});
        if (saved.path !== join(guest.workspace, 'files', expected) || !saved.nextStep.includes(saved.path) ||
            await readFile(saved.path, 'utf8') !== 'new bytes') throw Error('Unexpected session save');
      }
      const custom = await mkdtemp(join(guest.home, 'custom folder '));
      for (const size of [0, 69]) {
        const bytes = randomBytes(size);
        await writeFile(path, bytes);
        for (const [dest, why] of [[undefined, 'declined'], [null, 'cancelled'], [false, 'invalid confirmation'],
          [true, 'confirmation unavailable'], ['', 'invalid confirmation'], ['relative', 'storage unavailable'],
          [join(custom, 'missing'), 'storage unavailable']]) {
          if (dest !== undefined) guest.receive(inviter.name, 'example.txt', size, dest);
          inviter.approve(path, [guest.name]);
          await inviter.reject('file', {to: guest.name, path}, why);
          await guest.until(e => e.status === `File transfer stopped: ${why}`);
        }
        for (const dest of [undefined, custom]) {
          guest.receive(inviter.name, 'example.txt', size, dest);
          inviter.approve(path, [guest.name]);
          const result = await inviter.call('file', {to: guest.name, path});
          const notice = await guest.until(e => e.sha256 === result.sha256);
          const suffix = (dest ? 0 : 2) + Number(size !== 0);
          const expected = join(dest ?? folder, suffix ? `example (${suffix}).txt` : 'example.txt');
          if (notice.path !== expected || !notice.announcement.includes(expected) ||
              notice.announcement.includes('Library >') !== !dest || JSON.stringify(result).includes('custom folder') ||
              !(await readFile(expected)).equals(bytes)) throw Error('Wrong automatic save');
        }
      }
      if ((await readdir(folder)).length !== prior + 4 || (await readdir(custom)).length !== 2 ||
          (await guest.call('status')).files.length) throw Error('Unexpected files after transfer');
      console.log('Verified 0 and 69 bytes, session and custom saves, collisions, declines, invalid folders and recovery');
    }
    console.log(`${inviter.name} admitted ${guest.name} into the same room`);
    await verifyMesh();
  }
  async function verifyGuest(guest) {
    const notice = await guest.until(e => e.status === 'You joined');
    if (!notice.announcement.startsWith(`💬 You joined the chat.\n\n### Participants (${notice.others.length + 1})\n\n`) ||
        !notice.announcement.includes('\n\n### Your permissions\n\n') ||
        !notice.announcement.endsWith(`\n\nSend a message:\n\`/agent-chat message @"${notice.others[0]}" Hello!\`\n\`/agent-chat message @everyone Hello!\``) ||
        JSON.stringify([...notice.others].sort()) !== JSON.stringify(members.map(p => p.name).sort()))
      throw Error('Incorrect guest roster');
  }
  async function verifyMesh() {
    for (const p of members) {
      const s = await p.call('status');
      if (s.room !== room || !s.member || s.peers.length !== members.length - 1 ||
        members.some(m => m !== p && !s.peers.some(l => l.member && l.direct && m.me === l.peer && m.name === l.name)))
        throw Error('Unexpected room or direct roster: ' + JSON.stringify(s));
    }
    console.log('Verified full direct mesh:', members.map(m => m.name).join(', '));
  }
  async function depart(p) {
    members.splice(members.indexOf(p), 1);
    await p.call('leave');
    await Promise.all(members.map(async m => {
      const notice = await m.until(e => e.peer === p.me);
      if (notice.status !== 'Member left' || notice.announcement !== `💬 ${p.name} left the chat`)
        throw Error('Missing confirmed departure announcement');
      if ((await m.call('read')).events.some(e => e.peer === p.me))
        throw Error('Duplicate departure event');
    }));
    await verifyMesh();
  }
  const large = brotliCompressSync(Buffer.alloc(48001, 32));
  const checksum = createHash('sha256').update(large).digest().subarray(0, 6);
  await b.reject('join', {offer: 'p3.' + Buffer.concat([checksum, large]).toString('base64url'), name: b.name}, 'Truncated or invalid');
  await admit(a, b);
  if (process.argv.includes('--timeout')) {
    const {offer} = await b.call('invite');
    const {answer} = await c.call('join', {name: c.name, offer});
    const pending = (await c.call('status')).connection.links[0];
    if (!pending.checkSummary?.includes('rechecks 0')) throw Error('No pending guest counters');
    console.log('Guest pending:', pending.checkSummary);
    await c.call('leave');
    await b.call('accept', {answer});
    const current = (await b.call('status')).connection;
    console.log('After accept:', current);
    await Promise.all([a, b].map(async p => {
      const {failure} = await p.until(e => e.failure);
      const retained = (await p.call('status')).lastFailure;
      console.log(JSON.stringify(retained));
      if (JSON.stringify(failure) !== JSON.stringify(retained) || retained.guest !== c.name ||
          retained.inviter !== b.name || !retained.outcome.includes('post-accept timeout') ||
          retained.elapsedSeconds < 44 || (p === b ? retained.stage : retained.peerReport?.stage) !== 'ICE checks')
        throw Error('Missing retained timeout details');
      if (p === b && (retained.waiting.length || !retained.links[0].local.host || !retained.links[0].remote.host || retained.links[0].selected))
        throw Error('Incorrect candidate summary');
      if (p === b && (!retained.links[0].checkSummary || !retained.links[0].checks.requestsSent))
        throw Error('Missing ICE counters');
    }));
    await verifyMesh();
  }
  await admit(b, c, true);
  if (process.argv.includes('--timeout') && (await b.call('status')).lastFailure)
    throw Error('Successful retry left stale failure');
  console.log('Legacy v3 exchange succeeded; truncated offers and answers rejected');
  await admit(c, d, false, true);
  console.log('Escaped double underscores accepted on join and accept; both truncated prefixes rejected');
  await a.reject('send', {text: '@Bob Hello'});
  await a.reject('send', {to: '@Nobody', text: 'never broadcast'});
  await a.call('send', {to: '@Bob', text: 'Hello'});
  await b.until(e => e.from === a.name && e.text === 'Hello');
  console.log('Direct @Bob reached the emoji-decorated Bob');
  console.log('Missing, blank and duplicate names rejected, including duplicate answer');
  for (const to of [[], '', ' ', null, [c.name, ''], [c.name, 'unknown'], [c.name, '🛰 carol'], {}, 'Nobody'])
    await b.reject('send', {to, text: 'misdirected'});
  await b.call('send', {to: '🛰 carol', text: 'single'});
  await b.call('send', {to: [c.name, d.name], text: 'subset'});
  await b.call('send', {text: 'broadcast'});
  // The broadcast is an ordered end marker on each recipient's channel.
  for (const [p, expected] of [[a, 'broadcast'], [c, 'single subset broadcast'], [d, 'subset broadcast']]) {
    const seen = [];
    await p.until(e => {
      if (e.from !== b.name || e.fromId !== b.me) throw Error('Wrong attribution');
      seen.push(e.text);
      return e.text === 'broadcast';
    });
    if (seen.join(' ') !== expected) throw Error(`Wrong audience: ${p.name} ${seen}`);
    console.log(`${p.name} received from ${b.name}: ${seen.join(', ')}`);
  }
  await depart(a);
  await b.call('send', {text: 'creator has left', to: c.name});
  await c.until(e => e.from === b.name && e.text === 'creator has left');
  console.log('MCP push and direct chat after creator left');
  await depart(c);
  await depart(d);
  const e = await start('🟢 Bob'), f = await start('Finn');
  await admit(b, e);
  await admit(e, f);
  await f.reject('send', {to: '@Bob', text: 'ambiguous'});
  await f.call('send', {to: '🟢 Bob', text: 'exact'});
  await e.until(event => event.from === f.name && event.text === 'exact');
  console.log('Ambiguous @Bob rejected; exact name accepted');
  await f.call('send', {text: 'rebuilt mesh'});
  await Promise.all([b, e].map(m => m.until(event => event.from === f.name && event.text === 'rebuilt mesh')));
  const bytes = randomBytes(3 * 1024 * 1024 + 17);
  const sample = join(b.home, 'sample.bin');
  await writeFile(sample, bytes);
  b.approve(sample, [f.name]);
  await b.reject('file', {path: sample, to: f.name}, 'declined');
  await f.until(e => e.status === 'File transfer stopped: declined');
  if ((await f.call('status')).files.length) throw Error('Declined file stored');
  f.receive(b.name, 'sample.bin', bytes.length);
  b.approve(sample, [f.name]);
  const {sha256} = await b.call('file', {path: sample, to: f.name});
  const {path, announcement} = await f.until(event => event.from === b.name && event.sha256 === sha256);
  if (path !== join(f.workspace, 'files', 'sample.bin') || !announcement.includes(path) || !(await readFile(path)).equals(bytes))
    throw Error('Saved bytes or destination mismatch');
  console.log('Reverse file transfer:', bytes.length, 'bytes identical; SHA-256', sha256);
  const races = await Promise.all([[b, c, '🛰️ Twin'], [e, d, '🛰 twin']].map(async ([inviter, guest, name]) => {
    const {offer} = await inviter.call('invite');
    const {answer} = await guest.call('join', {offer, name});
    return () => inviter.call('accept', {answer});
  }));
  await Promise.all(races.map(run => run()));
  const done = await f.until(ev => ev.status === 'direct connection open');
  const winner = done.peer === c.me ? 0 : 1;
  const guest = winner ? d : c;
  guest.name = winner ? '🛰 twin' : '🛰️ Twin';
  await verifyGuest(guest);
  members.push(guest);
  await (winner ? b : e).until(ev => /Duplicate peer|duplicate display name/.test(ev.status));
  console.log('Only one concurrent duplicate admitted');
  await verifyMesh();
  const retry = winner === 0 ? d : c;
  await retry.call('leave');
  retry.name = winner === -1 ? '🛰️ Twin' : '🌙 Twin';
  await admit(f, retry);
  console.log('Fresh invitation after conflict succeeded');
  for (const p of [b, c, d, e, f]) await p.call('leave');
} finally {
  await Promise.all(clients.map(c => c.close()));
  await rm(dir, {recursive: true, force: true});
}
