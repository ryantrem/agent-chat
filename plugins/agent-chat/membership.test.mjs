import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beginLostNotice, claimLostMembership, clearLost, clearMembership, endLostNotice, lostNotice, noticeHolderGone, readLost, recordMembership } from './membership.mjs';

const dead = () => false;
async function withRoot(fn) {
  const root = await mkdtemp(join(tmpdir(), 'agent-chat-membership-'));
  try { await fn(root); } finally { await rm(root, {recursive: true, force: true}); }
}

test('a membership left by a stopped process is reported once, even with concurrent claims', () => withRoot(async root => {
  await recordMembership(root, {name: 'MSDevBox1', others: ['Mac']}, 999999);
  const claims = await Promise.all(Array.from({length: 5}, () => claimLostMembership(root, dead)));
  assert.deepEqual(claims.filter(Boolean), [{name: 'MSDevBox1', others: ['Mac'], pid: 999999}]);
  assert.equal(await claimLostMembership(root, dead), undefined);
  assert.deepEqual(await readLost(root), {name: 'MSDevBox1', others: ['Mac'], pid: undefined});
  assert.deepEqual(await readdir(root), ['agent-chat-membership-lost-v1.json']);
}));

test('a claim lock left by a stopped process does not block the claim', () => withRoot(async root => {
  await recordMembership(root, {name: 'A', others: []}, 999999);
  await writeFile(join(root, 'agent-chat-membership-claim.lock'), '999998');
  assert.equal((await claimLostMembership(root, dead))?.name, 'A');
  assert.deepEqual(await readdir(root), ['agent-chat-membership-lost-v1.json']);
}));

// resume.test.mjs: an instance killed after claiming but before removing its lock left it there for good, and a
// later process with the same ID would have skipped the next claim.
test('a claim lock left after the claim is cleared, and an old one does not block a claim', () => withRoot(async root => {
  const lock = join(root, 'agent-chat-membership-claim.lock');
  await writeFile(lock, '999998');
  assert.equal(await claimLostMembership(root, dead), undefined);
  assert.deepEqual(await readdir(root), [], 'nothing to claim, and the stopped holder’s lock is gone');
  await recordMembership(root, {name: 'A', others: []}, 999999);
  await writeFile(lock, '777');
  const running = pid => pid === 777;
  assert.equal(await claimLostMembership(root, running), undefined, 'a recent lock of a running process is respected');
  assert.equal((await claimLostMembership(root, running, process.pid, () => Date.now() + 31000))?.name, 'A', 'an old lock is not');
  assert.deepEqual(await readdir(root), ['agent-chat-membership-lost-v1.json']);
}));

test('no notice after an explicit leave or while the recording process still runs', () => withRoot(async root => {
  await recordMembership(root, {name: 'A', others: []}, 999999);
  await clearMembership(root);
  assert.equal(await claimLostMembership(root, dead), undefined);
  await recordMembership(root, {name: 'A', others: []}, 123);
  assert.equal(await claimLostMembership(root, pid => pid === 123), undefined);
  await clearMembership(root, {ownedBy: 456});
  assert.equal(await claimLostMembership(root, dead) !== undefined, true, 'another instance must not clear the record');
}));

test('rejoining clears the lost marker and only names and a process ID are stored', () => withRoot(async root => {
  await recordMembership(root, {name: 'A', others: ['B']}, 999999);
  await claimLostMembership(root, dead);
  await recordMembership(root, {name: 'A', others: ['B']}, 1);
  assert.equal(await readLost(root), undefined);
  const stored = JSON.parse(await readFile(join(root, 'agent-chat-membership-v1.json'), 'utf8'));
  assert.deepEqual(Object.keys(stored).sort(), ['name', 'others', 'pid', 'updatedAt']);
  await clearLost(root);
}));

test('the notice names participants and the same-name rejoin path', () => {
  const notice = lostNotice({name: 'MSDevBox1', others: ['🍎 Mac', 'Bob']});
  assert.match(notice, /^💬 You were disconnected from the Agent Chat room with 🍎 Mac, Bob as MSDevBox1/);
  assert.match(notice, /`\/agent-chat invite`/);
  assert.match(notice, /`\/agent-chat join MSDevBox1 <chat\|read\|full> <invitation-code>`/);
  assert.match(notice, /`\/agent-chat keep-alive`/);
});

test('a notice stays pending until one delivery is admitted, and a failed or stopped deliverer releases it', () => withRoot(async root => {
  await recordMembership(root, {name: 'MSDevBox1', others: ['Mac']}, 999999);
  await claimLostMembership(root, dead);
  const room = {name: 'MSDevBox1', others: ['Mac']};

  assert.deepEqual(await beginLostNotice(root, () => true, 111), room);
  assert.equal(await beginLostNotice(root, pid => pid === 111, 222), 'busy', 'a running deliverer holds the notice');
  await endLostNotice(root, false);
  assert.deepEqual(await beginLostNotice(root, dead, 222), room, 'a failed send leaves the notice pending');

  assert.deepEqual(await beginLostNotice(root, dead, 333), room, 'a stopped deliverer cannot hold the notice');
  await endLostNotice(root, true);
  assert.equal(await beginLostNotice(root, dead, 444), undefined, 'delivered once');
  assert.deepEqual(await readLost(root), {name: 'MSDevBox1', others: ['Mac'], pid: undefined}, 'status still reports the lost room');
  assert.deepEqual(await readdir(root), ['agent-chat-membership-lost-v1.json']);

  await recordMembership(root, {name: 'MSDevBox1', others: ['Mac']}, 999999);
  await claimLostMembership(root, dead);
  const starts = await Promise.all(Array.from({length: 5}, (_, i) => beginLostNotice(root, pid => pid >= 500, 500 + i)));
  assert.equal(starts.filter(s => typeof s === 'object').length, 1, 'only one concurrent deliverer');
  await clearLost(root);
  assert.deepEqual(await readdir(root), []);
}));

test('a waiting instance can take over the notice from a holder that was killed with the lock held', () => withRoot(async root => {
  assert.equal(await noticeHolderGone(root), true, 'no lock');
  await writeFile(join(root, 'agent-chat-lost-notice.lock'), '4242');
  assert.equal(await noticeHolderGone(root, () => true), false, 'its holder is still delivering');
  assert.equal(await noticeHolderGone(root, pid => pid !== 4242), true, 'its holder is gone');
}));
