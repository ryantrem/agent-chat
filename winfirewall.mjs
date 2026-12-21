import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_RANGE, PORTS_ENV, parsePortRange, setupPath } from './udpports.mjs';

// One-click Windows Defender Firewall setup. It runs only from an explicit /agent-chat firewall request,
// after an in-app confirmation and then Windows' own administrator (UAC) prompt; nothing runs silently.
// The rule requires both Agent Chat's fixed UDP port range and the host program that owns the ICE sockets.
// That program (copilot.exe) has a versioned path, so after a Copilot CLI update the rule is stale: Agent Chat
// detects it and /agent-chat firewall allow replaces it in place with the same two prompts.
export const GROUP = 'Agent Chat';
export const RULE = 'Agent Chat inbound UDP';
// Created by hand from earlier diagnostics; replaced or removed together with the managed rule.
export const LEGACY_RULE = 'Agent Chat temporary inbound UDP';
const PROFILES = ['Domain', 'Private', 'Public'];
const CATEGORY = {Public: 'Public', Private: 'Private', DomainAuthenticated: 'Domain'};
const CANCELLED = 1223;

export const powershellPath = () => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export function powershell(command, {timeout = 30000, env} = {}) {
  return new Promise(resolve => execFile(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', command],
    {windowsHide: true, timeout, env: {...process.env, ...env}},
    (error, stdout) => resolve({code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout: String(stdout ?? '')})));
}

// Non-elevated read of Agent Chat's rules, inbound Block rules on the host program (they override any
// allow rule), Group Policy that ignores local rules, and the current network categories.
export const READ = `$ErrorActionPreference = 'SilentlyContinue'
$rules = @(Get-NetFirewallRule -Group '${GROUP}') + @(Get-NetFirewallRule -DisplayName '${LEGACY_RULE}')
[ordered]@{
  rules = @($rules | Where-Object { $_ } | ForEach-Object {
    $p = $_ | Get-NetFirewallPortFilter; $a = $_ | Get-NetFirewallApplicationFilter
    [pscustomobject]@{ name = [string]$_.DisplayName; group = [string]$_.Group; enabled = [string]$_.Enabled; direction = [string]$_.Direction;
      action = [string]$_.Action; profile = [string]$_.Profile; protocol = [string]$p.Protocol; localPort = [string]($p.LocalPort -join ','); program = [string]$a.Program } })
  blocking = @(Get-NetFirewallApplicationFilter | Where-Object { $_.Program -ieq $env:AGENT_CHAT_HOST } | Get-NetFirewallRule |
    Where-Object { [string]$_.Enabled -eq 'True' -and [string]$_.Direction -eq 'Inbound' -and [string]$_.Action -eq 'Block' } | ForEach-Object { [string]$_.DisplayName })
  policy = @(Get-NetFirewallProfile -PolicyStore ActiveStore | ForEach-Object { [pscustomobject]@{ name = [string]$_.Name; enabled = [string]$_.Enabled; allowLocalRules = [string]$_.AllowLocalFirewallRules } })
  categories = @(Get-NetConnectionProfile | ForEach-Object { [string]$_.NetworkCategory })
} | ConvertTo-Json -Compress -Depth 4`;

const list = v => Array.isArray(v) ? v : v == null ? [] : [v];
const short = (s, max = 128) => String(s ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, max);

export function parseState(stdout) {
  const raw = JSON.parse(stdout);
  const rules = list(raw.rules).map(r => ({name: short(r.name), managed: r.group === GROUP, enabled: r.enabled === 'True',
    inbound: r.direction === 'Inbound', allow: r.action === 'Allow', profile: short(r.profile, 64), protocol: short(r.protocol, 16),
    localPort: short(r.localPort, 64), ...(r.program && r.program !== 'Any' && {program: short(r.program, 260)})}));
  const current = [...new Set(list(raw.categories).map(c => CATEGORY[c]).filter(Boolean))];
  const ignoringLocal = list(raw.policy).filter(p => p.allowLocalRules === 'False' && current.includes(p.name)).map(p => p.name);
  return {rules, blocking: list(raw.blocking).map(n => short(n)), currentProfiles: current, policyIgnoresLocalRules: ignoringLocal};
}

export async function readState({run = powershell, host = process.execPath} = {}) {
  const {code, stdout} = await run(READ, {env: {AGENT_CHAT_HOST: host}});
  if (code !== 0) throw Error('Could not read Windows Defender Firewall settings');
  return parseState(stdout);
}

// Profiles from a rule's Profile text, such as "Private, Public" or "Any".
export function ruleProfiles(text) {
  if (/\bAny\b/i.test(text ?? '')) return [...PROFILES];
  return PROFILES.filter(p => new RegExp(`\\b${p}\\b`, 'i').test(text ?? ''));
}

export const managedRule = state => state.rules.find(r => r.managed && r.name === RULE);
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
// The managed rule when it no longer names this host program, e.g. after a Copilot CLI update.
export function staleRule(state, host = process.execPath) {
  const rule = managedRule(state);
  return rule && !samePath(rule.program, host) ? rule : undefined;
}

// The rule to add: the configured range, on the current network types plus any the managed rule already
// covers, so moving between a home (Private) and a public network needs at most one more approval.
export function plan(state, env = process.env, host = process.execPath) {
  const fromEnv = parsePortRange(env[PORTS_ENV]);
  if (fromEnv?.error) throw Error(fromEnv.error);
  const ports = fromEnv ?? parsePortRange(DEFAULT_RANGE);
  const existing = managedRule(state);
  const profiles = PROFILES.filter(p => state.currentProfiles.includes(p) || ruleProfiles(existing?.profile).includes(p));
  return {range: ports.label, profiles: profiles.length ? profiles : ['Private'], program: host, replaces: state.rules.map(r => r.name)};
}

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;
// An absolute local Windows path to an .exe, with nothing PowerShell or the firewall could misread.
export const validProgram = p => typeof p === 'string' && p.length <= 260 && /^[A-Za-z]:\\[^\0-\x1f"*?<>|`\$]+\.exe$/i.test(p) && !/\\\.\.?(\\|$)/.test(p);

export function addScript({range, profiles, program}) {
  check(/^\d{4,5}-\d{4,5}$/.test(range) && parsePortRange(range)?.range, 'Invalid port range');
  check(profiles.length && profiles.every(p => PROFILES.includes(p)), 'Invalid network profile');
  check(validProgram(program), 'Invalid host program path');
  return `$ErrorActionPreference = 'Stop'
try {
  Get-NetFirewallRule -Group '${GROUP}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  Get-NetFirewallRule -DisplayName '${LEGACY_RULE}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -DisplayName '${RULE}' -Group '${GROUP}' -Description 'Lets Agent Chat peers connect directly. Remove with /agent-chat firewall remove.' -Direction Inbound -Action Allow -Protocol UDP -LocalPort ${range} -Program ${psQuote(program)} -Profile ${profiles.join(',')} -EdgeTraversalPolicy Block | Out-Null
  exit 0
} catch { exit 3 }`;
}

export const removeScript = () => `$ErrorActionPreference = 'Stop'
try {
  Get-NetFirewallRule -Group '${GROUP}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  Get-NetFirewallRule -DisplayName '${LEGACY_RULE}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  exit 0
} catch { exit 3 }`;

// Runs script in a new elevated PowerShell. Windows shows its UAC prompt; declining it changes nothing.
export function elevateCommand(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return `try { $p = Start-Process -FilePath '${powershellPath().replace(/'/g, "''")}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru ` +
    `-ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'; exit $p.ExitCode } ` +
    `catch { $e = $_.Exception; while ($e) { if ($e.NativeErrorCode -eq ${CANCELLED}) { exit ${CANCELLED} }; $e = $e.InnerException }; exit 2 }`;
}

function check(ok, message) { if (!ok) throw Error(message); }

async function elevate(script, run) {
  const {code} = await run(elevateCommand(script), {timeout: 300000});
  if (code === CANCELLED) return 'cancelled';
  check(code === 0, 'Windows Defender Firewall was not changed: the administrator command failed');
  return 'done';
}

const describe = ({range, profiles, program}) => `inbound UDP to local ports ${range} on ${profiles.join(' and ')} networks, only for the program ${program}`;

// confirm(message) must show an in-app dialog and resolve true only on explicit approval. UAC alone is not
// enough: administrators with UAC set to never notify would get no prompt at all.
export async function allow({confirm, run = powershell, host = process.execPath, env = process.env, path = setupPath(), platform = process.platform} = {}) {
  check(platform === 'win32', 'Firewall setup is only needed on Windows.');
  const state = await readState({run, host});
  check(!state.policyIgnoresLocalRules.length, `Your organization's Group Policy ignores local firewall rules on ${state.policyIgnoresLocalRules.join(' and ')} networks, so Agent Chat cannot add one. Ask your IT administrator.`);
  const rule = plan(state, env, host);
  check(validProgram(host), 'Agent Chat cannot scope a firewall rule to this host program path.');
  const stale = staleRule(state, host);
  const replaced = stale ? ` It replaces the rule for ${stale.program ?? 'any program'}, which no longer matches after a Copilot update.` : rule.replaces.length ? ` It replaces the existing rule${rule.replaces.length > 1 ? 's' : ''} ${rule.replaces.map(n => `"${n}"`).join(', ')}.` : '';
  const approved = await confirm(`Allow Agent Chat through Windows Defender Firewall?\n\nThis adds the rule "${RULE}": ${describe(rule)} (the Copilot runtime that runs Agent Chat). ` +
    `Agent Chat uses only these ports for new connections.${replaced} ` +
    `Windows will then ask for administrator approval. Remove it anytime with /agent-chat firewall remove. After a Copilot update you will be asked to renew it.`);
  if (approved !== true) return {changed: false, outcome: 'declined', ...rule};
  if (await elevate(addScript(rule), run) === 'cancelled') return {changed: false, outcome: 'cancelled at the Windows prompt', ...rule};
  const after = await readState({run, host});
  const added = managedRule(after);
  check(added?.enabled && added.allow && added.inbound && added.localPort === rule.range && samePath(added.program, host), 'The firewall rule could not be verified after setup');
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, JSON.stringify({range: rule.range, rule: RULE, program: host}) + '\n');
  return {changed: true, outcome: 'allowed', ...rule, blocking: after.blocking};
}

export async function remove({confirm, run = powershell, host = process.execPath, path = setupPath(), platform = process.platform} = {}) {
  check(platform === 'win32', 'Firewall setup is only used on Windows.');
  const state = await readState({run, host});
  const forget = () => rmSync(path, {force: true});
  if (!state.rules.length) { forget(); return {changed: false, outcome: 'no Agent Chat firewall rule'}; }
  const names = state.rules.map(r => `"${r.name}"`).join(', ');
  const approved = await confirm(`Remove Agent Chat's Windows Defender Firewall rule${state.rules.length > 1 ? 's' : ''} ${names}?\n\n` +
    'Windows will ask for administrator approval. Afterwards Agent Chat uses random ports again, and peers behind some networks may not reach this computer.');
  if (approved !== true) return {changed: false, outcome: 'declined'};
  if (await elevate(removeScript(), run) === 'cancelled') return {changed: false, outcome: 'cancelled at the Windows prompt'};
  check(!(await readState({run, host})).rules.length, 'The firewall rule could not be verified as removed');
  forget();
  return {changed: true, outcome: 'removed'};
}

export async function report({run = powershell, host = process.execPath, platform = process.platform} = {}) {
  if (platform !== 'win32') return {supported: false};
  const state = await readState({run, host});
  return {supported: true, rule: managedRule(state) ?? null, stale: !!staleRule(state, host), hostExecutable: host, otherRules: state.rules.filter(r => r.name !== RULE).map(r => r.name),
    blocking: state.blocking, currentProfiles: state.currentProfiles, policyIgnoresLocalRules: state.policyIgnoresLocalRules};
}
