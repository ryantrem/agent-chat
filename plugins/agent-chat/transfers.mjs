import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, statfsSync, unlinkSync, writeSync } from 'node:fs';
import { copyFile as copyFileAsync } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';

const windowSize = 64 * 1024;
// Tests may shorten these: AGENT_CHAT_TEST_TRANSFER_MS="idle,offerWait".
const [testIdle, testOffer] = process.env.AGENT_CHAT_TEST_TRANSFER_MS?.split(',').map(Number) ?? [];
const idle = testIdle || 30000;
const offerWait = testOffer || 90000;

// copy: how a verified file is copied to a custom folder (exclusive create); replaceable in tests.
// autoAccept(link, size): whether an offer is accepted without asking (the local user's files=auto, within its size
// limit). Such files are always saved to session files, never to a folder anyone else chose.
export function transfers({root, send, event, notify, confirmFile, filename, sessionRoot, copy = copyFileAsync, autoAccept = () => false}) {
  const inbox = join(root, 'inbox');
  const pending = new Map(), receiving = new Set();
  let receipt = 0;

  async function destination() {
    const workspace = await sessionRoot?.();
    if (!workspace || !isAbsolute(workspace) || !lstatSync(workspace).isDirectory())
      throw Error('Receiving session storage unavailable. No file saved.');
    return join(realpathSync.native(workspace), 'files');
  }
  function customFolder(path) {
    if (!isAbsolute(path) || /^[/\\]{2}|[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(path) ||
        (process.platform === 'win32' && !/^[a-z]:[\\/][^:]*$/i.test(path)))
      throw Error('Expected an absolute local folder');
    const dir = resolve(path);
    const info = lstatSync(dir, {bigint: true});
    const canonical = realpathSync.native(dir);
    if (!info.isDirectory() || (process.platform === 'win32' ? canonical.toLowerCase() !== dir.toLowerCase() : canonical !== dir))
      throw Error('Expected an existing folder without links');
    return {dir: canonical, dev: info.dev, ino: info.ino};
  }
  function validateName(name) {
    if (!filename(name) || basename(name) !== name || /[<>:"|?*]|[. ]$/.test(name) ||
        /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name))
      throw Error('Unsafe filename; ask the sender to rename the file.');
  }
  // Asynchronous, so a slow copy to a custom folder never stalls the links. The file stays pending (and
  // recoverable with save) until it is stored.
  async function store(f, dir, custom) {
    if (f.saving) throw Error('This file is already being saved');
    f.saving = true;
    try { return await storeOnce(f, dir, custom); }
    finally { f.saving = false; }
  }
  async function storeOnce(f, dir, custom) {
    const name = f.meta.name;
    validateName(name);
    if (custom) {
      const current = customFolder(dir);
      if (current.dev !== custom.dev || current.ino !== custom.ino) throw Error('Destination changed');
    } else if (!lstatSync(dir, {throwIfNoEntry: false})) mkdirSync(dir, {mode: 0o700});
    if (!lstatSync(dir).isDirectory() || realpathSync.native(dir) !== dir)
      throw Error('Session files must be a directory, not a link');
    const ext = extname(name), stem = name.slice(0, name.length - ext.length);
    for (let n = 0; n < 1000; n++) {
      const path = join(dir, n ? `${stem} (${n})${ext}` : name);
      if (dirname(path) !== dir) throw Error('Invalid filename');
      try {
        if (custom) {
          try {
            await copy(f.path, path, constants.COPYFILE_EXCL);
            if (pending.get(f.id) !== f) throw Error('File is no longer pending');
          } catch (e) {
            // Remove a partial copy, or one finished after the file was discarded or the chat was left.
            if (e.code !== 'EEXIST') try { unlinkSync(path); } catch {}
            throw e;
          }
        } else linkSync(f.path, path);
      }
      catch (e) { if (e.code === 'EEXIST') continue; throw e; }
      pending.delete(f.id);
      cleanup(f);
      return {...f.meta, path, custom: !!custom};
    }
    throw Error('Too many files with this name');
  }

  function prepareInbox() {
    for (const dir of [root, inbox]) {
      mkdirSync(dir, {recursive: true, mode: 0o700});
      const info = lstatSync(dir);
      if (!info.isDirectory() || (process.platform !== 'win32' &&
          (info.uid !== process.getuid() || (info.mode & 0o022))))
        throw Error('Unsafe inbox directory');
    }
  }
  function remove(f) {
    if (f.fd !== undefined) {
      try { closeSync(f.fd); }
      catch (e) { console.error('Temporary file close failed:', e.code); }
      f.fd = undefined;
    }
    if (f.path) {
      unlinkSync(f.path);
      f.path = undefined;
    }
  }
  function cleanup(f) {
    try { remove(f); }
    catch (e) { console.error('Temporary file removal failed:', e.code); }
  }
  function detach(l) {
    const f = l.incoming;
    clearTimeout(f.timer);
    receiving.delete(l);
    l.incoming = undefined;
    return f;
  }
  function reject(l, reason) {
    const f = detach(l);
    // A failed write can leave the rest of the current window in flight.
    l.drainBytes = f.path ? windowSize : 0;
    cleanup(f);
    event({from: l.name, status: `File transfer stopped: ${reason}`});
    if (l.open) {
      try { send(l, {kind: 'stream-reject', tx: f.tx, reason}); }
      catch { console.error('Could not notify sender of failed transfer'); }
    }
  }
  function arm(l, ms) {
    clearTimeout(l.incoming.timer);
    l.incoming.timer = setTimeout(() => reject(l, 'timed out'), ms);
  }
  function ack(l, f, stage) {
    send(l, {kind: 'stream-ack', tx: f.tx, stage, offset: f.offset});
  }
  function detachAdapter() {
    for (const l of receiving) if (!l.incoming.waiting) reject(l, 'cancelled');
  }
  function waiting() {
    return [...receiving].filter(l => l.incoming.waiting);
  }
  async function review(options, target) {
    const l = target ?? waiting()[0];
    if (!l) return;
    const f = l.incoming;
    f.waiting = false;
    const auto = !!target;
    let reason = 'storage unavailable';
    try {
      validateName(f.name);
      f.destination = await destination();
      if (l.incoming !== f) return;
      if (options.signal?.aborted) return reject(l, 'cancelled');
      reason = 'confirmation unavailable';
      const ok = auto ? true : await confirmFile(`💬 Receive and save this file after verification?\n\nDefault folder: ${f.destination}\nFrom: ${l.name}\nFile: ${f.name}\nSize: ${f.size} bytes`, options);
      if (l.incoming !== f) return;
      if (options.signal?.aborted || ok === 'cancelled') return reject(l, 'cancelled');
      if (ok === 'declined') return reject(l, 'declined');
      if (ok !== true && !ok?.folder) return reject(l, 'invalid confirmation');
      reason = 'storage unavailable';
      if (ok !== true) {
        f.custom = customFolder(ok.folder);
        f.destination = f.custom.dir;
      }
      prepareInbox();
      const space = statfsSync(inbox, {bigint: true});
      let reserved = BigInt(f.size);
      for (const other of receiving) {
        const active = other.incoming;
        if (other !== l && active.fd !== undefined) reserved += BigInt(active.size - active.offset);
      }
      if (space.bavail * space.bsize < reserved) return reject(l, 'insufficient space');
      const path = join(inbox, `.${f.id}.part`);
      f.fd = openSync(path, 'wx', 0o600);
      f.path = path;
      // The sender waits up to offerWait for every recipient's approval before sending the first byte, so an
      // early approver waits that long (plus transit) before the shorter idle timer applies.
      arm(l, offerWait + idle);
      ack(l, f, 'ready');
    } catch {
      if (l.incoming === f) reject(l, options.signal?.aborted ? 'cancelled' : reason);
    }
  }
  function chunk(l, bytes) {
    const f = l.incoming;
    if (!f && bytes.length && bytes.length <= l.drainBytes) {
      l.drainBytes -= bytes.length;
      return;
    }
    if (!f || f.fd === undefined || !bytes.length || bytes.length > 8192 || f.offset + bytes.length > f.size)
      throw Error('Unexpected file data');
    try {
      if (writeSync(f.fd, bytes) !== bytes.length) return reject(l, 'short write');
      f.hash.update(bytes);
      f.offset += bytes.length;
      if (f.offset === f.size || f.offset % windowSize === 0) {
        arm(l, idle);
        ack(l, f, 'written');
      }
    } catch { reject(l, 'write failed'); }
  }
  function finish(l, m) {
    const f = l.incoming;
    if (f.fd === undefined || f.offset !== f.size || f.hash.digest('hex') !== m.sha256)
      return reject(l, 'integrity check failed');
    try {
      fsyncSync(f.fd);
      closeSync(f.fd);
      f.fd = undefined;
    } catch { return reject(l, 'write failed'); }
    detach(l);
    f.meta = {from: l.name, fromId: l.peer, fileId: f.id, receipt: String(++receipt), name: f.name, size: f.size, sha256: m.sha256};
    pending.set(f.id, f);
    // Verified and safely stored in the inbox: acknowledge before saving, so a slow save cannot make the
    // sender time out on a file that arrived intact.
    ack(l, f, 'verified');
    store(f, f.destination, f.custom).then(event, e => event({...f.meta, saveError: e.code ?? e.message}));
  }
  function control(l, m) {
    if (m.kind === 'stream-offer') {
      if (typeof m.tx !== 'string' || !/^[a-f0-9-]{36}$/.test(m.tx) || !filename(m.name) || !Number.isSafeInteger(m.size) || m.size < 0)
        throw Error('Invalid file offer');
      if (l.incoming || receiving.size + pending.size >= 8)
        return send(l, {kind: 'stream-reject', tx: m.tx, reason: 'inbox full'});
      l.drainBytes = 0;
      l.incoming = {tx: m.tx, id: randomUUID(), name: m.name, size: m.size, offset: 0, hash: createHash('sha256')};
      receiving.add(l);
      arm(l, offerWait);
      if (autoAccept(l, m.size)) return void review({}, l);
      l.incoming.waiting = true;
      notify('file-ready');
    } else if (m.kind === 'stream-ack' || m.kind === 'stream-reject') {
      const out = l.outgoing;
      if (!out || out.tx !== m.tx) return;
      if (m.kind === 'stream-reject') {
        const reason = ['declined', 'cancelled', 'invalid confirmation', 'inbox full', 'insufficient space', 'write failed', 'storage unavailable',
          'integrity check failed', 'short write', 'timed out', 'confirmation unavailable'].includes(m.reason)
          ? m.reason : 'rejected';
        out.error = Error(`File transfer to ${l.name}: ${reason}`);
        out.wait?.reject(out.error);
      } else if (out.wait && out.wait.stage === m.stage && out.wait.offset === m.offset) out.wait.resolve();
    } else if (l.incoming && l.incoming.tx === m.tx) {
      if (m.kind === 'stream-end') finish(l, m);
      else if (m.kind === 'stream-cancel') cleanup(detach(l));
    }
  }
  function disconnect(l) {
    if (l.incoming) cleanup(detach(l));
    l.outgoing?.wait?.reject(Error('File transfer interrupted'));
  }
  async function transmit(peers, handle, name, size, verify, validate, {signal, progress} = {}) {
    if (peers.some(l => l.outgoing)) throw Error('Transfer in progress');
    const tx = randomUUID();
    for (const l of peers) l.outgoing = {tx};
    // One window per recipient. Never queue more until every receiver has written it.
    async function round(stage, offset, write) {
      validate();
      await Promise.all(peers.map(async l => {
        const out = l.outgoing;
        if (out.error) throw out.error;
        const wait = Promise.withResolvers();
        out.wait = {...wait, stage, offset};
        const abort = () => wait.reject(Error('Transfer cancelled'));
        signal?.addEventListener('abort', abort, {once: true});
        const timeout = setTimeout(() => wait.reject(Error(`No ${stage} acknowledgement from ${l.name}`)),
          stage === 'ready' ? offerWait : idle);
        try {
          write(l);
          await wait.promise;
          if (stage === 'verified') out.verified = true;
        } finally {
          clearTimeout(timeout);
          signal?.removeEventListener('abort', abort);
          out.wait = undefined;
        }
      }));
    }
    try {
      await round('ready', 0, l => send(l, {kind: 'stream-offer', tx, name, size}));
      await verify();
      const hash = createHash('sha256');
      let offset = 0;
      while (offset < size) {
        const bytes = Buffer.allocUnsafe(Math.min(windowSize, size - offset));
        let filled = 0;
        while (filled < bytes.length) {
          const {bytesRead} = await handle.read(bytes, filled, bytes.length - filled, offset + filled);
          if (!bytesRead) throw Error('Source file truncated');
          filled += bytesRead;
        }
        offset += filled;
        hash.update(bytes);
        await round('written', offset, l => {
          for (let i = 0; i < bytes.length; i += 8192) send(l, bytes.subarray(i, i + 8192));
        });
        progress?.(offset, size);
      }
      await verify();
      const sha256 = hash.digest('hex');
      await round('verified', size, l => send(l, {kind: 'stream-end', tx, sha256}));
      return {queuedTo: peers.map(l => l.name), sha256, verified: true};
    } catch (error) {
      const verified = peers.filter(l => l.outgoing.verified).map(l => l.name);
      if (verified.length) throw Error(`${error.message}. Already verified by: ${verified.join(', ')}`);
      throw error;
    } finally {
      for (const l of peers) {
        const out = l.outgoing;
        l.outgoing = undefined;
        out.wait?.reject(Error('Transfer stopped'));
        if (!out.verified && l.open) {
          try { send(l, {kind: 'stream-cancel', tx}); }
          catch { console.error('Could not cancel remote transfer'); }
        }
      }
    }
  }
  function clear() {
    for (const l of receiving) cleanup(detach(l));
    for (const f of pending.values()) cleanup(f);
    pending.clear();
  }
  return {
    detachAdapter,
    control, chunk, transmit, disconnect, clear, review, waiting: () => waiting().length,
    list: () => [...pending.values()].map(f => f.meta),
    async save({fileId, from, filename, receipt}) {
      if (!fileId && !(from && filename)) throw Error('Specify the sender and filename');
      const matches = [...pending.values()].filter(({meta}) =>
        (!fileId || meta.fileId === fileId) && (!from || meta.from === from) &&
        (!filename || meta.name === filename) && (!receipt || meta.receipt === receipt));
      if (!matches.length) throw Error('No matching pending file. Check Agent Chat status.');
      if (matches.length > 1) throw Error('Multiple matching files. Ask which receipt to save: ' +
        matches.map(({meta}) => `#${meta.receipt} (${meta.size} bytes)`).join(', '));
      const f = matches[0], dir = await destination();
      if (await confirmFile(`💬 Save this received file to this session?\n\nFolder: ${dir}\nFrom: ${f.meta.from}\nFile: ${f.name}\nSize: ${f.size} bytes\nReceipt: #${f.meta.receipt}`) !== true)
        throw Error('Save not approved. The file remains temporary.');
      if (pending.get(f.id) !== f) throw Error('File is no longer pending');
      return store(f, dir);
    },
    discard({fileId}) {
      const f = pending.get(fileId);
      if (!f) throw Error('Unknown file ID');
      remove(f);
      pending.delete(fileId);
      return {discarded: fileId};
    }
  };
}
