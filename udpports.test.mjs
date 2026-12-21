import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { inboundUdpNotObserved, notObservedText } from './firewall.mjs';
import { parsePortRange } from './udpports.mjs';

test('the port range is optional and validated', () => {
  assert.equal(parsePortRange(undefined), undefined);
  assert.equal(parsePortRange(' '), undefined);
  assert.deepEqual(parsePortRange('50000-50019'), {range: [50000, 50019], label: '50000-50019'});
  assert.match(parsePortRange('50000').error, /range of 2 to 1000 ports/);
  for (const bad of ['80-90', '50010-50000', '50000-50000', '50000-70000', '1024-9999', 'abc', '50000,50001'])
    assert.match(parsePortRange(bad).error, /AGENT_CHAT_UDP_PORTS must be/, bad);
});

test('with a range, the temporary rule is port based instead of program based', () => {
  const link = {stage: 'ICE checks', linkSeconds: 40, selected: null, checks: {requestsSent: 4, retransmissionsSent: 8}, rawUdp: [{rawRx: 0}]};
  const d = inboundUdpNotObserved(link, {failed: true, platform: 'win32', execPath: 'C:\\x\\copilot.exe',
    profiles: [{interface: 'Wi-Fi', category: 'Public'}], portRange: '50000-50019'});
  assert.equal(d.suggestedRule.add, `New-NetFirewallRule -DisplayName 'Agent Chat temporary inbound UDP' -Direction Inbound -Action Allow -Protocol UDP -LocalPort 50000-50019 -Profile Public`);
  assert.equal(d.suggestedRule.remove, `Remove-NetFirewallRule -DisplayName 'Agent Chat temporary inbound UDP'`);
  assert.match(notObservedText(d), /configured UDP ports 50000-50019/);
  const program = inboundUdpNotObserved(link, {failed: true, platform: 'win32', execPath: 'C:\\x\\copilot.exe'});
  assert.match(program.suggestedRule.add, /-Program 'C:\\x\\copilot\.exe'/);
  assert.match(notObservedText(program), /setting AGENT_CHAT_UDP_PORTS allows a port-based rule/);
});

async function peer(env) {
  const client = new Client({name: 'udp ports test', version: '1'});
  const server = fileURLToPath(new URL('./server.mjs', import.meta.url));
  await client.connect(new StdioClientTransport({command: process.execPath, args: [server], env}));
  const call = async (action, args = {}) => {
    const r = await client.callTool({name: 'peer_' + action, arguments: args});
    if (r.isError) throw Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  return {client, call};
}

test('ICE sockets bind inside the range, peers still connect, and exhaustion fails clearly', {timeout: 120000}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-ports-')));
  const base = {...process.env, HOME: home, USERPROFILE: home, PEER_CHAT_LAN_ONLY: '1', PEER_CHAT_UPNP: '0'};
  // Random base so parallel runs rarely collide; each process gets its own range.
  const start = 41000 + Math.floor(Math.random() * 300) * 30;
  const hostRange = `${start}-${start + 9}`, guestRange = `${start + 10}-${start + 19}`;
  const peers = [];
  try {
    const host = await peer({...base, AGENT_CHAT_UDP_PORTS: hostRange});
    const guest = await peer({...base, AGENT_CHAT_UDP_PORTS: guestRange});
    const plain = await peer(base);
    peers.push(host, guest, plain);
    await host.call('create', {name: 'Host'});
    const status = await host.call('status', {includeInvitations: true});
    assert.deepEqual(status.udpPorts, {range: hostRange});
    assert.match(status.statusMarkdown, new RegExp(`\\*\\*UDP ports:\\*\\* ${hostRange}`));
    await plain.call('create', {name: 'Plain'});
    assert.equal((await plain.call('status')).udpPorts, undefined, 'unset keeps default behavior');

    const {offer} = await host.call('invite');
    const {answer} = await guest.call('join', {name: 'Guest', offer});
    await host.call('accept', {answer});
    const connected = async p => (await p.call('status')).peers.some(x => x.member && x.direct);
    for (const end = Date.now() + 60000; !(await connected(host) && await connected(guest)); await sleep(200))
      assert.ok(Date.now() < end, 'members connect');
    const inRange = (p, [lo, hi]) => p.rawUdp.every(s => { const port = Number(s.socket.split(':').pop()); return port >= lo && port <= hi; });
    const hostPeer = (await host.call('status')).peers.find(p => p.member);
    const guestPeer = (await guest.call('status')).peers.find(p => p.member);
    assert.ok(hostPeer.rawUdp.length && inRange(hostPeer, [start, start + 9]), JSON.stringify(hostPeer.rawUdp));
    assert.ok(guestPeer.rawUdp.length && inRange(guestPeer, [start + 10, start + 19]), JSON.stringify(guestPeer.rawUdp));

    // A two-port range runs out after a few invitations (one socket per interface address).
    const tight = await peer({...base, AGENT_CHAT_UDP_PORTS: `${start + 25}-${start + 26}`});
    peers.push(tight);
    await tight.call('create', {name: 'Tight'});
    let exhausted;
    for (let i = 0; i < 8 && !exhausted; i++) await tight.call('invite').catch(e => { exhausted = e; });
    assert.match(exhausted?.message ?? '', new RegExp(`No free UDP port in AGENT_CHAT_UDP_PORTS=${start + 25}-${start + 26}`));

    const invalid = await peer({...base, AGENT_CHAT_UDP_PORTS: '80'});
    peers.push(invalid);
    await invalid.call('create', {name: 'Invalid'});
    assert.match((await invalid.call('status')).udpPorts.error, /must be a range/);
    await assert.rejects(invalid.call('invite'), /AGENT_CHAT_UDP_PORTS must be/);
  } finally {
    await Promise.all(peers.map(p => p.client.close().catch(() => {})));
    await rm(home, {recursive: true, force: true}).catch(() => {});
  }
});
