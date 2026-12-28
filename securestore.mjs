// Where this machine's Agent Chat signing key is kept: encrypted with Windows DPAPI for the current user, or in the
// macOS Keychain. There is deliberately no other place: without one of these, this agent joins as unverified.
// The key only ever passes through pipes, never through an argument, an environment variable, a log or an error.
import { spawn } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SERVICE = 'Agent Chat identity';
const base64 = value => /^[A-Za-z0-9+/]{16,4096}={0,2}$/.test(value);

// Runs a system tool with `input` on stdin and resolves with {code, out}. The tool gets none of this process's
// tokens. What the tool printed is never put in an error.
function run(file, args, input, timeout) {
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/token|secret|password|api_?key/i.test(k)));
    const child = spawn(file, args, {windowsHide: true, timeout, stdio: ['pipe', 'pipe', 'ignore'], env});
    const parts = [];
    child.once('error', e => reject(Error(`could not start (${e.code ?? 'error'})`)));
    child.stdout.on('data', d => parts.push(d));
    child.stdin.on('error', () => {});
    child.once('close', (code, signal) => signal ? reject(Error('timed out')) : resolve({code, out: Buffer.concat(parts).toString('utf8').trim()}));
    child.stdin.end(input);
  });
}

// The blob is useless without this Windows user's login, so it is safe in a file.
export function windowsStore(timeout = 20000) {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const dpapi = async (method, data) => {
    const {code, out} = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
       try {
         Add-Type -AssemblyName System.Security
         $in=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
         $out=[Security.Cryptography.ProtectedData]::${method}($in,[Text.Encoding]::UTF8.GetBytes('${SERVICE}'),[Security.Cryptography.DataProtectionScope]::CurrentUser)
         [Console]::Out.Write([Convert]::ToBase64String($out))
       } catch { exit 3 }`], data, timeout);
    if (code !== 0 || !base64(out)) throw Error('failed');
    return out;
  };
  const file = (dir, account) => join(dir, `${account}.dpapi`);
  return {
    name: 'Windows data protection (DPAPI)',
    async save(dir, account, secret) { writeFileSync(file(dir, account), await dpapi('Protect', secret), {mode: 0o600}); },
    async load(dir, account) {
      let blob;
      try { blob = readFileSync(file(dir, account), 'utf8').trim(); }
      catch (e) { if (e.code === 'ENOENT') return; throw Error(`could not read the encrypted key (${e.code})`); }
      if (!base64(blob)) throw Error('the encrypted key is damaged');
      return dpapi('Unprotect', blob);
    },
    async remove(dir, account) { rmSync(file(dir, account), {force: true}); }
  };
}

// `security -i` reads its commands from stdin, which keeps the key out of the process list. The item belongs to
// /usr/bin/security, so any program running as this user can read it that way while the Keychain is unlocked.
export function macStore(timeout = 20000, security = '/usr/bin/security') {
  const load = async (dir, account) => {
    const {code, out} = await run(security, ['find-generic-password', '-a', account, '-s', SERVICE, '-w'], '', timeout);
    if (code === 44) return; // errSecItemNotFound
    if (code !== 0 || !base64(out)) throw Error('the Keychain did not return the key (it may be locked)');
    return out;
  };
  return {
    name: 'macOS Keychain',
    load,
    async save(dir, account, secret) {
      if (!/^\d+$/.test(account) || !base64(secret)) throw Error('invalid key');
      await run(security, ['-i'], `add-generic-password -U -a "${account}" -s "${SERVICE}" -w "${secret}"\n`, timeout);
      // Interactive mode does not report a failed command in its exit code, so read the item back.
      if (await load(dir, account) !== secret) throw Error('the Keychain did not store the key');
    },
    async remove(dir, account) {
      const {code} = await run(security, ['delete-generic-password', '-a', account, '-s', SERVICE], '', timeout);
      if (code !== 0 && code !== 44) throw Error('the Keychain did not delete the key');
    }
  };
}

export const systemStore = (platform = process.platform) =>
  platform === 'win32' ? windowsStore() : platform === 'darwin' ? macStore() : undefined;
