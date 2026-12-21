import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { inboundUdpNotObserved, notObservedText, ruleBlock, sameLanPeer } from './firewall.mjs';

const exe = 'C:\\Users\\Pat O\'Neil\\AppData\\Local\\Programs\\GitHub Copilot\\app-1.2.3\\copilot.exe';
const link = (over = {}) => ({stage: 'ICE checks', linkSeconds: 40, selected: null,
  checks: {requestsSent: 8, retransmissionsSent: 24}, rawUdp: [{rawRx: 0}, {rawRx: 0}], ...over});
const win = {platform: 'win32', execPath: exe, profiles: [{interface: 'Wi-Fi', category: 'Public'}]};

test('silence across NAT is reported neutrally, with a conditional, temporary and narrow rule', () => {
  const d = inboundUdpNotObserved(link(), {...win, failed: true});
  assert.equal(d.inboundUdpNotObserved, true);
  assert.equal(d.inferred, true);
  assert.equal(d.localFirewallLikely, false);
  assert.equal(d.hostExecutable, exe);
  assert.equal(d.suggestedRule.add, `New-NetFirewallRule -DisplayName 'Agent Chat temporary inbound UDP' -Direction Inbound -Action Allow -Protocol UDP -Program 'C:\\Users\\Pat O''Neil\\AppData\\Local\\Programs\\GitHub Copilot\\app-1.2.3\\copilot.exe' -Profile Public`);
  assert.equal(d.suggestedRule.remove, `Remove-NetFirewallRule -DisplayName 'Agent Chat temporary inbound UDP'`);
  const text = notObservedText(d);
  assert.match(text, /^No inbound UDP observed on any ICE socket, .*The cause is inferred, not observed\. Possible causes: a local firewall \(Windows Defender Firewall\).*; or the peer's packets not reaching this machine/);
  assert.match(text, /Only if the peer's \/agent-chat status shows ICE requests sent/);
  assert.doesNotMatch(text, /likely cause/i);
  assert.match(ruleBlock(d), /New-NetFirewallRule[\s\S]*# Remove it when done:\nRemove-NetFirewallRule/);

  const lan = inboundUdpNotObserved(link(), {...win, failed: true, sameLan: true});
  assert.match(notObservedText(lan), /local network, so the likely cause is a local firewall/);
  assert.match(notObservedText(inboundUdpNotObserved(link(), {...win, failed: true, joining: true})), /inviter never ran the accept command/);
  const mac = inboundUdpNotObserved(link(), {platform: 'darwin', execPath: '/Applications/Copilot', failed: true});
  assert.equal(mac.suggestedRule, undefined);
  assert.equal(inboundUdpNotObserved(link(), {...win, profiles: [], failed: true}).suggestedRule.add.endsWith('-Profile Private'), true);
});

test('no report when any UDP arrived, nothing was sent, a pair was selected or checking is still young', () => {
  assert.equal(inboundUdpNotObserved(link({rawUdp: [{rawRx: 0}, {rawRx: 1}]}), {...win, failed: true}), undefined);
  assert.equal(inboundUdpNotObserved(link({checks: {requestsSent: 0, retransmissionsSent: 0}}), {...win, failed: true}), undefined);
  assert.equal(inboundUdpNotObserved(link({selected: 'host->host'}), {...win, failed: true}), undefined);
  assert.equal(inboundUdpNotObserved(link({rawUdp: []}), {...win, failed: true}), undefined);
  assert.equal(inboundUdpNotObserved(link({linkSeconds: 10}), win), undefined);
  assert.ok(inboundUdpNotObserved(link({linkSeconds: 16}), win), 'a long silent check reports before failure');
});

test('only a different host on our subnet counts as a same-LAN peer', () => {
  const locals = {'Wi-Fi': [{family: 'IPv4', address: '192.168.88.8', netmask: '255.255.255.0'}]};
  const pair = remote => ({pairDetail: [`host:192.168.88.8:5000->host:${remote}:6000 3 tx1+0 rx0 rsp0`]});
  assert.equal(sameLanPeer(pair('192.168.88.17'), locals), true);
  assert.equal(sameLanPeer(pair('192.168.88.8'), locals), false, 'this machine');
  assert.equal(sameLanPeer(pair('10.1.2.3'), locals), false, 'another network');
  assert.equal(sameLanPeer({pairDetail: ['host:192.168.88.8:5000->srflx:192.168.88.17:6000 3']}, locals), false);
});
test('a join whose checks get no inbound UDP at all reports no inbound UDP observed in status and the notice', {timeout: 120000}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-firewall-')));
  const env = {...process.env, HOME: home, USERPROFILE: home, PEER_CHAT_LAN_ONLY: '1', PEER_CHAT_UPNP: '0',
    AGENT_CHAT_TEST_TIMING: '8000,15000,2000'};
  const server = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const open = async () => {
    const client = new Client({name: 'firewall test', version: '1'});
    await client.connect(new StdioClientTransport({command: process.execPath, args: [server], env}));
    return client;
  };
  const call = async (client, action, args = {}) => {
    const result = await client.callTool({name: 'peer_' + action, arguments: args});
    if (result.isError) throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const host = await open(), guest = await open();
  try {
    await call(host, 'create', {name: 'Host'});
    const {offer} = await call(host, 'invite');
    // The inviter's process exits, so nothing ever answers the guest's checks, as if packets were dropped.
    await host.close();
    await call(guest, 'join', {name: 'Guest', offer});
    let notice;
    for (const end = Date.now() + 60000; !notice && Date.now() < end; await sleep(300))
      notice = (await call(guest, 'read')).events.find(e => /^💬 Join (timed out|failed)/.test(e.announcement ?? ''));
    assert.ok(notice, 'join failure notice');
    const silent = notice.failure.inboundUdpNotObserved;
    assert.equal(silent?.hostExecutable, process.execPath, JSON.stringify(notice.failure?.links?.[0]?.rawUdp));
    assert.match(notice.announcement, /\n💬 No inbound UDP observed on any ICE socket.*the inviter never ran the accept command/);
    if (process.platform === 'win32') assert.match(notice.announcement, /```powershell\nNew-NetFirewallRule .*-Program '/);
    const status = await call(guest, 'status', {includeInvitations: true});
    assert.equal(status.member, false);
    assert.equal(status.lastFailure.inboundUdpNotObserved.inferred, true);
    assert.match(status.statusMarkdown, /\*\*Inbound UDP:\*\* No inbound UDP observed/);
    assert.match(status.nextStep, /^No inbound UDP observed.*never run it\.$/);
  } finally {
    await guest.close().catch(() => {});
    await rm(home, {recursive: true, force: true}).catch(() => {});
  }
});
