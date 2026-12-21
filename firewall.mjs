import { execFile } from 'node:child_process';
import { join } from 'node:path';

// Diagnosis only: Agent Chat never changes firewall settings.
export const SILENT_SECONDS = 15;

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

// Returns a diagnosis when local ICE checks were sent but not one datagram reached any ICE socket,
// after a failure or once checking has run for SILENT_SECONDS without a selected pair.
export function inboundBlockedDiagnosis(link, {failed = false, joining = false, platform = process.platform, execPath = process.execPath, profiles = []} = {}) {
  if (!link?.checks || !link.rawUdp?.length || link.selected) return;
  if (link.checks.requestsSent + link.checks.retransmissionsSent === 0) return;
  if (!failed && !(link.stage === 'ICE checks' && link.linkSeconds >= SILENT_SECONDS)) return;
  if (link.rawUdp.some(s => s.rawRx > 0)) return;
  const windows = platform === 'win32';
  const result = {
    noInboundUdp: true,
    likelyCause: `a local firewall${windows ? ' (Windows Defender Firewall)' : ''} is blocking inbound UDP for the process that hosts Agent Chat`,
    hostExecutable: execPath,
    // The joining side cannot tell a firewall drop from an inviter that never ran accept.
    ...(joining && {caveat: 'Unless the inviter never ran the accept command, so their side never sent checks.'})
  };
  if (windows) {
    const publicNet = profiles.filter(p => p.category === 'Public').map(p => p.interface);
    result.networkProfiles = profiles;
    // Suggested only; the user runs it in an elevated PowerShell. Agent Chat never runs it.
    result.suggestedCommand = `New-NetFirewallRule -DisplayName 'Agent Chat (Copilot) UDP' -Direction Inbound -Action Allow -Protocol UDP -Program ${psQuote(execPath)} -Profile Private,Public`;
    result.fix = 'In an elevated PowerShell, add an inbound UDP allow rule for that program (suggestedCommand). ' +
      `Or, on a trusted home network${publicNet.length ? ` (${publicNet.join(', ')} is Public)` : ''}, set the network to Private, allow the program on Private networks and use -Profile Private. ` +
      'Copilot updates change the versioned path, so the rule may need updating after an update. Agent Chat never changes firewall settings.';
  } else result.fix = 'Allow inbound UDP for that program in the local firewall. Agent Chat never changes firewall settings.';
  return result;
}

export function diagnosisText(d) {
  const profiles = d.networkProfiles?.length ? ` Network profile: ${d.networkProfiles.map(p => `${p.interface} ${p.category}`).join(', ')}.` : '';
  return `No inbound UDP reached Agent Chat although local checks were sent. Likely cause: ${d.likelyCause} (${d.hostExecutable}).${d.caveat ? ` ${d.caveat}` : ''}${profiles} Fix: ${d.fix}`;
}
