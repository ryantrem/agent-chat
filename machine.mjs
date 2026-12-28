import { execFile } from 'node:child_process';
import { hostname } from 'node:os';

// The name the user knows this computer by. A Mac's hostname can change with its network, so ask for its ComputerName.
export async function machineName({platform = process.platform, host = hostname, run = execFile} = {}) {
  const named = platform === 'darwin' && await new Promise(resolve => {
    try { run('/usr/sbin/scutil', ['--get', 'ComputerName'], {timeout: 3000}, (e, out) => resolve(e ? '' : out.trim())); }
    catch { resolve(''); }
  });
  try { return named || (platform === 'darwin' ? host().replace(/\.local$/i, '') : host()); } catch {}
}
