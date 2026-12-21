import { execFile } from 'node:child_process';
import { networkInterfaces } from 'node:os';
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

const ipv4 = s => /^(\d{1,3})(\.\d{1,3}){3}$/.test(s);
const toInt = s => s.split('.').reduce((n, part) => (n << 8 | Number(part)) >>> 0, 0);

// True when a pair runs between our host candidate and a peer host candidate on the same subnet
// that is not this machine: then no NAT sits between us, so the peer's checks target us directly.
export function sameLanPeer(link, locals = networkInterfaces()) {
  const own = Object.values(locals).flat().filter(a => a && (a.family === 'IPv4' || a.family === 4));
  for (const detail of link.pairDetail ?? []) {
    const m = /^host:([\d.]+):\d+->host:([\d.]+):\d+/.exec(detail);
    if (!m || !ipv4(m[1]) || !ipv4(m[2])) continue;
    const local = own.find(a => a.address === m[1]);
    if (!local?.netmask || own.some(a => a.address === m[2])) continue;
    const mask = toInt(local.netmask);
    if (((toInt(m[1]) & mask) >>> 0) === ((toInt(m[2]) & mask) >>> 0)) return true;
  }
  return false;
}

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;
const PROFILE = {Public: 'Public', Private: 'Private', DomainAuthenticated: 'Domain'};

// Returns a neutral report when local ICE checks were sent but not one datagram reached any ICE
// socket, after a failure or once checking has run for SILENT_SECONDS without a selected pair.
export function inboundUdpNotObserved(link, {failed = false, joining = false, sameLan = false,
  platform = process.platform, execPath = process.execPath, profiles = []} = {}) {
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
    // Only a same-subnet peer (no NAT between) makes the local firewall the likely cause.
    localFirewallLikely: sameLan,
    hostExecutable: execPath
  };
  if (windows) {
    result.networkProfiles = profiles;
    const current = [...new Set(profiles.map(p => PROFILE[p.category]).filter(Boolean))];
    // Suggested only. The user runs and removes it in an elevated PowerShell; Agent Chat never does.
    result.suggestedRule = {
      add: `New-NetFirewallRule -DisplayName '${RULE_NAME}' -Direction Inbound -Action Allow -Protocol UDP -Program ${psQuote(execPath)} -Profile ${current.join(',') || 'Private'}`,
      remove: `Remove-NetFirewallRule -DisplayName '${RULE_NAME}'`
    };
  }
  return result;
}

export function notObservedText(d) {
  const profiles = d.networkProfiles?.length ? ` Network profile: ${d.networkProfiles.map(p => `${p.interface} ${p.category}`).join(', ')}.` : '';
  const lead = 'No inbound UDP observed on any ICE socket, although local checks were sent. The cause is inferred, not observed.';
  const causes = d.localFirewallLikely
    ? ` The peer is on this machine's local network, so the likely cause is ${d.possibleCauses[0]} (${d.hostExecutable}).`
    : ` Possible causes: ${d.possibleCauses.join('; or ')}. Host program: ${d.hostExecutable}.`;
  const rule = !d.suggestedRule ? '' : d.localFirewallLikely
    ? ' To test, the user may add the temporary rule below and remove it afterwards.'
    : " Only if the peer's /agent-chat status shows ICE requests sent and its own raw UDP received, the user may test the temporary rule below and remove it afterwards.";
  const versioned = d.suggestedRule ? ' The program path is versioned and changes when Copilot updates.' : '';
  return `${lead}${causes}${profiles}${rule}${versioned} Agent Chat never changes firewall settings.`;
}

export function ruleBlock(d) {
  return d.suggestedRule ? `\n\`\`\`powershell\n${d.suggestedRule.add}\n# Remove it when done:\n${d.suggestedRule.remove}\n\`\`\`` : '';
}
