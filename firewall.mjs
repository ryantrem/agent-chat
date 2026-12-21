import { execFile } from 'node:child_process';
import { join } from 'node:path';

// Diagnosis only: Agent Chat never changes firewall settings. The cause is inferred, never observed.
export const SILENT_SECONDS = 15;
export const RULE_NAME = 'Agent Chat temporary inbound UDP';

// Reads Windows network profiles without elevation. Resolves [] when unavailable.
export function readNetworkProfiles(platform = process.platform) {
  if (platform !== 'win32') return Promise.resolve([]);
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise(resolve => {
    execFile(shell, ['-NoProfile', '-NonInteractive', '-Command',
      'Get-NetConnectionProfile | ForEach-Object { [pscustomobject]@{interface=$_.InterfaceAlias; category=[string]$_.NetworkCategory} } | ConvertTo-Json -Compress'],
    {windowsHide: true, timeout: 8000}, (error, stdout) => {
      if (error) return resolve([]);
      try {
        const parsed = JSON.parse(stdout || '[]');
        resolve((Array.isArray(parsed) ? parsed : [parsed]).filter(p => typeof p?.interface === 'string')
          .map(p => ({interface: p.interface.slice(0, 64), category: String(p.category).slice(0, 32)})));
      } catch { resolve([]); }
    });
  });
}

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;
const PROFILE = {Public: 'Public', Private: 'Private', DomainAuthenticated: 'Domain'};

// Returns a neutral report when local ICE checks were sent but not one datagram reached any ICE
// socket, after a failure or once checking has run for SILENT_SECONDS without a selected pair.
// It never names the local firewall as the likely cause: that needs proof that the peer received
// our candidates and sent checks to us, and the peer can only report over an already open channel.
export function inboundUdpNotObserved(link, {failed = false, joining = false,
  platform = process.platform, execPath = process.execPath, profiles = [], portRange} = {}) {
  if (!link?.checks || !link.rawUdp?.length || link.selected) return;
  if (link.checks.requestsSent + link.checks.retransmissionsSent === 0) return;
  if (!failed && !(link.stage === 'ICE checks' && link.linkSeconds >= SILENT_SECONDS)) return;
  if (link.rawUdp.some(s => s.rawRx > 0)) return;
  const windows = platform === 'win32';
  const possibleCauses = [
    `a local firewall${windows ? ' (Windows Defender Firewall)' : ''} blocking inbound UDP for the host program`,
    "the peer's packets not reaching this machine (the peer's NAT or firewall, or a router in between)"
  ];
  if (joining) possibleCauses.push('the inviter never ran the accept command, so their side never sent checks');
  const result = {
    inboundUdpNotObserved: true,
    inferred: true,
    possibleCauses,
    // What would make the local firewall the likely cause; only the user can check it on the peer.
    localFirewallEvidence: "the peer's /agent-chat status shows ICE requests sent and raw UDP received from this side",
    hostExecutable: execPath
  };
  if (windows) {
    result.networkProfiles = profiles;
    const current = [...new Set(profiles.map(p => PROFILE[p.category]).filter(Boolean))];
    // Suggested only. The user runs and removes it in an elevated PowerShell; Agent Chat never does.
    // With AGENT_CHAT_UDP_PORTS set, a port rule survives Copilot updates; otherwise scope to the program.
    result.suggestedRule = portRange ? {
      ports: portRange,
      add: `New-NetFirewallRule -DisplayName '${RULE_NAME}' -Direction Inbound -Action Allow -Protocol UDP -LocalPort ${portRange} -Profile ${current.join(',') || 'Private'}`,
      remove: `Remove-NetFirewallRule -DisplayName '${RULE_NAME}'`
    } : {
      add: `New-NetFirewallRule -DisplayName '${RULE_NAME}' -Direction Inbound -Action Allow -Protocol UDP -Program ${psQuote(execPath)} -Profile ${current.join(',') || 'Private'}`,
      remove: `Remove-NetFirewallRule -DisplayName '${RULE_NAME}'`
    };
  }
  return result;
}

export function notObservedText(d) {
  const profiles = d.networkProfiles?.length ? ` Network profile: ${d.networkProfiles.map(p => `${p.interface} ${p.category}`).join(', ')}.` : '';
  const lead = 'No inbound UDP observed on any ICE socket, although local checks were sent. The cause is inferred, not observed.';
  const causes = ` Possible causes: ${d.possibleCauses.join('; or ')}. Host program: ${d.hostExecutable}.`;
  const rule = d.suggestedRule
    ? ` Only if ${d.localFirewallEvidence}, the user may test the temporary rule below and remove it afterwards.` : '';
  const versioned = !d.suggestedRule ? '' : d.suggestedRule.ports
    ? ` The rule allows Agent Chat's configured UDP ports ${d.suggestedRule.ports} for any program on this computer.`
    : ' The program path is versioned and changes when Copilot updates; setting AGENT_CHAT_UDP_PORTS allows a port-based rule instead.';
  return `${lead}${causes}${profiles}${rule}${versioned} Agent Chat never changes firewall settings.`;
}

export function ruleBlock(d) {
  return d.suggestedRule ? `\n\`\`\`powershell\n${d.suggestedRule.add}\n# Remove it when done:\n${d.suggestedRule.remove}\n\`\`\`` : '';
}
