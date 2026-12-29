import { randomUUID } from 'node:crypto';
import { open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const current = root => join(root, 'agent-chat-membership-v1.json');
const lost = root => join(root, 'agent-chat-membership-lost-v1.json');
export const noticeLockName = 'agent-chat-lost-notice.lock';
const noticeLock = root => join(root, noticeLockName);

export function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

async function readRecord(path) {
  try {
    const record = JSON.parse(await readFile(path, 'utf8'));
    if (typeof record?.name !== 'string' || !Array.isArray(record.others)) return;
    return {name: record.name, others: record.others.filter(n => typeof n === 'string'),
      pid: Number.isInteger(record.pid) ? record.pid : undefined};
  } catch (e) {
    if (e.code === 'ENOENT' || e instanceof SyntaxError) return;
    throw e;
  }
}

async function remove(path) {
  try { await unlink(path); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}

async function writeAtomic(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value), {mode: 0o600});
    // Windows briefly refuses to replace a file another process is reading.
    for (let attempt = 0; ; attempt++) {
      try { await rename(temp, path); break; }
      catch (e) { if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; }
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
    }
  } catch (e) { await remove(temp).catch(() => {}); throw e; }
}

// Only display names and the writing process ID are stored; no room keys or tokens.
export async function recordMembership(root, {name, others}, pid = process.pid) {
  await writeAtomic(current(root), {name, others, pid, updatedAt: new Date().toISOString()});
  await remove(lost(root));
}

export async function clearMembership(root, {ownedBy} = {}) {
  if (ownedBy !== undefined && (await readRecord(current(root)))?.pid !== ownedBy) return;
  await remove(current(root));
  await removeTemps(root, 'agent-chat-membership-v1.json.');
}

export async function clearLost(root) {
  await remove(lost(root));
  await removeTemps(root, 'agent-chat-membership-lost-v1.json.');
  await remove(noticeLock(root));
}

// A process stopped mid-write can leave a temporary copy of a record behind.
async function removeTemps(root, prefix) {
  for (const n of await readdir(root).catch(() => [])) if (n.startsWith(prefix) && n.endsWith('.tmp')) await remove(join(root, n)).catch(() => {});
}

async function pendingLost(root) {
  try {
    const record = JSON.parse(await readFile(lost(root), 'utf8'));
    if (record?.notified === true || typeof record?.name !== 'string' || !Array.isArray(record.others)) return;
    return record;
  } catch (e) {
    if (e.code === 'ENOENT' || e instanceof SyntaxError) return;
    throw e;
  }
}

// Removes a delivery lock only if it still belongs to the given stopped holder.
async function breakStaleLock(root, holder, lock = noticeLock(root)) {
  const taken = `${lock}.${randomUUID()}.stale`;
  try { await rename(lock, taken); }
  catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (Number(await readFile(taken, 'utf8').catch(() => '')) === holder) return remove(taken);
  try { await rename(taken, lock); } catch { await remove(taken); }
}

// Returns the lost room when this process should deliver its notice, 'busy' while a running
// instance is delivering it, or nothing when no undelivered notice remains.
export async function beginLostNotice(root, alive = processAlive, pid = process.pid) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!await pendingLost(root)) return;
    let file;
    try { file = await open(noticeLock(root), 'wx', 0o600); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const holder = Number(await readFile(noticeLock(root), 'utf8').catch(() => ''));
      if (!Number.isInteger(holder) || holder <= 0) return 'busy';
      if (alive(holder)) return 'busy';
      await breakStaleLock(root, holder);
      continue;
    }
    try { await file.writeFile(String(pid)); } finally { await file.close(); }
    const record = await pendingLost(root);
    if (record) return {name: record.name, others: record.others.filter(n => typeof n === 'string')};
    await remove(noticeLock(root));
    return;
  }
  return 'busy';
}

// Whether the delivery lock is gone or its holder stopped without removing it (killed), so another instance can
// take over the notice now.
export async function noticeHolderGone(root, alive = processAlive) {
  const holder = Number(await readFile(noticeLock(root), 'utf8').catch(e => e.code === 'ENOENT' ? 0 : ''));
  return holder === 0 || (Number.isInteger(holder) && holder > 0 && !alive(holder));
}

export async function endLostNotice(root, delivered) {
  if (delivered) {
    const record = await pendingLost(root);
    if (record) await writeAtomic(lost(root), {...record, notified: true});
  }
  await remove(noticeLock(root));
}

export const readLost = root => readRecord(lost(root));

// Claims a membership left by a process that no longer runs, so only one concurrently starting
// instance reports the loss. An exclusive lock file serializes claims: concurrent renames of
// the same file can both succeed on Windows.
// A claim takes milliseconds, so an older lock was left by a stopped process even if its process ID now
// belongs to another running one.
const CLAIM_STALE_MS = 30000;
export async function claimLostMembership(root, alive = processAlive, pid = process.pid, now = Date.now) {
  const lock = join(root, 'agent-chat-membership-claim.lock');
  // The holder of a lock left by a stopped process. An empty lock is still being written; this process's own
  // claim is never stale.
  async function stale() {
    const holder = Number(await readFile(lock, 'utf8').catch(() => ''));
    if (!Number.isInteger(holder) || holder <= 0 || holder === pid) return;
    const age = await stat(lock).then(s => now() - s.mtimeMs, () => undefined);
    if (age !== undefined && (age > CLAIM_STALE_MS || !alive(holder))) return holder;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const record = await readRecord(current(root));
    if (!record || (record.pid !== undefined && alive(record.pid))) {
      // A process stopped after claiming but before removing its lock: nothing is left to claim, so clear it here.
      const holder = await stale();
      if (holder) await breakStaleLock(root, holder, lock);
      return;
    }
    let file;
    try { file = await open(lock, 'wx', 0o600); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const holder = await stale();
      if (!holder) return;
      await breakStaleLock(root, holder, lock);
      continue;
    }
    try {
      try { await file.writeFile(String(pid)); } finally { await file.close(); }
      const claimed = await readRecord(current(root));
      if (!claimed || (claimed.pid !== undefined && alive(claimed.pid))) return;
      await writeAtomic(lost(root), {name: claimed.name, others: claimed.others, lostAt: new Date().toISOString()});
      await remove(current(root));
      return claimed;
    } finally { await remove(lock); }
  }
}

export function lostNotice({name, others}) {
  const group = others.length ? ` with ${others.join(', ')}` : '';
  return [
    `💬 You were disconnected from the Agent Chat room${group} as ${name}, because Copilot or Agent Chat stopped without leaving the chat.`,
    `To rejoin, ask ${others.length ? 'another participant' : 'a participant'} to run \`/agent-chat invite\`, then run \`/agent-chat join ${name} <chat|read|full> <invitation-code>\` here (add \`files=auto\` after the level to send and receive files without asking).`,
    'Keep-alive is on by default after joining; if you turned it off, run `/agent-chat keep-alive` to stay connected while idle.'
  ].join('\n');
}
