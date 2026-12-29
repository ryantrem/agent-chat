import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Short windows: 1 s idle, 6 s for every approval (margins for a busy machine).
process.env.AGENT_CHAT_TEST_TRANSFER_MS = '1000,6000';
const { transfers } = await import('./transfers.mjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// One sender and several receivers in this process, linked by queued in-memory delivery.
function setup(receivers, {copy} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-chat-transfers-'));
  const sender = {links: [], events: []};
  const deliver = (target, l, data) => setImmediate(() => {
    try { Buffer.isBuffer(data) ? target.chunk(l, data) : target.control(l, structuredClone(data)); }
    catch (e) { console.error('delivery failed', e.message); }
  });
  sender.files = transfers({root: join(dir, 'sender'), send: (l, data) => deliver(l.remote.files, l.back, data),
    event: e => sender.events.push(e), notify() {}, confirmFile: async () => true, filename: n => typeof n === 'string', sessionRoot: async () => dir});
  const out = receivers.map(({name, approveAfter, folder, autoLimit}) => {
    const r = {name, events: [], confirms: 0, notified: 0};
    const session = join(dir, name);
    mkdirSync(session);
    r.files = transfers({root: join(dir, `${name}-data`), send: (l, data) => deliver(sender.files, l.back, data),
      event: e => r.events.push(e), filename: n => typeof n === 'string', sessionRoot: async () => session,
      notify: () => { r.notified++; setTimeout(() => void r.files.review({}), approveAfter); },
      confirmFile: async () => { r.confirms++; return folder ? {folder} : true; }, ...(copy && {copy}),
      ...(autoLimit !== undefined && {autoAccept: (_, size) => size <= autoLimit})});
    const toReceiver = {name, peer: name, open: true, remote: r}, toSender = {name: 'Sender', peer: 'sender', open: true};
    toReceiver.back = toSender;
    toSender.back = toReceiver;
    sender.links.push(toReceiver);
    return r;
  });
  const send = async (bytes) => {
    const path = join(dir, 'source.bin');
    writeFileSync(path, bytes);
    const handle = await open(path);
    try { return await sender.files.transmit(sender.links, handle, 'report.bin', bytes.length, async () => {}, () => {}); }
    finally { await handle.close(); }
  };
  return {dir, receivers: out, send, cleanup: () => rmSync(dir, {recursive: true, force: true})};
}

// Astra review 6: a receiver that approved at once armed its 30 s idle timer, while the sender waits up to 90 s
// for every approval before the first byte, so a second approval after 30 s made the first receiver give up.
test('an early approver waits for a slower one in a group transfer', {timeout: 30000}, async () => {
  const t = setup([{name: 'Quick', approveAfter: 0}, {name: 'Slow', approveAfter: 2500}]);
  try {
    const result = await t.send(Buffer.alloc(200 * 1024, 7));
    assert.equal(result.verified, true);
    await sleep(200);
    for (const r of t.receivers) assert.ok(r.events.some(e => e.path), `${r.name} saved the file`);
  } finally { t.cleanup(); }
});

// Astra review 7: saving to a custom folder copied synchronously before acknowledging the verified file, so a
// slow copy stalled every link and could make the sender report failure for a file that arrived intact.
test('a slow save to a custom folder does not hold the verified acknowledgement', {timeout: 30000}, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'agent-chat-custom-'));
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const copy = async (...args) => { await slow; const { copyFile } = await import('node:fs/promises'); return copyFile(...args); };
  const t = setup([{name: 'Saver', approveAfter: 0, folder}], {copy});
  try {
    // The copy takes longer than the 1 s idle window; the sender still gets its verification.
    const sent = t.send(Buffer.alloc(64 * 1024, 1));
    const result = await Promise.race([sent, sleep(3000).then(() => 'timed out')]);
    assert.equal(result?.verified, true, 'verified while the copy is still running');
    assert.equal(existsSync(join(folder, 'report.bin')), false);
    assert.equal(t.receivers[0].files.list().length, 1, 'still recoverable while saving');
    release();
    for (let end = Date.now() + 5000; !t.receivers[0].events.some(e => e.path); await sleep(50)) assert.ok(Date.now() < end, 'saved');
    assert.equal(existsSync(join(folder, 'report.bin')), true);
    assert.equal(t.receivers[0].files.list().length, 0);
  } finally {
    release();
    t.cleanup();
    rmSync(folder, {recursive: true, force: true});
  }
});

// files=auto: an offer within the limit is accepted and saved to session files with no prompt and no read,
// under a unique name next to an existing file; a larger one still waits for the local user.
test('files=auto saves within the limit without asking; a larger offer still asks', {timeout: 30000}, async () => {
  const t = setup([{name: 'Auto', approveAfter: 0, autoLimit: 100 * 1024}]);
  const [r] = t.receivers;
  try {
    mkdirSync(join(t.dir, 'Auto', 'files'));
    writeFileSync(join(t.dir, 'Auto', 'files', 'report.bin'), 'existing');
    assert.equal((await t.send(Buffer.alloc(64 * 1024, 3))).verified, true);
    for (let end = Date.now() + 5000; !r.events.some(e => e.path); await sleep(50)) assert.ok(Date.now() < end, 'saved');
    assert.equal(r.confirms, 0, 'no confirmation');
    assert.equal(r.notified, 0, 'no file-ready wake for approval');
    assert.equal(r.events.find(e => e.path).path, join(t.dir, 'Auto', 'files', 'report (1).bin'));
    assert.equal(readFileSync(join(t.dir, 'Auto', 'files', 'report.bin'), 'utf8'), 'existing', 'never overwrites');

    assert.equal((await t.send(Buffer.alloc(200 * 1024, 4))).verified, true);
    assert.equal(r.confirms, 1, 'the larger offer asked');
    assert.equal(r.notified, 1);
  } finally { t.cleanup(); }
});
