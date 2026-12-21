import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { READ, addScript, allow, elevateCommand, plan, powershellPath, readState, remove, removeScript, report, ruleProfiles } from './winfirewall.mjs';

const host = 'C:\\Users\\Pat\\AppData\\Local\\copilot-sdk\\cli\\1.0.126-4\\copilot.exe';
const rule = (over = {}) => ({name: 'Agent Chat inbound UDP', group: 'Agent Chat', enabled: 'True', direction: 'Inbound', action: 'Allow',
  profile: 'Public', protocol: 'UDP', localPort: '42800-42863', program: host, ...over});

// A fake Windows: answers the non-elevated read from `firewall` and applies elevated scripts to it.
function fakeWindows({categories = ['Public'], rules = [], blocking = [], policy = [], uac = 'approve'} = {}) {
  const firewall = {rules: [...rules]};
  const calls = [];
  const run = async (command, opts) => {
    if (command === READ) {
      calls.push({read: opts.env.AGENT_CHAT_HOST});
      return {code: 0, stdout: JSON.stringify({rules: firewall.rules, blocking, policy, categories})};
    }
    const encoded = /'-EncodedCommand','([A-Za-z0-9+/=]+)'/.exec(command)?.[1];
    assert.match(command, /Start-Process -FilePath '.*powershell\.exe' -Verb RunAs /);
    const script = Buffer.from(encoded, 'base64').toString('utf16le');
    calls.push({elevated: script});
    if (uac === 'decline') return {code: 1223, stdout: ''};
    if (uac === 'fail') return {code: 3, stdout: ''};
    firewall.rules = [];
    const added = /-LocalPort (\S+) -Program '((?:[^']|'')+)' -Profile (\S+)/.exec(script);
    if (added) firewall.rules.push(rule({localPort: added[1], program: added[2].replace(/''/g, "'"), profile: added[3].split(',').join(', ')}));
    return {code: 0, stdout: ''};
  };
  return {run, calls, firewall};
}

async function setupDir() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-chat-winfw-')));
  return {dir, path: join(dir, '.peer-chat', 'firewall.json')};
}

test('allow asks in the app first, then elevates once, verifies the rule and records the range', async () => {
  const {dir, path} = await setupDir();
  try {
    const win = fakeWindows({rules: [rule({name: 'Agent Chat temporary inbound UDP', group: '', localPort: 'Any', program: host})]});
    const messages = [];
    const result = await allow({confirm: async m => { messages.push(m); return true; }, run: win.run, host, env: {}, path, platform: 'win32'});
    assert.equal(result.outcome, 'allowed');
    assert.deepEqual([result.range, result.profiles], ['42800-42863', ['Public']]);
    assert.equal(messages.length, 1);
    assert.ok(messages[0].includes(`inbound UDP to local ports 42800-42863 on Public networks, only for the program ${host} (the program that runs Agent Chat and owns its connections)`), messages[0]);
    assert.match(messages[0], /replaces the existing rule "Agent Chat temporary inbound UDP"/);
    assert.match(messages[0], /Windows will then ask for administrator approval\. Remove it anytime with \/agent-chat firewall remove/);
    const elevated = win.calls.filter(c => c.elevated);
    assert.equal(elevated.length, 1, 'exactly one administrator prompt');
    assert.match(elevated[0].elevated, /New-NetFirewallRule -DisplayName 'Agent Chat inbound UDP' -Group 'Agent Chat' .*-Direction Inbound -Action Allow -Protocol UDP -LocalPort 42800-42863 -Program 'C:\\Users\\Pat\\AppData\\Local\\copilot-sdk\\cli\\1\.0\.126-4\\copilot\.exe' -Profile Public -EdgeTraversalPolicy Block/);
    assert.equal(win.calls[0].read, host);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {range: '42800-42863', rule: 'Agent Chat inbound UDP', program: host});
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('nothing changes without both approvals, and policy that ignores local rules stops before asking', async () => {
  const {dir, path} = await setupDir();
  try {
    const declined = fakeWindows();
    assert.equal((await allow({confirm: async () => false, run: declined.run, host, env: {}, path, platform: 'win32'})).outcome, 'declined');
    assert.equal(declined.calls.some(c => c.elevated), false, 'no administrator prompt after an in-app decline');
    // A dismissed or failed dialog resolves to something other than true.
    assert.equal((await allow({confirm: async () => 'yes', run: declined.run, host, env: {}, path, platform: 'win32'})).changed, false);

    const uac = fakeWindows({uac: 'decline'});
    assert.equal((await allow({confirm: async () => true, run: uac.run, host, env: {}, path, platform: 'win32'})).outcome, 'cancelled at the Windows prompt');
    assert.equal(existsSync(path), false);

    const failing = fakeWindows({uac: 'fail'});
    await assert.rejects(allow({confirm: async () => true, run: failing.run, host, env: {}, path, platform: 'win32'}), /administrator command failed/);
    assert.equal(existsSync(path), false);

    let asked = false;
    const managed = fakeWindows({policy: [{name: 'Public', enabled: 'True', allowLocalRules: 'False'}]});
    await assert.rejects(allow({confirm: async () => { asked = true; return true; }, run: managed.run, host, env: {}, path, platform: 'win32'}),
      /Group Policy ignores local firewall rules on Public networks/);
    assert.equal(asked, false);
    await assert.rejects(allow({confirm: async () => true, platform: 'darwin', path}), /only needed on Windows/);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('the rule keeps network types it already covers, uses AGENT_CHAT_UDP_PORTS when set and rejects unsafe input', () => {
  const state = {rules: [{name: 'Agent Chat inbound UDP', managed: true, profile: 'Private'}], currentProfiles: ['Public'], blocking: [], policyIgnoresLocalRules: []};
  assert.deepEqual(plan(state, {}, host), {range: '42800-42863', profiles: ['Private', 'Public'], program: host, replaces: ['Agent Chat inbound UDP']});
  assert.equal(plan({...state, rules: []}, {AGENT_CHAT_UDP_PORTS: '50000-50019'}).range, '50000-50019');
  assert.deepEqual(plan({...state, rules: [], currentProfiles: []}, {}).profiles, ['Private']);
  assert.throws(() => plan(state, {AGENT_CHAT_UDP_PORTS: '80'}), /must be a range/);
  assert.deepEqual(ruleProfiles('Any'), ['Domain', 'Private', 'Public']);
  assert.throws(() => addScript({range: '42800-42863; Remove-Item x', profiles: ['Public'], program: host}), /Invalid port range/);
  assert.throws(() => addScript({range: '42800-42863', profiles: ['Public; x'], program: host}), /Invalid network profile/);
  for (const bad of ['copilot.exe', 'C:\\x\\$(evil).exe', 'C:\\x\\a`b.exe', 'C:\\x\\..\\y.exe', '\\\\server\\share\\copilot.exe', 'C:\\x\\copilot.dll'])
    assert.throws(() => addScript({range: '42800-42863', profiles: ['Public'], program: bad}), /Invalid host program path/, bad);
  assert.match(addScript({range: '42800-42863', profiles: ['Public'], program: "C:\\Users\\Pat O'Neil\\copilot.exe"}), /-Program 'C:\\Users\\Pat O''Neil\\copilot\.exe'/);
});

test('remove is the same one approval plus one administrator prompt, and forgets the range', async () => {
  const {dir, path} = await setupDir();
  try {
    await mkdir(join(dir, '.peer-chat'), {recursive: true});
    await writeFile(path, '{"range":"42800-42863"}');
    const win = fakeWindows({rules: [rule()]});
    const kept = await remove({confirm: async () => false, run: win.run, host, path, platform: 'win32'});
    assert.equal(kept.outcome, 'declined');
    assert.equal(existsSync(path), true);
    let message;
    const removed = await remove({confirm: async m => { message = m; return true; }, run: win.run, host, path, platform: 'win32'});
    assert.equal(removed.outcome, 'removed');
    assert.match(message, /Remove Agent Chat's Windows Defender Firewall rule "Agent Chat inbound UDP"\?[\s\S]*administrator approval/);
    assert.match(win.calls.find(c => c.elevated).elevated, /Get-NetFirewallRule -Group 'Agent Chat'.*\| Remove-NetFirewallRule/);
    assert.equal(existsSync(path), false);
    assert.equal(win.firewall.rules.length, 0);
    // Nothing to remove: no prompts at all.
    const none = await remove({confirm: async () => assert.fail('no prompt expected'), run: win.run, host, path, platform: 'win32'});
    assert.equal(none.outcome, 'no Agent Chat firewall rule');
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('Block rules on the host program are reported because they override any allow rule', async () => {
  const win = fakeWindows({rules: [rule()], blocking: ['copilot.exe']});
  const r = await report({run: win.run, host, platform: 'win32'});
  assert.deepEqual(r.blocking, ['copilot.exe']);
  assert.equal(r.rule.localPort, '42800-42863');
  assert.deepEqual(await report({platform: 'linux'}), {supported: false});
});

test('after a Copilot update the rule is stale, and allow replaces it in place with the same two prompts', async () => {
  const {dir, path} = await setupDir();
  try {
    const old = 'C:\\Users\\Pat\\AppData\\Local\\copilot-sdk\\cli\\1.0.125\\copilot.exe';
    const win = fakeWindows({rules: [rule({program: old})]});
    const before = await report({run: win.run, host, platform: 'win32'});
    assert.equal(before.stale, true);
    assert.equal(before.hostExecutable, host);
    const messages = [];
    const result = await allow({confirm: async m => { messages.push(m); return true; }, run: win.run, host, env: {}, path, platform: 'win32'});
    assert.equal(result.outcome, 'allowed');
    assert.ok(messages[0].includes(`It replaces the rule for ${old}, which no longer matches after a Copilot update.`), messages[0]);
    assert.equal(win.calls.filter(c => c.elevated).length, 1);
    assert.match(win.calls.find(c => c.elevated).elevated, /Get-NetFirewallRule -Group 'Agent Chat'.*\| Remove-NetFirewallRule[\s\S]*New-NetFirewallRule/);
    assert.equal(win.firewall.rules.length, 1, 'no orphaned rule');
    assert.equal(win.firewall.rules[0].program, host);
    assert.equal((await report({run: win.run, host, platform: 'win32'})).stale, false);
  } finally { await rm(dir, {recursive: true, force: true}); }
});
const parsePowerShell = script => new Promise((resolve, reject) => execFile(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command',
  '$e = $null; [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$e); $e.Count'],
(error, stdout) => error ? reject(error) : resolve(Number(stdout.trim()))).stdin.end(script));

test('the generated PowerShell parses, and the real read works without elevation', {skip: process.platform !== 'win32'}, async () => {
  for (const script of [READ, addScript({range: '42800-42863', profiles: ['Private', 'Public'], program: "C:\\Users\\Pat O'Neil\\copilot.exe"}), removeScript(), elevateCommand(removeScript())])
    assert.equal(await parsePowerShell(script), 0, script.slice(0, 80));
  const state = await readState();
  assert.ok(Array.isArray(state.rules) && Array.isArray(state.blocking) && Array.isArray(state.currentProfiles));
});

test('a recorded setup range is used for new links without a restart and shown in status', {timeout: 60000}, async () => {
  const {dir} = await setupDir();
  const base = 42000 + Math.floor(Math.random() * 400) * 2;
  await mkdir(join(dir, '.peer-chat'), {recursive: true});
  const client = new Client({name: 'winfw test', version: '1'});
  await client.connect(new StdioClientTransport({command: process.execPath, args: [fileURLToPath(new URL('./server.mjs', import.meta.url))],
    env: {...process.env, HOME: dir, USERPROFILE: dir, PEER_CHAT_LAN_ONLY: '1', PEER_CHAT_UPNP: '0', AGENT_CHAT_UDP_PORTS: ''}}));
  const call = async (action, args = {}) => {
    const r = await client.callTool({name: 'peer_' + action, arguments: args});
    if (r.isError) throw Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  try {
    await call('create', {name: 'Host'});
    assert.equal((await call('status')).udpPorts, undefined);
    await writeFile(join(dir, '.peer-chat', 'firewall.json'), JSON.stringify({range: `${base}-${base + 1}`}));
    await call('invite');
    const status = await call('status', {includeInvitations: true});
    assert.deepEqual(status.udpPorts, {range: `${base}-${base + 1}`, source: 'firewall setup'});
    assert.match(status.statusMarkdown, new RegExp(`\\*\\*UDP ports:\\*\\* ${base}-${base + 1} \\(Windows firewall setup\\)`));
    await call('invite');
    await assert.rejects(call('invite'), new RegExp(`No free UDP port in Agent Chat's firewall port range ${base}-${base + 1}`));
  } finally {
    await client.close().catch(() => {});
    await rm(dir, {recursive: true, force: true}).catch(() => {});
  }
});
