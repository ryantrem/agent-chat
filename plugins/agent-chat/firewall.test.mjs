import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { inboundUdpNotObserved, notObservedText, ruleBlock } from './firewall.mjs';

const exe = 'C:\\Users\\Pat O\'Neil\\AppData\\Local\\Programs\\GitHub Copilot\\app-1.2.3\\copilot.exe';
const link = (over = {}) => ({stage: 'ICE checks', linkSeconds: 40, selected: null,
  checks: {requestsSent: 8, retransmissionsSent: 24}, rawUdp: [{rawRx: 0}, {rawRx: 0}], ...over});
const win = {platform: 'win32', execPath: exe, profiles: [{interface: 'Wi-Fi', category: 'Public'}]};

test('silence is reported neutrally, never blaming the local firewall, and points to the read-only firewall check', () => {
  const d = inboundUdpNotObserved(link(), {...win, failed: true});
  assert.equal(d.inboundUdpNotObserved, true);
  assert.equal(d.inferred, true);
  assert.equal('localFirewallLikely' in d, false);
  assert.match(d.localFirewallEvidence, /peer's \/agent-chat status shows ICE requests sent and raw UDP received/);
  assert.equal(d.hostExecutable, exe);
  assert.deepEqual(d.suggestedAction, {command: '/agent-chat firewall', verified: false});
  const text = notObservedText(d);
  assert.match(text, /^No inbound UDP observed on any ICE socket, .*The cause is inferred, not observed\. Possible causes: a local firewall \(Windows Defender Firewall\).*; or the peer's packets not reaching this machine/);
  assert.match(text, /If the peer's \/agent-chat status shows ICE requests sent.*run `\/agent-chat firewall`: it checks this computer's firewall \(read-only\) and shows the exact command to run yourself in an administrator window/);
  assert.match(text, /Agent Chat never changes firewall settings\.$/);
  assert.doesNotMatch(text, /likely cause/i);
  assert.equal(ruleBlock(d), '\n```text\n/agent-chat firewall\n```');
  // With a verified rule for this program, it points to the check for overriding rules instead.
  const verified = inboundUdpNotObserved(link(), {...win, failed: true, portRange: '42800-42863', portSource: 'firewall setup', setupProgram: exe.toUpperCase()});
  assert.deepEqual(verified.suggestedAction, {command: '/agent-chat firewall', verified: true, ports: '42800-42863'});
  assert.match(notObservedText(verified), /A verified firewall rule already allows Agent Chat's UDP ports 42800-42863; run `\/agent-chat firewall` to check/);
  assert.equal(ruleBlock(verified), '');
  // A ports-only rule records no program, so it stays verified across Copilot updates.
  assert.equal(inboundUdpNotObserved(link(), {...win, failed: true, portRange: '42800-42863', portSource: 'firewall setup'}).suggestedAction.verified, true);
  // Recorded for an older program-scoped rule on another Copilot path: the check shows the replacement command.
  const stale = inboundUdpNotObserved(link(), {...win, failed: true, portRange: '42800-42863', portSource: 'firewall setup', setupProgram: 'C:\\old\\copilot.exe'});
  assert.deepEqual(stale.suggestedAction, {command: '/agent-chat firewall', verified: false});
  // A same-subnet peer is no proof our candidates reached it, so the wording stays neutral.
  const sameLan = link({pairDetail: ['host:192.168.88.8:5000->host:192.168.88.17:6000 3 tx1+0 rx0 rsp0']});
  assert.doesNotMatch(notObservedText(inboundUdpNotObserved(sameLan, {...win, failed: true})), /likely cause/i);
  assert.match(notObservedText(inboundUdpNotObserved(link(), {...win, failed: true, joining: true})), /inviter never ran the accept command/);
  const mac = inboundUdpNotObserved(link(), {platform: 'darwin', execPath: '/Applications/Copilot', failed: true});
  assert.deepEqual(mac.suggestedAction, {command: '/agent-chat firewall', verified: false});
  assert.equal(inboundUdpNotObserved(link(), {platform: 'linux', execPath: '/usr/bin/node', failed: true}).suggestedAction, undefined);
});

test('no report when any UDP arrived, nothing was sent, a pair was selected or checking is still young', () => {
  assert.equal(inboundUdpNotObserved(link({rawUdp: [{rawRx: 0}, {rawRx: 1}]}), {...win, failed: true}), undefined);
  assert.equal(inboundUdpNotObserved(link({checks: {requestsSent: 0, retransmissionsSent: 0}}), {...win, failed: true}), undefined);
  assert.equal(inboundUdpNotObserved(link({selected: 'host->host'}), {...win, failed: true}), undefined);
  assert.equal(inboundUdpNotObserved(link({rawUdp: []}), {...win, failed: true}), undefined);
  assert.equal(inboundUdpNotObserved(link({linkSeconds: 10}), win), undefined);
  assert.ok(inboundUdpNotObserved(link({linkSeconds: 16}), win), 'a long silent check reports before failure');
});

test('a join whose checks get no inbound UDP at all reports no inbound UDP observed in status and the notice', {timeout: 120000}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-firewall-')));
  const env = {...process.env, HOME: home, USERPROFILE: home, AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0',
    AGENT_CHAT_TEST_TIMING: '8000,15000,2000'};
  const server = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const open = async (extra = {}) => {
    const client = new Client({name: 'firewall test', version: '1'});
    await client.connect(new StdioClientTransport({command: process.execPath, args: [server], env: {...env, ...extra}}));
    return client;
  };
  const call = async (client, action, args = {}) => {
    const result = await client.callTool({name: 'agent_chat_' + action, arguments: args});
    if (result.isError) throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  // Separate ranges: in one shared range the guest could reuse the closed host's port and receive its own checks.
  const start = 43000 + Math.floor(Math.random() * 300) * 20;
  const host = await open({AGENT_CHAT_UDP_PORTS: `${start}-${start + 9}`}), guest = await open({AGENT_CHAT_UDP_PORTS: `${start + 10}-${start + 19}`});
  try {
    await call(host, 'create', {name: 'Host', permission: 'full'});
    const {offer} = await call(host, 'invite');
    // The inviter's process exits, so nothing ever answers the guest's checks, as if packets were dropped.
    await host.close();
    await call(guest, 'join', {name: 'Guest', offer, permission: 'full'});
    let notice;
    for (const end = Date.now() + 60000; !notice && Date.now() < end; await sleep(300))
      notice = (await call(guest, 'read')).events.find(e => /^💬 Join (timed out|failed)/.test(e.announcement ?? ''));
    assert.ok(notice, 'join failure notice');
    const silent = notice.failure.inboundUdpNotObserved;
    assert.equal(silent?.hostExecutable, process.execPath, JSON.stringify(notice.failure?.links?.[0]?.rawUdp));
    assert.match(notice.announcement, /\n💬 No inbound UDP observed on any ICE socket.*the inviter never ran the accept command/);
    if (process.platform === 'win32') assert.match(notice.announcement, /```text\n\/agent-chat firewall\n```/);
    const status = await call(guest, 'status', {includeInvitations: true});
    assert.equal(status.member, false);
    assert.equal(status.lastFailure.inboundUdpNotObserved.inferred, true);
    assert.match(status.statusMarkdown, /\*\*Inbound UDP:\*\* No inbound UDP observed/);
    assert.match(status.nextStep, /^No inbound UDP observed.*run it only if the local user asks\.$/);
  } finally {
    await guest.close().catch(() => {});
    await rm(home, {recursive: true, force: true}).catch(() => {});
  }
});
