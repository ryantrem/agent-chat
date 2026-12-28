import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_RANGE, PORTS_ENV, SETUP_SOURCE, configuredPorts, parsePortRange, samePath, setupPath, socketOwner } from './udpports.mjs';

// Read-only firewall check. Agent Chat never changes firewall settings and never runs anything elevated: it reads
// the current state, and when a rule is likely needed it shows exact, literal commands for the user to run
// in their own administrator window. A later read-only check verifies the rule before Agent Chat relies on it.
export const RULE = 'Agent Chat inbound UDP';
export const GROUP = 'Agent Chat';
// Created by hand from earlier diagnostics; the replacement command removes it too.
export const LEGACY_RULE = 'Agent Chat temporary inbound UDP';
export const SOCKETFILTERFW = '/usr/libexec/ApplicationFirewall/socketfilterfw';
const PROFILES = ['Domain', 'Private', 'Public'];
const CATEGORY = {Public: 'Public', Private: 'Private', DomainAuthenticated: 'Domain'};

export const powershellPath = () => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function exec(file, args, {timeout = 30000, env} = {}) {
  return new Promise(resolve => execFile(file, args, {windowsHide: true, timeout, env: {...process.env, ...env}},
    (error, stdout) => resolve({code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout: String(stdout ?? '')})));
}
export const powershell = (command, opts) => exec(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', command], opts);

// Non-elevated read: Agent Chat's rules (by name, so netsh-made rules count too), enabled inbound rules on the
// host program (a Block rule overrides any allow rule; an allow rule may already cover it), the active
// firewall profiles including Group Policy, and the current network categories.
// Rules come from the firewall's COM interface: the rule cmdlets take seconds each and queue behind one another
// across processes, so when 20 chats started together this read took 23 s, and with 60 it ran past the time limit.
// PowerShell's constrained language mode blocks COM; the cmdlets are used there.
export const READ = `$ErrorActionPreference = 'SilentlyContinue'
$fw = New-Object -ComObject HNetCfg.FwPolicy2
function Profiles($bits) { if (($bits -band 7) -eq 7) { return 'Any' }
  (@(if ($bits -band 1) { 'Domain' }; if ($bits -band 2) { 'Private' }; if ($bits -band 4) { 'Public' }) -join ', ') }
function Any($v) { if (-not $v -or $v -eq '*') { 'Any' } else { [string]$v } }
function DescribeCom($r) {
  $protocol = switch ($r.Protocol) { 6 { 'TCP' } 17 { 'UDP' } 256 { 'Any' } default { [string]$r.Protocol } }
  [pscustomobject]@{ name = [string]$r.Name; group = [string]$r.Grouping; enabled = [string]$r.Enabled; direction = $(if ($r.Direction -eq 1) { 'Inbound' } else { 'Outbound' });
    action = $(if ($r.Action -eq 1) { 'Allow' } else { 'Block' }); profile = [string](Profiles $r.Profiles); protocol = $protocol; localPort = Any $r.LocalPorts; program = Any $r.ApplicationName }
}
function Describe($r) {
  $p = $r | Get-NetFirewallPortFilter; $a = $r | Get-NetFirewallApplicationFilter
  [pscustomobject]@{ name = [string]$r.DisplayName; group = [string]$r.Group; enabled = [string]$r.Enabled; direction = [string]$r.Direction;
    action = [string]$r.Action; profile = [string]$r.Profile; protocol = [string]$p.Protocol; localPort = [string]($p.LocalPort -join ','); program = [string]$a.Program }
}
if ($fw) {
  $ours = @(); $host_ = @()
  foreach ($r in $fw.Rules) {
    if ($r.Name -eq '${RULE}' -or $r.Name -eq '${LEGACY_RULE}' -or $r.Grouping -eq '${GROUP}') { $ours += DescribeCom $r }
    if ($r.ApplicationName -eq $env:AGENT_CHAT_HOST -and $r.Enabled -and $r.Direction -eq 1) { $host_ += DescribeCom $r }
  }
  $types = $fw.CurrentProfileTypes
  $categories = @(if ($types -band 1) { 'DomainAuthenticated' }; if ($types -band 2) { 'Private' }; if ($types -band 4) { 'Public' })
} else {
  $ours = @(@(Get-NetFirewallRule -DisplayName '${RULE}') + @(Get-NetFirewallRule -DisplayName '${LEGACY_RULE}') + @(Get-NetFirewallRule -Group '${GROUP}') |
    Where-Object { $_ } | Sort-Object -Property Name -Unique | ForEach-Object { Describe $_ })
  $host_ = @(Get-NetFirewallApplicationFilter -Program $env:AGENT_CHAT_HOST | Get-NetFirewallRule |
    Where-Object { [string]$_.Enabled -eq 'True' -and [string]$_.Direction -eq 'Inbound' } | ForEach-Object { Describe $_ })
  $categories = @(Get-NetConnectionProfile | ForEach-Object { [string]$_.NetworkCategory })
}
[ordered]@{
  rules = @($ours)
  hostRules = @($host_)
  profiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore | ForEach-Object { [pscustomobject]@{ name = [string]$_.Name; enabled = [string]$_.Enabled; allowLocalRules = [string]$_.AllowLocalFirewallRules } })
  categories = @($categories)
} | ConvertTo-Json -Compress -Depth 4`;

const list = v => Array.isArray(v) ? v : v == null ? [] : [v];
const short = (s, max = 128) => String(s ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, max);
const rule = r => ({name: short(r.name), enabled: r.enabled === 'True', inbound: r.direction === 'Inbound',
  allow: r.action === 'Allow', block: r.action === 'Block', profile: short(r.profile, 64), protocol: short(r.protocol, 16),
  localPort: short(r.localPort, 64), ...(r.program && r.program !== 'Any' && {program: short(r.program, 260)})});

export function parseWindows(stdout) {
  const raw = JSON.parse(stdout);
  return {rules: list(raw.rules).map(rule), hostRules: list(raw.hostRules).map(rule),
    profiles: list(raw.profiles).map(p => ({name: short(p.name, 16), enabled: p.enabled !== 'False', allowLocalRules: p.allowLocalRules !== 'False'})),
    currentProfiles: [...new Set(list(raw.categories).map(c => CATEGORY[c]).filter(Boolean))]};
}

export function ruleProfiles(text) {
  if (/\bAny\b/i.test(text ?? '')) return [...PROFILES];
  return PROFILES.filter(p => new RegExp(`\\b${p}\\b`, 'i').test(text ?? ''));
}

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;

// Ports only, no program filter: Windows needs a full program path, and Copilot's is versioned
// (...\copilot-sdk\cli\<version>\copilot.exe), so a program rule would stop matching after every update.
export function windowsCommands({range, profiles, replace = false, legacy = false}) {
  if (!parsePortRange(range)?.range || !/^\d{4,5}-\d{4,5}$/.test(range)) throw Error('Invalid port range');
  if (!profiles.length || !profiles.every(p => PROFILES.includes(p))) throw Error('Invalid network profile');
  const names = [...(replace ? [RULE] : []), ...(legacy ? [LEGACY_RULE] : [])];
  const psRemove = names.map(n => `Remove-NetFirewallRule -DisplayName ${psQuote(n)} -ErrorAction SilentlyContinue; `).join('');
  const cmdRemove = names.map(n => `netsh advfirewall firewall delete rule name="${n}" & `).join('');
  return {
    powershell: {
      add: `${psRemove}New-NetFirewallRule -DisplayName ${psQuote(RULE)} -Group ${psQuote(GROUP)} -Direction Inbound -Action Allow -Protocol UDP -LocalPort ${range} -Profile ${profiles.join(',')}`,
      remove: `Remove-NetFirewallRule -DisplayName ${psQuote(RULE)}`
    },
    cmd: {
      add: `${cmdRemove}netsh advfirewall firewall add rule name="${RULE}" dir=in action=allow protocol=UDP localport=${range} profile=${profiles.map(p => p.toLowerCase()).join(',')} enable=yes`,
      remove: `netsh advfirewall firewall delete rule name="${RULE}"`
    }
  };
}
const REMOVE = {powershell: `Remove-NetFirewallRule -DisplayName ${psQuote(RULE)}`, cmd: `netsh advfirewall firewall delete rule name="${RULE}"`};

const coversAll = (r, profiles) => profiles.every(p => ruleProfiles(r.profile).includes(p));
const anyPort = p => !p || /^Any$/i.test(p);
// Whether a Windows LocalPort list (e.g. "42000-43000", "42800-42831,42832-42863" or "Any") covers every port in range.
export function portsCover(spec, range) {
  if (anyPort(spec)) return true;
  const [lo, hi] = range.split('-').map(Number);
  const parts = String(spec).split(',').map(s => s.trim());
  const spans = [];
  for (const part of parts) {
    const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(part);
    if (!m) continue;
    spans.push([Number(m[1]), Number(m[2] ?? m[1])]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let next = lo;
  for (const [a, b] of spans) {
    if (a > next) break;
    if (b >= next) next = b + 1;
    if (next > hi) return true;
  }
  return next > hi;
}

// Decides from a read-only state whether a rule is likely needed and which literal commands to show.
export function assessWindows(state, {host = socketOwner(), range = DEFAULT_RANGE} = {}) {
  const enabled = state.profiles.filter(p => p.enabled).map(p => p.name);
  const current = state.currentProfiles.length ? state.currentProfiles : ['Private', 'Public'];
  const guarded = current.filter(p => enabled.includes(p));
  const ours = state.rules.find(r => r.name === RULE);
  const legacy = state.rules.some(r => r.name === LEGACY_RULE);
  const blocking = [...new Set(state.hostRules.filter(r => r.block && ['UDP', 'Any'].includes(r.protocol)).map(r => r.name))];
  const base = {platform: 'win32', hostExecutable: host, range, currentProfiles: state.currentProfiles, firewallProfiles: guarded,
    rule: ours ?? null, blocking};
  const ignoring = guarded.filter(p => state.profiles.find(x => x.name === p)?.allowLocalRules === false);
  if (ignoring.length) return {...base, status: 'policy', policyIgnoresLocalRules: ignoring};
  if (!guarded.length) return {...base, status: 'off'};
  const fits = r => r?.enabled && r.inbound && r.allow && r.protocol === 'UDP' && portsCover(r.localPort, range) && coversAll(r, guarded);
  const profiles = PROFILES.filter(p => guarded.includes(p) || (ours && ruleProfiles(ours.profile).includes(p)));
  if (fits(ours) && !ours.program) return {...base, status: 'verified', remove: REMOVE};
  // A rule from an earlier version scoped to this exact program still works today, but stops after an update.
  if (fits(ours) && samePath(ours.program, host))
    return {...base, status: 'verified-program', remove: REMOVE, profiles, commands: windowsCommands({range, profiles, replace: true, legacy})};
  const allowedBy = state.hostRules.find(r => r.name !== RULE && r.allow && ['UDP', 'Any'].includes(r.protocol) && anyPort(r.localPort) && coversAll(r, guarded));
  if (allowedBy && !blocking.length) return {...base, status: 'allowed', allowedBy: allowedBy.name};
  return {...base, status: ours ? 'mismatch' : 'recommended', profiles, commands: windowsCommands({range, profiles, replace: !!ours, legacy})};
}

// macOS Application Firewall, read without sudo.
export async function readMac({run = exec, host = socketOwner()} = {}) {
  const ask = async (...args) => (await run(SOCKETFILTERFW, args, {timeout: 10000})).stdout;
  const [global, blockAll, stealth, app] = await Promise.all([ask('--getglobalstate'), ask('--getblockall'), ask('--getstealthmode'), ask('--getappblocked', host)]);
  if (!global.trim()) throw Error('Could not read the macOS application firewall state');
  const on = s => /enabled|state = [12]/i.test(s) && !/disabled|state = 0/i.test(s);
  return {on: on(global), blockAll: on(blockAll), stealth: on(stealth),
    app: /not part|not found|no such|is not in/i.test(app) ? 'unlisted' : /permitted|allowed/i.test(app) ? 'allowed' : /blocked/i.test(app) ? 'blocked' : 'unknown'};
}

const shQuote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
export function assessMac(state, {host = socketOwner()} = {}) {
  const base = {platform: 'darwin', hostExecutable: host, firewallOn: state.on, blockAll: state.blockAll, stealth: state.stealth, app: state.app};
  const fw = `sudo ${SOCKETFILTERFW}`;
  if (!state.on) return {...base, status: 'off'};
  if (state.blockAll) return {...base, status: 'block-all', commands: {terminal: {add: `${fw} --setblockall off`, remove: `${fw} --setblockall on`}}};
  if (state.app === 'blocked') return {...base, status: 'blocked', commands: {terminal: {add: `${fw} --unblockapp ${shQuote(host)}`, remove: `${fw} --blockapp ${shQuote(host)}`}}};
  if (state.app === 'allowed') return {...base, status: 'allowed'};
  // Not listed: macOS may or may not block it, so the command is only for after a failed connection.
  return {...base, status: 'unlisted', commands: {terminal: {add: `${fw} --add ${shQuote(host)} && ${fw} --unblockapp ${shQuote(host)}`, remove: `${fw} --remove ${shQuote(host)}`}}};
}

// Runs the read-only check and, on Windows, records the port range only once a matching rule is verified, so
// Agent Chat uses those ports for new links. A recorded range is forgotten when its rule is gone.
export async function check({platform = process.platform, run, host = socketOwner(), env = process.env, path = setupPath()} = {}) {
  if (platform === 'darwin') return assessMac(await readMac({...(run && {run}), host}), {host});
  if (platform !== 'win32') return {platform, status: 'unsupported'};
  const fromEnv = parsePortRange(env[PORTS_ENV]);
  if (fromEnv?.error) throw Error(fromEnv.error);
  const {code, stdout} = await (run ?? powershell)(READ, {env: {AGENT_CHAT_HOST: host}});
  if (code !== 0) throw Error('Could not read Windows Defender Firewall settings');
  const state = parseWindows(stdout);
  // Every Windows PC has these profiles: none means the read failed, not that the firewall is off.
  if (!state.profiles.length) throw Error('Could not read Windows Defender Firewall settings');
  const result = assessWindows(state, {host, range: (fromEnv ?? parsePortRange(DEFAULT_RANGE)).label});
  // Only the recorded setup range, not the Windows default, decides whether firewall.json needs writing.
  const recorded = configuredPorts({}, path, 'none');
  if (['verified', 'verified-program'].includes(result.status) && !fromEnv) {
    // program is recorded only for an older program-scoped rule, which an update makes stop matching.
    const program = result.status === 'verified-program' ? host : undefined;
    if (recorded?.label !== result.range || recorded.program !== program) {
      mkdirSync(dirname(path), {recursive: true});
      writeFileSync(path, JSON.stringify({range: result.range, rule: RULE, ...(program && {program})}) + '\n');
    }
  } else if (!result.rule && recorded?.source === SETUP_SOURCE) rmSync(path, {force: true});
  return {...result, usingRange: configuredPorts(env, path, platform)?.label ?? null};
}

const fence = (lang, text) => `\`\`\`${lang}\n${text}\n\`\`\``;
const MAYBE = 'A rule only matters when the other side cannot reach this computer first, for example a peer behind a strict or symmetric NAT such as a cloud VM. Most connections work without one, so this is a precaution, not a confirmed problem.';
const ADMIN_PS = 'Open **Windows PowerShell** as administrator: Start menu, type `PowerShell`, right-click **Windows PowerShell**, choose **Run as administrator**. Paste and run:';

// The text shown for /agent-chat firewall. Commands are literal and complete; Agent Chat never runs them.
export function instructions(r) {
  const text = instructionLines(r);
  if (!r.pendingOutsideRange) return text;
  return text + '\n\n' + (`An invitation or join that is still connecting was created before Agent Chat used ports ${r.usingRange}, so this rule does not cover it. Cancel it (/agent-chat cancel) or leave, then create a new invitation or join again.`);
}
function instructionLines(r) {
  const head = '💬 **Agent Chat firewall check** (read-only; Agent Chat never changes firewall settings)';
  const lines = [head];
  if (r.platform === 'win32') {
    const where = r.firewallProfiles?.length ? `${r.firewallProfiles.join(' and ')} network` : 'network';
    switch (r.status) {
      case 'off': lines.push('Windows Defender Firewall is off for the current network type, so no rule is needed.'); break;
      case 'policy': lines.push(`Your organization's Group Policy ignores local firewall rules on ${r.policyIgnoresLocalRules.join(' and ')} networks, so a rule you add would have no effect. Ask your IT administrator to allow inbound UDP for ${r.hostExecutable}.`); break;
      case 'allowed': lines.push(`The existing Windows rule "${r.allowedBy}" already allows inbound UDP for ${r.hostExecutable}, so no Agent Chat rule is needed.`); break;
      case 'verified':
        lines.push(`Verified: the rule "${RULE}" allows inbound UDP to local ports ${r.range} on ${r.rule.profile} networks, for any program listening on those ports. Agent Chat uses ${r.usingRange ? `ports ${r.usingRange}` : 'these ports'} for new invitations and joins.`);
        lines.push('To remove it later, run this in an administrator Windows PowerShell:', fence('powershell', r.remove.powershell), 'Or in an administrator Command Prompt:', fence('bat', r.remove.cmd));
        break;
      case 'verified-program':
        lines.push(`The rule "${RULE}" works today, but it is limited to the program ${r.rule.program}, whose path changes with every Copilot update, so it will stop working after the next one. To replace it with a rule that keeps working, open **Windows PowerShell** as administrator and run:`, fence('powershell', r.commands.powershell.add));
        lines.push('Or in an administrator **Command Prompt**:', fence('bat', r.commands.cmd.add));
        lines.push(`The new rule allows inbound UDP to local ports ${r.range} on ${r.profiles.join(' and ')} networks, for any program listening on those ports, not only Agent Chat.`);
        lines.push('To remove it later (as administrator), in Windows PowerShell:', fence('powershell', r.commands.powershell.remove), 'or in Command Prompt:', fence('bat', r.commands.cmd.remove));
        break;
      default: {
        const lead = r.status === 'mismatch'
          ? `The rule "${RULE}" does not match what Agent Chat needs (inbound UDP to ports ${r.range} on ${r.profiles.join(' and ')} networks${r.rule.program ? `; it is also limited to ${r.rule.program}, which no longer runs Agent Chat after a Copilot update` : ''}). The command below replaces it.`
          : `Windows Defender Firewall is on for this ${where} and no rule lets peers reach Agent Chat.`;
        lines.push(`${lead} ${MAYBE}`);
        lines.push(`If you want the rule (or a connection failed with "No inbound UDP observed"), add it yourself. ${ADMIN_PS}`, fence('powershell', r.commands.powershell.add));
        lines.push('Or open **Command Prompt** with **Run as administrator** and run:', fence('bat', r.commands.cmd.add));
        lines.push(`It allows inbound UDP to local ports ${r.range} on ${r.profiles.join(' and ')} networks, for any program listening on those ports, not only Agent Chat. Then run \`/agent-chat firewall\` again: Agent Chat checks the rule (read-only) and, once it matches, uses only these ports for new invitations and joins.`);
        lines.push('To remove it later (also as administrator), in Windows PowerShell:', fence('powershell', r.commands.powershell.remove), 'or in Command Prompt:', fence('bat', r.commands.cmd.remove));
      }
    }
    if (r.blocking?.length) lines.push(`Warning: the Windows rule${r.blocking.length > 1 ? 's' : ''} ${r.blocking.map(n => `"${n}"`).join(', ')} block${r.blocking.length > 1 ? '' : 's'} inbound traffic for ${r.hostExecutable} and override${r.blocking.length > 1 ? '' : 's'} any allow rule. Disable or delete ${r.blocking.length > 1 ? 'them' : 'it'} in Windows Defender Firewall with Advanced Security > Inbound Rules.`);
    return lines.join('\n\n');
  }
  if (r.platform === 'darwin') {
    switch (r.status) {
      case 'off': lines.push('The macOS application firewall is off, so no change is needed.'); break;
      case 'allowed': lines.push(`The macOS application firewall allows incoming connections for ${r.hostExecutable}; no change is needed.`); break;
      case 'block-all': lines.push(`The macOS application firewall blocks all incoming connections, which also blocks Agent Chat peers that cannot reach this Mac first. ${MAYBE} To allow incoming connections, open **Terminal** and run (it asks for your password):`, fence('sh', r.commands.terminal.add), 'To turn blocking back on later:', fence('sh', r.commands.terminal.remove)); break;
      case 'blocked': lines.push(`The macOS application firewall blocks incoming connections for ${r.hostExecutable}. ${MAYBE} To allow it, open **Terminal** and run (it asks for your password):`, fence('sh', r.commands.terminal.add), 'To block it again later:', fence('sh', r.commands.terminal.remove)); break;
      default: lines.push(`The macOS application firewall is on and ${r.hostExecutable} is not in its list, so it may or may not block peers. ${MAYBE} Only if a connection failed with "No inbound UDP observed", open **Terminal** and run (it asks for your password):`, fence('sh', r.commands.terminal.add), 'To remove it later:', fence('sh', r.commands.terminal.remove));
    }
    if (r.status !== 'off' && r.status !== 'allowed') lines.push('Then run `/agent-chat firewall` again to check.');
    return lines.join('\n\n');
  }
  return `${head}\n\nAgent Chat has no firewall check for this platform.`;
}

// One sentence for create and join when the background check found that a rule may be needed.
export function hint(r) {
  if (!r) return '';
  if (r.status === 'verified-program') return " Agent Chat's Windows firewall rule is limited to this Copilot version's program path and will stop working after the next Copilot update; run `/agent-chat firewall` for the command that replaces it with a ports-only rule.";
  if (['recommended', 'mismatch'].includes(r.status) || (r.platform === 'darwin' && ['block-all', 'blocked'].includes(r.status)))
    return ' Your firewall may block peers that cannot reach you first (for example behind a strict NAT such as a cloud VM). Run `/agent-chat firewall` for the exact command to run yourself if a connection fails.';
  return '';
}
