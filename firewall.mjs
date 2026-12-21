import { execFile } from 'node:child_process';
import { DEFAULT_RANGE, SETUP_SOURCE } from './udpports.mjs';
import { join } from 'node:path';

// Diagnosis only; the cause is inferred, never observed. Changes happen only through winfirewall.mjs on request.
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

// Returns a neutral report when local ICE checks were sent but not one datagram reached any ICE
// socket, after a failure or once checking has run for SILENT_SECONDS without a selected pair.
// It never names the local firewall as the likely cause: that needs proof that the peer received
// our candidates and sent checks to us, and the peer can only report over an already open channel.
export function inboundUdpNotObserved(link, {failed = false, joining = false,
  platform = process.platform, execPath = process.execPath, profiles = [], portRange, portSource, setupProgram} = {}) {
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
    // One-click setup: an in-app confirmation, then one Windows administrator prompt. Never run automatically.
    // A setup made for an older Copilot program path no longer applies: offer to renew it.
    const setUp = portSource === SETUP_SOURCE && setupProgram?.toLowerCase() === execPath.toLowerCase();
    result.suggestedAction = setUp
      ? {command: '/agent-chat firewall', ports: portRange, setUp: true}
      : {command: '/agent-chat firewall allow', ports: portRange ?? DEFAULT_RANGE, setUp: false, ...(portSource === SETUP_SOURCE && {renew: true})};
  }
  return result;
}

export function notObservedText(d) {
  const profiles = d.networkProfiles?.length ? ` Network profile: ${d.networkProfiles.map(p => `${p.interface} ${p.category}`).join(', ')}.` : '';
  const lead = 'No inbound UDP observed on any ICE socket, although local checks were sent. The cause is inferred, not observed.';
  const causes = ` Possible causes: ${d.possibleCauses.join('; or ')}. Host program: ${d.hostExecutable}.`;
  const a = d.suggestedAction;
  const action = !a ? ' Agent Chat never changes firewall settings on its own.' : a.setUp
    ? ` Agent Chat's firewall rule for UDP ports ${a.ports} is set up; run \`${a.command}\` to check for a rule or policy that overrides it.`
    : ` If ${d.localFirewallEvidence}, the user can run \`${a.command}\`: after a confirmation here and one Windows administrator prompt, it allows inbound UDP on Agent Chat's ports ${a.ports} for this Copilot program on this network type${a.renew ? ', replacing the rule made for an earlier Copilot version' : ''}. \`/agent-chat firewall remove\` undoes it the same way. Agent Chat never changes firewall settings on its own.`;
  return `${lead}${causes}${profiles}${action}`;
}

export function ruleBlock(d) {
  return d.suggestedAction && !d.suggestedAction.setUp ? `\n\`\`\`text\n${d.suggestedAction.command}\n\`\`\`` : '';
}