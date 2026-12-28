import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { READ, SOCKETFILTERFW, assessMac, assessWindows, check, hint, instructions, parseWindows, powershellPath, readMac, windowsCommands } from './firewallsetup.mjs';

const host = "C:\\Users\\Pat O'Neil\\AppData\\Local\\copilot-sdk\\cli\\1.0.126-4\\copilot.exe";
const ours = (over = {}) => ({name: 'Agent Chat inbound UDP', group: 'Agent Chat', enabled: 'True', direction: 'Inbound', action: 'Allow',
  profile: 'Public', protocol: 'UDP', localPort: '42800-42863', program: 'Any', ...over});
const on = [{name: 'Domain', enabled: 'True', allowLocalRules: 'NotConfigured'}, {name: 'Private', enabled: 'True', allowLocalRules: 'NotConfigured'},
  {name: 'Public', enabled: 'True', allowLocalRules: 'NotConfigured'}];
const state = (over = {}) => parseWindows(JSON.stringify({rules: [], hostRules: [], profiles: on, categories: ['Public'], ...over}));

// A read-only fake: it answers only the exact read script, so any other command fails the test.
function fakeRead(raw) {
  const calls = [];
  const run = async (command, opts) => {
    assert.equal(command, READ, 'only the read-only script may run');
    calls.push(opts.env.AGENT_CHAT_HOST);
    return {code: 0, stdout: JSON.stringify({rules: [], hostRules: [], profiles: on, categories: ['Public'], ...raw()})};
  };
  return {run, calls};
}

test('Agent Chat contains no code that elevates or changes a firewall', () => {
  for (const file of ['firewallsetup.mjs', 'firewall.mjs', 'server.mjs', 'extension.mjs', 'chat.mjs']) {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /RunAs|EncodedCommand|Start-Process|setblockall\s+(on|off)['"`]\s*\]|sudo['"`]\s*,/i, file);
  }
  // Commands only appear as display strings, never as arguments to the runner.
  assert.doesNotMatch(READ, /New-NetFirewallRule|Remove-NetFirewallRule|Set-NetFirewall|netsh/);
});

test('with no rule on a Public network, it shows literal PowerShell and netsh commands for the user to run', () => {
  const r = assessWindows(state(), {host});
  assert.equal(r.status, 'recommended');
  assert.deepEqual(r.profiles, ['Public']);
  assert.equal(r.commands.powershell.add, `New-NetFirewallRule -DisplayName 'Agent Chat inbound UDP' -Group 'Agent Chat' -Direction Inbound -Action Allow -Protocol UDP -LocalPort 42800-42863 -Profile Public`);
  assert.equal(r.commands.cmd.add, `netsh advfirewall firewall add rule name="Agent Chat inbound UDP" dir=in action=allow protocol=UDP localport=42800-42863 profile=public enable=yes`);
  assert.equal(r.commands.powershell.remove, `Remove-NetFirewallRule -DisplayName 'Agent Chat inbound UDP'`);
  assert.equal(r.commands.cmd.remove, 'netsh advfirewall firewall delete rule name="Agent Chat inbound UDP"');
  const text = instructions(r);
  assert.match(text, /^💬 \*\*Agent Chat firewall check\*\* \(read-only; Agent Chat never changes firewall settings\)/);
  assert.match(text, /only matters when the other side cannot reach this computer first.*not a confirmed problem/);
  assert.match(text, /right-click \*\*Windows PowerShell\*\*, choose \*\*Run as administrator\*\*/);
  assert.ok(text.includes('```powershell\n' + r.commands.powershell.add + '\n```'));
  assert.ok(text.includes('```bat\n' + r.commands.cmd.add + '\n```'));
  assert.match(text, /for any program listening on those ports, not only Agent Chat\. Then run `\/agent-chat firewall` again/);
  assert.doesNotMatch(text, /only for|-Program|program=|Copilot update/);
  assert.doesNotMatch(text, /<[^>]+>|\$[A-Za-z]/, 'no placeholders or variables');
  assert.match(hint(r), /Run `\/agent-chat firewall` for the exact command to run yourself/);
});

test('a ports-only rule stays valid across Copilot updates; a program-scoped rule is replaced by a ports-only one', () => {
  // The same ports-only rule matches whatever copilot.exe version runs Agent Chat.
  for (const h of [host, 'C:\\Users\\Pat\\AppData\\Local\\copilot-sdk\\cli\\1.0.130-2\\copilot.exe'])
    assert.equal(assessWindows(state({rules: [ours()]}), {host: h}).status, 'verified');
  // Any port list covering the range matches; one that misses a port does not.
  for (const localPort of ['42000-43000', '42800-42831,42832-42863', '42863,42800-42862', 'Any'])
    assert.equal(assessWindows(state({rules: [ours({localPort})]}), {host}).status, 'verified', localPort);
  for (const localPort of ['42800-42862', '42801-42900', '42800-42830,42832-42863', '50000-50019'])
    assert.equal(assessWindows(state({rules: [ours({localPort})]}), {host}).status, 'mismatch', localPort);
  // A matching rule scoped to the current program still counts, but the check offers the ports-only replacement.
  const scoped = assessWindows(state({rules: [ours({program: host.toUpperCase()})]}), {host});
  assert.equal(scoped.status, 'verified-program');
  assert.match(scoped.commands.powershell.add, /^Remove-NetFirewallRule -DisplayName 'Agent Chat inbound UDP' -ErrorAction SilentlyContinue; New-NetFirewallRule .* -LocalPort 42800-42863 -Profile Public$/);
  assert.match(instructions(scoped), /works today, but it is limited to the program .*stop working after the next one/);
  const fresh = {...assessWindows(state({rules: [ours()]}), {host}), usingRange: '42800-42863'};
  assert.doesNotMatch(instructions(fresh), /still connecting/);
  assert.match(instructions({...fresh, pendingOutsideRange: 1}), /still connecting was created before Agent Chat used ports 42800-42863.*create a new invitation or join again/);
  assert.match(hint(scoped), /ports-only rule/);
  // A rule for an older program path no longer admits anything: replaced, along with a hand-made legacy rule.
  const old = 'C:\\Users\\Pat\\AppData\\Local\\copilot-sdk\\cli\\1.0.120-1\\copilot.exe';
  const r = assessWindows(state({rules: [ours({program: old, profile: 'Private'}), ours({name: 'Agent Chat temporary inbound UDP', group: '', localPort: 'Any'})]}), {host});
  assert.equal(r.status, 'mismatch');
  assert.deepEqual(r.profiles, ['Private', 'Public']);
  assert.match(r.commands.powershell.add, /^Remove-NetFirewallRule -DisplayName 'Agent Chat inbound UDP' -ErrorAction SilentlyContinue; Remove-NetFirewallRule -DisplayName 'Agent Chat temporary inbound UDP' -ErrorAction SilentlyContinue; New-NetFirewallRule .* -Profile Private,Public$/);
  assert.match(r.commands.cmd.add, /^netsh advfirewall firewall delete rule name="Agent Chat inbound UDP" & netsh advfirewall firewall delete rule name="Agent Chat temporary inbound UDP" & netsh advfirewall firewall add rule .*localport=42800-42863 profile=private,public enable=yes$/);
  assert.doesNotMatch(r.commands.powershell.add + r.commands.cmd.add, /-Program|program=/);
  assert.ok(instructions(r).includes(`it is also limited to ${old}, which no longer runs Agent Chat`));
  assert.equal(assessWindows(state({rules: [ours({localPort: '50000-50019'})]}), {host}).status, 'mismatch');
});
test('no command when the firewall is off, policy ignores local rules, or a rule already allows it; Block rules are reported', () => {
  const off = assessWindows(state({profiles: on.map(p => ({...p, enabled: p.name === 'Public' ? 'False' : 'True'}))}), {host});
  assert.equal(off.status, 'off');
  assert.equal(off.commands, undefined);
  assert.equal(hint(off), '');
  const policy = assessWindows(state({profiles: on.map(p => ({...p, allowLocalRules: 'False'}))}), {host});
  assert.equal(policy.status, 'policy');
  assert.equal(policy.commands, undefined);
  assert.match(instructions(policy), /Group Policy ignores local firewall rules on Public networks.*IT administrator/);
  const appRule = {name: 'copilot.exe', group: '', enabled: 'True', direction: 'Inbound', action: 'Allow', profile: 'Any', protocol: 'Any', localPort: 'Any', program: host};
  const allowed = assessWindows(state({hostRules: [appRule]}), {host});
  assert.equal(allowed.status, 'allowed');
  assert.match(instructions(allowed), /existing Windows rule "copilot\.exe" already allows inbound UDP/);
  const blocked = assessWindows(state({hostRules: [appRule, {...appRule, action: 'Block', protocol: 'UDP'}]}), {host});
  assert.equal(blocked.status, 'recommended');
  assert.deepEqual(blocked.blocking, ['copilot.exe']);
  assert.match(instructions(blocked), /Warning: the Windows rule "copilot\.exe" blocks inbound traffic.*override/);
});

test('the range is recorded only after a read-only check verifies the rule, and forgotten when the rule is gone', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-fwcheck-')));
  const path = join(dir, '.agent-chat', 'firewall.json');
  let rules = [];
  const fake = fakeRead(() => ({rules}));
  try {
    assert.equal((await check({platform: 'win32', run: fake.run, host, env: {}, path})).status, 'recommended');
    assert.equal(existsSync(path), false);
    rules = [ours({profile: 'Private, Public'})];
    const verified = await check({platform: 'win32', run: fake.run, host, env: {}, path});
    assert.equal(verified.status, 'verified');
    assert.equal(verified.usingRange, '42800-42863');
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {range: '42800-42863', rule: 'Agent Chat inbound UDP'});
    assert.match(instructions(verified), /Verified: the rule "Agent Chat inbound UDP" allows inbound UDP to local ports 42800-42863.*Agent Chat uses ports 42800-42863/);
    // A disabled rule is not verified and the recorded range stays until the rule is gone.
    rules = [ours({enabled: 'False'})];
    assert.equal((await check({platform: 'win32', run: fake.run, host, env: {}, path})).status, 'mismatch');
    assert.equal(existsSync(path), true);
    rules = [];
    // Without a rule the record is forgotten, but Windows keeps using the default range.
    assert.equal((await check({platform: 'win32', run: fake.run, host, env: {}, path})).usingRange, '42800-42863');
    assert.equal(existsSync(path), false);
    // AGENT_CHAT_UDP_PORTS sets the range in the command and is not recorded.
    const custom = await check({platform: 'win32', run: fake.run, host, env: {AGENT_CHAT_UDP_PORTS: '50000-50019'}, path});
    assert.match(custom.commands.powershell.add, /-LocalPort 50000-50019 /);
    assert.deepEqual(fake.calls.every(h => h === host), true);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('macOS: read-only socketfilterfw checks, and a command only when the firewall actually blocks', async () => {
  const app = "/Users/Pat O'Neil/Library/copilot/1.0/copilot";
  const out = {'--getglobalstate': 'Firewall is enabled. (State = 1)', '--getblockall': 'Firewall has block all state set to disabled.',
    '--getstealthmode': 'Firewall stealth mode is off', '--getappblocked': `The application ${app} is not part of the firewall`};
  const seen = [];
  const run = async (file, args) => { assert.equal(file, SOCKETFILTERFW); assert.match(args[0], /^--get/); seen.push(args); return {code: 0, stdout: out[args[0]]}; };
  const unlisted = assessMac(await readMac({run, host: app}), {host: app});
  assert.equal(unlisted.status, 'unlisted');
  assert.equal(unlisted.commands.terminal.add, `sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add '/Users/Pat O'\\''Neil/Library/copilot/1.0/copilot' && sudo /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp '/Users/Pat O'\\''Neil/Library/copilot/1.0/copilot'`);
  assert.match(instructions(unlisted), /may or may not block peers.*Only if a connection failed with "No inbound UDP observed", open \*\*Terminal\*\*/);
  assert.deepEqual(seen.find(a => a[0] === '--getappblocked'), ['--getappblocked', app]);
  assert.equal(hint(unlisted), '');
  out['--getblockall'] = 'Firewall has block all state set to enabled.';
  const all = assessMac(await readMac({run, host: app}), {host: app});
  assert.equal(all.status, 'block-all');
  assert.equal(all.commands.terminal.add, 'sudo /usr/libexec/ApplicationFirewall/socketfilterfw --setblockall off');
  assert.match(hint(all), /exact command/);
  out['--getblockall'] = 'Firewall has block all state set to disabled.';
  out['--getappblocked'] = `The application ${app} is permitted`;
  assert.equal(assessMac(await readMac({run, host: app}), {host: app}).commands, undefined);
  out['--getglobalstate'] = 'Firewall is disabled. (State = 0)';
  const off = assessMac(await readMac({run, host: app}), {host: app});
  assert.equal(off.status, 'off');
  assert.equal(off.commands, undefined);
  assert.match(instructions(off), /firewall is off, so no change is needed/);
});

const parsePowerShell = script => new Promise((resolve, reject) => execFile(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command',
  '$e = $null; [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$e); $e.Count'],
(error, stdout) => error ? reject(error) : resolve(Number(stdout.trim()))).stdin.end(script));

test('the shown PowerShell parses without running it, and the real read-only check works', {skip: process.platform !== 'win32'}, async () => {
  const c = windowsCommands({range: '42800-42863', profiles: ['Private', 'Public'], replace: true, legacy: true});
  for (const script of [READ, c.powershell.add, c.powershell.remove]) assert.equal(await parsePowerShell(script), 0, script.slice(0, 80));
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-fwreal-')));
  try {
    const r = await check({env: {}, path: join(dir, 'firewall.json')});
    assert.ok(['off', 'policy', 'verified', 'allowed', 'recommended', 'verified-program', 'mismatch'].includes(r.status), r.status);
    assert.equal(r.hostExecutable, process.execPath);
  } finally { await rm(dir, {recursive: true, force: true}); }
});
test('a recorded setup range is used for new links without a restart and shown in status', {timeout: 60000}, async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-fwrange-')));
  const base = 42000 + Math.floor(Math.random() * 400) * 2;
  await mkdir(join(dir, '.agent-chat'), {recursive: true});
  const client = new Client({name: 'firewall test', version: '1'});
  await client.connect(new StdioClientTransport({command: process.execPath, args: [fileURLToPath(new URL('./server.mjs', import.meta.url))],
    // A simulated check, so the real one (which forgets the range when no rule exists here) cannot race the test.
    env: {...process.env, HOME: dir, USERPROFILE: dir, AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0', AGENT_CHAT_UDP_PORTS: '',
      AGENT_CHAT_TEST_FIREWALL: JSON.stringify({state: {platform: 'win32', status: 'off'}})}}));
  const call = async (action, args = {}) => {
    const r = await client.callTool({name: 'agent_chat_' + action, arguments: args});
    if (r.isError) throw Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  try {
    await call('create', {name: 'Host', permission: 'full'});
    // Let the read-only check finish first: with no matching rule it forgets a recorded range.
    if (['win32', 'darwin'].includes(process.platform)) await call('firewall');
    assert.deepEqual((await call('status')).udpPorts, process.platform === 'win32' ? {range: '42800-42863', source: 'Windows default'} : undefined);
    await writeFile(join(dir, '.agent-chat', 'firewall.json'), JSON.stringify({range: `${base}-${base + 1}`}));
    await call('invite');
    const status = await call('status', {includeInvitations: true});
    assert.deepEqual(status.udpPorts, {range: `${base}-${base + 1}`, source: 'firewall setup'});
    assert.match(status.statusMarkdown, new RegExp(`\\*\\*UDP ports:\\*\\* ${base}-${base + 1} \\(verified Windows firewall rule\\)`));
    await call('invite');
    await assert.rejects(call('invite'), new RegExp(`No free UDP port in Agent Chat's firewall port range ${base}-${base + 1}`));
  } finally {
    await client.close().catch(() => {});
    await rm(dir, {recursive: true, force: true}).catch(() => {});
  }
});

test('a firewall hint missed by a fast create is delivered once through agent_chat_read, and an early check is shown inline', {timeout: 60000}, async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-hint-')));
  const state = {platform: 'win32', status: 'recommended'};
  const open = async delayMs => {
    const client = new Client({name: 'hint test', version: '1'});
    const notices = [];
    client.fallbackNotificationHandler = async n => { if (n.method === 'notifications/message') notices.push(n.params.data); };
    await client.connect(new StdioClientTransport({command: process.execPath, args: [fileURLToPath(new URL('./server.mjs', import.meta.url))],
      env: {...process.env, HOME: dir, USERPROFILE: dir, AGENT_CHAT_LAN_ONLY: '1', AGENT_CHAT_UPNP: '0', AGENT_CHAT_UDP_PORTS: '',
        AGENT_CHAT_TEST_FIREWALL: JSON.stringify({delayMs, state})}}));
    const call = async (action, args = {}) => {
      const r = await client.callTool({name: 'agent_chat_' + action, arguments: args});
      if (r.isError) throw Error(r.content[0].text);
      return JSON.parse(r.content[0].text);
    };
    return {client, call, notices};
  };
  const slow = await open(1500), fast = await open(0);
  try {
    const created = await slow.call('create', {name: 'Host', permission: 'full'});
    assert.doesNotMatch(created.nextStep, /agent-chat firewall/, 'the check had not finished yet');
    for (const end = Date.now() + 10000; !slow.notices.includes('inbox-ready') && Date.now() < end;) await new Promise(r => setTimeout(r, 100));
    assert.ok(slow.notices.includes('inbox-ready'), 'the owed hint wakes the client');
    assert.equal((await slow.call('status')).unread, 1, 'status counts it so the desktop wake drains it');
    const {events} = await slow.call('read');
    assert.deepEqual(events.map(e => e.status), ['Firewall check']);
    assert.match(events[0].announcement, /^💬 Your firewall may block peers .*Run `\/agent-chat firewall`/);
    assert.equal((await slow.call('status')).unread, 0);
    assert.equal((await slow.call('read')).events.length, 0, 'delivered once');
    assert.doesNotMatch((await slow.call('invite')).nextStep, /agent-chat firewall/, 'not repeated inline');

    await fast.call('create', {name: 'Guest', permission: 'full'});
    // Once the check has finished, the next create, join or invite reply shows the hint inline instead.
    await new Promise(r => setTimeout(r, 300));
    assert.match((await fast.call('invite')).nextStep, /Run `\/agent-chat firewall`/);
    assert.equal((await fast.call('read')).events.length, 0, 'an inline hint is not delivered again');
  } finally {
    for (const p of [slow, fast]) await p.client.close().catch(() => {});
    await rm(dir, {recursive: true, force: true}).catch(() => {});
  }
});
