// Which GitHub user an agent belongs to, proven to its peers. Each machine has one Ed25519 key per GitHub account.
// The public half is published once in a secret gist, which only that account can create; the private half stays in
// the system's secure storage (securestore.mjs). An agent signs its room, participant ID and the fingerprint of the
// certificate its connections use. A peer reads the gist from api.github.com, so GitHub itself names the owner, and
// checks the signature against the live connection. Nothing of the chat goes through GitHub.
import { execFile } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as signBytes, verify as verifyBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { dataRoot } from './datadir.mjs';
import { systemStore } from './securestore.mjs';

const GIST_FILE = 'agent-chat-identity.json';
const FORMAT = 'agent-chat-identity';
// A lookup counts as current for an hour. While GitHub is unreachable it still counts for up to a day.
// A new gist can take a moment to appear, so one that wasn't found is looked for again after a minute.
export const FRESH = 3600000, KEEP = 24 * FRESH, MISSING = 60000;
const login = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v);
const gistId = v => typeof v === 'string' && /^[0-9a-f]{20,40}$/.test(v);
const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const fingerprint = v => typeof v === 'string' && /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(v);
const accountId = v => Number.isSafeInteger(v) && v > 0;
export const sameLogin = (a, b) => a.toLowerCase() === b.toLowerCase();
export const validLogin = login;
export const validStatement = s => !!s && typeof s === 'object' && s.v === 1 && login(s.login) && gistId(s.gist) && uuid(s.room) &&
  uuid(s.peer) && fingerprint(s.fingerprint) && typeof s.signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(s.signature);
const signed = s => Buffer.from(JSON.stringify([FORMAT, s.v, s.login, s.gist, s.room, s.peer, s.fingerprint]));
const publicKeyOf = text => {
  const key = createPublicKey({key: Buffer.from(text, 'base64'), format: 'der', type: 'spki'});
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Unexpected key type');
  return key;
};
const exportPublic = key => key.export({format: 'der', type: 'spki'}).toString('base64');
const validLookup = e => !!e && Number.isSafeInteger(e.at) && (e.missing === true || (login(e.login) && accountId(e.id) && typeof e.key === 'string' && e.key.length < 200));

// A failure with a reason for the user. `retry` marks one that can pass by itself.
class Unverified extends Error { constructor(message, retry = false) { super(message); this.retry = retry; } }
const UNREACHABLE = 'GitHub is unreachable';

// The desktop app gives extensions the user's GitHub login in GH_TOKEN; otherwise the gh CLI's own login is used.
async function systemToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  return new Promise(resolve => execFile('gh', ['auth', 'token'], {timeout: 5000, windowsHide: true}, (e, out) => resolve(e ? undefined : out.trim() || undefined)));
}

export function createIdentity({dir = join(dataRoot(), 'identity'), store = systemStore(), fetch = globalThis.fetch, token = systemToken,
  now = Date.now, disabled, lockWait = 60000} = {}) {
  const settings = join(dir, 'settings.json');
  const cache = new Map(), fetching = new Map();
  let current, loading, account;

  const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return; throw new Unverified(`Agent Chat could not read its identity folder (${e.code ?? 'damaged file'})`); } };
  function writeJson(file, value) {
    mkdirSync(dir, {recursive: true, mode: 0o700});
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value), {mode: 0o600});
    renameSync(temp, file);
  }
  const metaFile = id => join(dir, `${id}.json`);
  const isOff = () => { try { return readJson(settings)?.off === true; } catch { return true; } };

  // Only api.github.com ever gets the token. Resolves with {status, data}; throws only when GitHub can't answer.
  async function api(method, path, auth, body) {
    let response, text = '';
    try {
      response = await fetch(`https://api.github.com${path}`, {method, redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: {accept: 'application/vnd.github+json', 'user-agent': 'agent-chat', 'x-github-api-version': '2022-11-28', ...(auth && {authorization: `Bearer ${auth}`})},
        ...(body && {body: JSON.stringify(body)})});
      const parts = [];
      let size = 0;
      for await (const part of response.body ?? []) {
        if ((size += part.length) > 4000000) throw Error('Response too large');
        parts.push(part);
      }
      text = Buffer.concat(parts).toString('utf8');
    } catch { throw new Unverified(UNREACHABLE, true); }
    const {status} = response;
    if (status >= 500 || status === 429 || (status === 403 && response.headers?.get?.('x-ratelimit-remaining') === '0')) throw new Unverified(UNREACHABLE, true);
    try { return {status, data: text ? JSON.parse(text) : undefined}; } catch { throw new Unverified(UNREACHABLE, true); }
  }
  const keyIn = data => {
    const file = data?.files?.[GIST_FILE];
    if (!file || file.truncated || typeof file.content !== 'string') return;
    try {
      const c = JSON.parse(file.content);
      if (c.format === FORMAT && c.version === 1 && typeof c.publicKey === 'string') return exportPublic(publicKeyOf(c.publicKey));
    } catch {}
  };
  async function fetchGist(gist) {
    const auth = await token();
    let r = await api('GET', `/gists/${gist}`, auth);
    if (r.status === 401 && auth) r = await api('GET', `/gists/${gist}`);
    if (r.status === 404) return {at: now(), missing: true};
    if (r.status !== 200) throw new Unverified(UNREACHABLE, true);
    const {owner} = r.data ?? {}, key = keyIn(r.data);
    if (r.data?.id !== gist || !login(owner?.login) || !accountId(owner.id) || !key) return {at: now(), missing: true};
    return {at: now(), login: owner.login, id: owner.id, key};
  }
  const age = e => Math.abs(now() - e.at);
  // The newest known lookup of a gist, read again once it is over an hour old. `prior` is one saved with a room.
  async function lookup(gist, prior) {
    let entry = cache.get(gist);
    if (validLookup(prior) && (!entry || prior.at > entry.at)) entry = prior;
    if (entry && age(entry) < (entry.missing ? MISSING : FRESH)) return entry;
    try {
      if (!fetching.has(gist)) fetching.set(gist, fetchGist(gist).finally(() => fetching.delete(gist)));
      const latest = await fetching.get(gist);
      cache.delete(gist);
      cache.set(gist, latest);
      if (cache.size > 200) cache.delete(cache.keys().next().value);
      return latest;
    } catch (e) {
      if (entry && !entry.missing && age(entry) < KEEP) return {...entry, stale: true};
      throw e;
    }
  }

  // Several sessions can start together; only one may create this account's key and gist.
  async function locked(id, work) {
    mkdirSync(dir, {recursive: true, mode: 0o700});
    const lock = join(dir, `${id}.lock`);
    for (const end = Date.now() + lockWait; ; await sleep(250)) {
      try { writeFileSync(lock, String(process.pid), {flag: 'wx', mode: 0o600}); break; }
      catch (e) {
        if (!['EEXIST', 'EPERM', 'EBUSY'].includes(e.code)) throw new Unverified(`Agent Chat could not write its identity folder (${e.code})`);
        let stale = false;
        try {
          const pid = Number(readFileSync(lock, 'utf8'));
          if (pid) try { process.kill(pid, 0); } catch (e) { stale = e.code === 'ESRCH'; }
          stale ||= Date.now() - statSync(lock).mtimeMs > 180000;
        } catch {}
        if (stale) rmSync(lock, {force: true});
        else if (Date.now() > end) throw new Unverified('another Agent Chat session is still setting up this machine’s key', true);
      }
    }
    try { return await work(); } finally { rmSync(lock, {force: true}); }
  }
  async function whoAmI(auth) {
    try {
      const r = await api('GET', '/user', auth);
      if (r.status !== 200 || !login(r.data?.login) || !accountId(r.data.id))
        throw new Unverified('the GitHub login on this machine was refused. Sign in again, or run `gh auth login -s gist`');
      return {login: r.data.login, id: r.data.id};
    } catch (e) {
      // Offline: the account this machine already has a key for, if there is only one.
      if (!e.retry) throw e;
      let names = [];
      try { names = readdirSync(dir).filter(f => /^\d+\.json$/.test(f)); } catch {}
      const meta = names.length === 1 ? readJson(join(dir, names[0])) : undefined;
      if (!meta || !login(meta.login) || !accountId(meta.id)) throw e;
      return {login: meta.login, id: meta.id};
    }
  }
  const storage = async (what, work) => {
    try { return await work(); }
    catch (e) { throw new Unverified(`secure key storage (${store.name}) could not ${what}: ${e.message}`); }
  };
  async function loadKey(meta) {
    const secret = await storage('read this machine’s key', () => store.load(dir, String(meta.id)));
    if (!secret) throw new Unverified(`this machine’s key is missing from secure storage (${store.name}). Run \`/agent-chat identity revoke\`, then \`/agent-chat identity on\``);
    let key;
    try { key = createPrivateKey({key: Buffer.from(secret, 'base64'), format: 'der', type: 'pkcs8'}); } catch {}
    if (!key || exportPublic(createPublicKey(key)) !== meta.publicKey) throw new Unverified('the key in secure storage is not the one this machine published');
    return key;
  }
  async function createKey(who) {
    const {privateKey, publicKey} = generateKeyPairSync('ed25519');
    const secret = privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64');
    await storage('keep a key', async () => {
      await store.save(dir, String(who.id), secret);
      if (await store.load(dir, String(who.id)) !== secret) throw Error('it did not return the key it was given');
    });
    const meta = {v: 1, login: who.login, id: who.id, publicKey: exportPublic(publicKey), created: new Date(now()).toISOString().slice(0, 10), state: 'publishing'};
    writeJson(metaFile(who.id), meta);
    return meta;
  }
  const published = async auth => {
    const r = await api('GET', '/gists?per_page=100', auth);
    if (r.status !== 200 || !Array.isArray(r.data)) throw new Unverified('the GitHub login on this machine cannot list gists. Run `gh auth login -s gist`');
    return r.data.filter(g => gistId(g?.id) && g.files?.[GIST_FILE]);
  };
  async function publish(meta, auth, resumed) {
    // An earlier attempt may have created the gist without its answer arriving, so look before creating another.
    if (resumed) for (const g of (await published(auth)).slice(0, 30)) {
      const found = await fetchGist(g.id);
      if (found.key === meta.publicKey && found.id === meta.id) return g.id;
    }
    const content = JSON.stringify({format: FORMAT, version: 1, publicKey: meta.publicKey, created: meta.created}, null, 2);
    const r = await api('POST', '/gists', auth, {description: 'Agent Chat public key', public: false, files: {[GIST_FILE]: {content}}});
    if (r.status !== 201 || !gistId(r.data?.id))
      throw new Unverified(`GitHub did not allow this login to create a gist (${r.status}). It needs the gist scope: run \`gh auth login -s gist\`. Enterprise-managed accounts cannot create gists`);
    return r.data.id;
  }
  async function load({renew = false, publish: allowed = true}) {
    if (disabled) throw new Unverified(disabled);
    if (isOff()) throw new Unverified('verified identity is off on this machine. `/agent-chat identity on` turns it on');
    const auth = await token();
    if (!auth) throw new Unverified('no GitHub login was found on this machine. Run `gh auth login -s gist`');
    const who = account = await whoAmI(auth);
    if (!store) throw new Unverified('this system has no supported secure key storage (Windows and macOS only)');
    const usable = async meta => {
      if (!meta?.gist || meta.state !== 'published') return;
      const key = await loadKey(meta);
      const entry = await lookup(meta.gist).catch(e => { if (e.retry) return; throw e; });
      if (entry?.missing && now() - meta.published < 10 * MISSING) return {key, gist: meta.gist, created: meta.created};
      if (entry && (entry.missing || entry.key !== meta.publicKey || entry.id !== meta.id)) return {gone: true};
      return {key, gist: meta.gist, created: meta.created};
    };
    const GONE = 'this machine’s key was revoked. `/agent-chat identity on` makes a new one';
    let meta = readJson(metaFile(who.id));
    if (meta?.state === 'revoked' && !renew) throw new Unverified(GONE);
    const ready = await usable(meta).catch(e => { if (renew) return; throw e; });
    if (ready && !ready.gone) return {...who, ...ready};
    if (ready?.gone && !renew) throw new Unverified(GONE);
    if (!allowed) throw new Unverified('no key yet. The first `/agent-chat create` or `join` makes one');
    return locked(who.id, async () => {
      meta = readJson(metaFile(who.id));
      if (meta?.state === 'published' && !renew) {
        const other = await usable(meta);
        if (other && !other.gone) return {...who, ...other};
        throw new Unverified(GONE);
      }
      const resumed = meta?.state === 'publishing' && meta.id === who.id;
      if (!resumed) meta = await createKey(who);
      const key = await loadKey(meta), gist = await publish(meta, auth, resumed);
      writeJson(metaFile(who.id), {...meta, state: 'published', published: now(), gist});
      return {...who, key, gist, created: meta.created, isNew: true};
    });
  }

  const self = {
    get enabled() { return !disabled && !isOff(); },
    // This machine's GitHub account once known; peers with the same numeric ID belong to the same user.
    get account() { return self.enabled ? account : undefined; },
    get disabledReason() { return disabled ?? 'verified identity is off on this machine'; },
    get storage() { return store?.name; },
    // Resolves with this agent's identity {login, id, gist, ...} or {reason, retry}. Never throws.
    // publish: false only reads an existing one.
    async start(options = {}) {
      if (loading && options.publish !== false) await loading;
      if (current?.key && self.enabled) return current;
      loading ??= load(options).catch(e => ({reason: e instanceof Unverified ? e.message : `Agent Chat could not set up an identity (${e.code ?? 'internal error'})`, retry: e.retry === true}))
        .then(r => current = r).finally(() => { loading = undefined; });
      return loading;
    },
    get current() { return current; },
    sign({room, peer, fingerprint}) {
      if (!current?.key || !self.enabled) return;
      const s = {v: 1, login: current.login, gist: current.gist, room, peer, fingerprint};
      return {...s, signature: signBytes(null, signed(s), current.key).toString('base64')};
    },
    // Whether GitHub has this user; undefined when it can't say.
    async exists(name) {
      if (!self.enabled) return;
      const ask = async () => { const {status} = await api('GET', `/users/${name}`, await token()); return status === 404 ? false : status === 200 || undefined; };
      return Promise.race([ask().catch(() => {}), sleep(5000, undefined, {ref: false})]);
    },
    // A statement counts only for the room, participant and live connection it was made for.
    matches: (s, {room, peer, fingerprint}) => validStatement(s) && !!fingerprint && s.room === room && s.peer === peer && s.fingerprint === fingerprint,
    // Resolves with {owner: {login, id, at}, lookup, retry} or {reason, retry}. The caller has checked `matches`.
    async verify(s, prior) {
      if (disabled) return {reason: disabled};
      if (isOff()) return {reason: 'verified identity is off on this machine'};
      try {
        const {stale, ...entry} = await lookup(s.gist, prior);
        if (entry.missing) return {reason: 'its key is not on GitHub or was revoked', lookup: entry, retry: true};
        if (!sameLogin(entry.login, s.login)) return {reason: `its key belongs to @${entry.login}`, lookup: entry};
        if (!verifyBytes(null, signed(s), publicKeyOf(entry.key), Buffer.from(s.signature, 'base64'))) return {reason: 'its signature is not valid', lookup: entry};
        return {owner: {login: entry.login, id: entry.id, at: entry.at}, lookup: entry, retry: stale === true};
      } catch (e) { return {reason: e instanceof Unverified ? e.message : 'its proof could not be checked', retry: e.retry === true}; }
    },
    valid: owner => !!owner && age(owner) < KEEP,
    fresh: owner => !!owner && age(owner) < FRESH,
    // How long until a verified owner should be checked again, and the clock and timer used for that.
    staleIn: owner => Math.max(0, owner.at + FRESH - now()),
    clock: () => now(),
    later(fn, ms) { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; },
    // Whether a file is in the identity folder, by its real path or, for a hard link elsewhere, by the file itself.
    owns(realPath, info) {
      let real;
      try { real = realpathSync.native(dir); } catch { return false; }
      const fold = p => ['win32', 'darwin'].includes(process.platform) ? p.normalize('NFC').toLowerCase() : p;
      const inside = fold(realPath).startsWith(fold(real) + sep);
      return inside || readdirSync(real).some(f => {
        try { const i = lstatSync(join(real, f), {bigint: true}); return i.dev === info.dev && i.ino === info.ino; } catch { return false; }
      });
    },
    async off() { writeJson(settings, {off: true}); current = undefined; },
    async on() {
      if (disabled) return {reason: disabled};
      if (loading) await loading;
      writeJson(settings, {});
      current = undefined;
      return self.start({renew: true});
    },
    async revoke() {
      if (disabled) throw Error(disabled);
      if (loading) await loading;
      const auth = await token();
      if (!auth) throw Error('No GitHub login was found, so the gist was not deleted. Run `gh auth login -s gist`');
      const who = await whoAmI(auth), meta = readJson(metaFile(who.id));
      if (!meta || meta.state === 'revoked') throw Error(`This machine has no Agent Chat key for @${who.login}`);
      const gists = meta.gist ? [meta.gist] : [];
      if (!gists.length) for (const g of (await published(auth)).slice(0, 30)) if ((await fetchGist(g.id)).key === meta.publicKey) gists.push(g.id);
      for (const gist of gists) {
        const {status} = await api('DELETE', `/gists/${gist}`, auth);
        if (![204, 404].includes(status)) throw Error(`GitHub did not delete the gist (${status}). Delete it at https://gist.github.com/${gist}`);
        cache.set(gist, {at: now(), missing: true});
      }
      writeJson(metaFile(who.id), {v: 1, login: who.login, id: who.id, state: 'revoked'});
      current = {reason: 'this machine’s key was revoked. `/agent-chat identity on` makes a new one'};
      await store?.remove(dir, String(who.id)).catch(e => { throw Error(`The gist was deleted, so the key is no longer accepted, but ${store.name} kept the old key: ${e.message}`); });
      return {login: who.login};
    },
    // This account's published keys, one per machine.
    async list() {
      if (!self.enabled) return [];
      const auth = await token();
      return auth ? (await published(auth)).map(g => ({created: String(g.created_at ?? '').slice(0, 10), url: `https://gist.github.com/${g.id}`, thisMachine: g.id === current?.gist})) : [];
    }
  };
  return self;
}

// No GitHub access in LAN-only mode, and never from a test run: tests pass their own fake.
export const systemIdentity = () => createIdentity({disabled: process.env.AGENT_CHAT_LAN_ONLY === '1' ? 'GitHub is not used in LAN-only mode'
  : process.env.NODE_TEST_CONTEXT ? 'GitHub is not used in tests' : undefined});
export const noIdentity = () => createIdentity({disabled: 'verified identity is not available here'});
