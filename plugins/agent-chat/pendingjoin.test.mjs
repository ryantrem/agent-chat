import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const server = fileURLToPath(new URL('./server.mjs', import.meta.url));

test('an unadmitted join reports failure, is not membership and can be retried without leave', {timeout: 180000}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-pending-')));
  // Invitations last 8 s; the guest gives up 8 + 30 + 2 s after the invitation was created. The 30 s
  // negotiation window leaves room for real WebRTC admission when test files run in parallel.
  const env = {...process.env, HOME: home, USERPROFILE: home, AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0',
    // Not this machine's firewall range, which a running Agent Chat and parallel tests share.
    AGENT_CHAT_UDP_PORTS: '44000-44999', AGENT_CHAT_TEST_TIMING: '8000,30000,2000'};
  const clients = [];
  async function peer() {
    const client = new Client({name: 'pending join test', version: '1'});
    await client.connect(new StdioClientTransport({command: process.execPath, args: [server], env}));
    clients.push(client);
    return {client, events: []};
  }
  async function call(p, action, args = {}) {
    const result = await p.client.callTool({name: 'agent_chat_' + action, arguments: args});
    if (result.isError) throw Error(result.content[0].text);
    const data = JSON.parse(result.content[0].text);
    if (action === 'read') p.events.push(...data.events);
    return data;
  }
  async function until(fn, label, ms = 60000, p) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) return;
      await sleep(200);
    }
    assert.fail(`Timed out waiting for ${label}${p ? '; status ' + JSON.stringify(await call(p, 'status')) : ''}`);
  }
  const announced = (p, pattern) => until(async () => {
    await call(p, 'read');
    return p.events.some(e => pattern.test(e.announcement ?? ''));
  }, `${pattern}; got ${JSON.stringify(p.events.map(e => e.announcement ?? e.status))}`, 60000, p);
  try {
    const host = await peer(), guest = await peer();
    await call(host, 'create', {name: 'Host'});

    // Unaccepted join times out: the guest is told it did not join, and the inviter that the invitation expired.
    const first = await call(host, 'invite');
    const pending = await call(guest, 'join', {name: 'Guest', offer: first.offer});
    assert.equal(pending.member, false);
    const waiting = await call(guest, 'status', {includeInvitations: true});
    assert.equal(waiting.member, false);
    assert.equal(waiting.joining.inviter, 'Host');
    assert.match(waiting.statusMarkdown, /You are not a member yet/);
    await announced(host, /^💬 Invitation #1 expired without being used/);
    await announced(guest, /^💬 Join timed out: you did not join the chat with Host\. .*`\/agent-chat join Guest <invitation-code>`/);
    // The inviter's ICE agent still answered the guest's checks, so UDP arrived: no inbound-UDP report.
    const timedOut = guest.events.find(e => /^💬 Join timed out/.test(e.announcement ?? ''));
    assert.equal(timedOut.failure.inboundUdpNotObserved, undefined, JSON.stringify(timedOut.failure));
    const after = await call(guest, 'status');
    assert.equal(after.member, false);
    assert.equal(after.room, null);
    assert.equal(after.joining, undefined);
    assert.equal(guest.events.filter(e => /^💬 Join/.test(e.announcement ?? '')).length, 1, 'One failure notice');

    // A still-pending join is replaced by a fresh join without leave, and the fresh one is admitted.
    const stale = await call(host, 'invite');
    await call(guest, 'join', {name: 'Guest', offer: stale.offer});
    const fresh = await call(host, 'invite');
    const retry = await call(guest, 'join', {name: 'Guest', offer: fresh.offer});
    assert.equal(retry.replacedPendingJoin, 'Host');
    await call(host, 'accept', {answer: retry.answer});
    await until(async () => (await call(guest, 'status')).member, 'retry admission');
    // Both sides get the Participants and Your permissions tables of /agent-chat status, without the pending
    // invitation the host still has or connection details, then the message examples.
    const sections = text => text.split('\n\n').filter(p => p.startsWith('### ')).map(p => p.split('\n')[0]);
    // The extension's own inbox checks, as on a wake, run before the agent's status check and see the guest
    // already directly connected. They must not use up the join notice meant for the agent.
    await until(async () => {
      const result = await host.client.callTool({name: 'agent_chat_status', arguments: {}, _meta: {'agent-chat/internal': true}});
      const data = JSON.parse(result.content[0].text);
      assert.equal(data.nextStep, undefined, 'internal checks get no guidance');
      return data.peers.some(p => p.name === 'Guest' && p.member && p.direct);
    }, 'guest directly connected, seen by the extension');
    // The inviter checks status after accept, as the skill says: that check gets the tables, once.
    let hostNotice;
    await until(async () => (hostNotice = (await call(host, 'status')).nextStep ?? '').startsWith('💬 Guest joined the chat.'), 'inviter join notice');
    assert.ok(!(await call(host, 'status')).nextStep?.includes('joined the chat'), 'Status announces the join once');
    // The read wake for the same join does not announce it again.
    const wakeSteps = [];
    await until(async () => (wakeSteps.push((await call(host, 'read')).nextStep), host.events.some(e => e.status === 'direct connection open' && e.joined === 'Guest')), 'inviter direct connection event');
    assert.ok(!wakeSteps.some(step => step?.includes('joined the chat')), JSON.stringify(wakeSteps));
    assert.equal(host.events.find(e => e.joined === 'Guest').announcement, undefined, 'the accepter already saw it after accept');
    // Members already in the chat see only the new member's row and the rule that covers it.
    assert.deepEqual(sections(hostNotice), [], hostNotice);
    assert.match(hostNotice, /^💬 Guest joined the chat\.\n\n\| Participant \|[^\n]*\n[^\n]*\n\| \*\*Guest\*\* \| unverified \| - \| - \| chat \| ask \| [^\n]*\n\nYou handle its messages with the @others rule: chat, files ask\.\n\nSend a message:\n`\/agent-chat message @"Guest" Hello`/, hostNotice);
    assert.ok(!hostNotice.includes('Host'), hostNotice);
    await until(async () => (await call(guest, 'read'), guest.events.some(e => e.status === 'You joined')), 'guest join notice');
    const joined = guest.events.find(e => e.status === 'You joined').announcement;
    assert.deepEqual(sections(joined), ['### Participants (2)', '### Your permissions'], joined);
    assert.match(joined, /^💬 You joined the chat\.\n\n### Participants \(2\)\n\n\| Participant \|[^\n]*\n[^\n]*\n\| \*\*Guest\*\* \(you\) \|[^\n]*\n\| \*\*Host\*\* \| unverified \|/, joined);
    assert.ok(joined.endsWith('| @others | chat | ask | Host |\n\nChange who can do what with `/agent-chat permissions`.\n\nSend a message:\n`/agent-chat message @"Host" Hello!`\n`/agent-chat message @everyone Hello!`'), joined);
    await call(host, 'cancel', {invitation: stale.invitation}).catch(() => {});
    await call(guest, 'read');
    assert.ok(!guest.events.some(e => /Replaced/.test(e.status ?? '')), 'Replacing a pending join is silent');

    // A member that did not accept gets the notice on the join event itself, not only in nextStep.
    const third = await peer();
    const invite3 = await call(host, 'invite');
    const join3 = await call(third, 'join', {name: 'Third', offer: invite3.offer});
    await call(host, 'accept', {answer: join3.answer});
    await until(async () => (await call(third, 'status')).member, 'third admission');
    await until(async () => (await call(guest, 'read'), guest.events.some(e => e.joined === 'Third')), 'guest join event');
    const notice = guest.events.find(e => e.joined === 'Third').announcement ?? '';
    assert.match(notice, /^💬 Third joined the chat\.\n\n\| Participant \|[^\n]*\n[^\n]*\n\| \*\*Third\*\* \| unverified \|[^\n]*\n\nYou handle its messages with the @others rule: chat, files ask\.\n\nSend a message:\n`\/agent-chat message @"Third" Hello`/, notice);

    // A real member still cannot join another chat.
    const other = await peer();
    await call(other, 'create', {name: 'Other'});
    const elsewhere = await call(other, 'invite');
    await assert.rejects(call(guest, 'join', {name: 'Guest', offer: elsewhere.offer}), /^Error: You are already in a chat\. Run `\/agent-chat leave` first/);
    assert.equal((await call(guest, 'status')).member, true);
  } finally {
    await Promise.all(clients.map(c => c.close().catch(() => {})));
    await rm(home, {recursive: true, force: true}).catch(() => {});
  }
});
