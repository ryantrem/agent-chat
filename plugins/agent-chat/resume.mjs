// Resumable links. Copilot restarts an extension (for example after a managed-settings refresh) by killing its
// process and every process it started (a job object without breakaway on Windows), while the chat itself keeps
// running. So nothing of a room can outlive the process; instead each pair of members agrees, over its live
// authenticated link, on how both sides will reconnect: each side's ICE credentials, DTLS certificate
// fingerprint, UDP port and candidates. After a restart, or when a link drops, both sides rebuild a connection
// from those fixed identities on the same ports (whose NAT mappings are still fresh), with no new invitation and
// nothing relayed. DTLS pins the agreed fingerprints, so only the original members can resume.
import { CandidatePairState, RTCCertificate, RTCDtlsTransport, RTCPeerConnection } from 'werift';
import { createHmac, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const STATE_FILE = 'agent-chat-room-v1.json';
export const iceOf = pc => pc.iceTransports[0]?.connection;
const strip = line => line.replace(/ generation \d+.*$/, '');
export const candidateLine = value => typeof value === 'string' && value.length < 300 &&
  /^[A-Za-z0-9+/]+ 1 udp \d+ [0-9A-Fa-f.:]+ \d+ typ (host|srflx|prflx)( raddr [0-9A-Fa-f.:]+ rport \d+)?$/.test(value);
const fingerprintOk = value => typeof value === 'string' && /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(value);
const token = (value, min, max) => typeof value === 'string' && value.length >= min && value.length <= max && /^[A-Za-z0-9+/]+$/.test(value);

export const newCertificate = () => RTCDtlsTransport.generateCertificate();
export const saveCertificate = c => ({key: c.privateKey, pem: c.certPem, hash: c.signatureHash});
export const loadCertificate = s => new RTCCertificate(s.key, s.pem, s.hash);
export const fingerprintOf = c => c.getFingerprints()[0].value;

// This side's identity for resuming a live link: a secret seed for its ICE credentials and the port and candidates
// of the selected pair, so the restarted side binds the same port and the peer already knows where to send checks.
export function identity(pc) {
  const ice = iceOf(pc);
  const local = ice?.nominated?.localCandidate;
  if (!local?.port) return;
  const port = local.port;
  const candidates = ice.localCandidates.filter(c => c.port === port || (c.type === 'srflx' && c.relatedPort === port))
    .map(c => strip(c.toSdp())).filter(candidateLine).slice(0, 8);
  // Test only: a ticket whose addresses are unreachable, as a STUN-derived address is behind an endpoint-dependent NAT.
  if (['1', '2'].includes(process.env.AGENT_CHAT_TEST_UNREACHABLE_TICKET)) return {seed: randomBytes(24).toString('hex'), port, candidates: ['unreachable 1 udp 1 192.0.2.1 9 typ host']};
  return {seed: randomBytes(24).toString('hex'), port, candidates};
}
// The peer's address as this side sees it on the live link. Behind an endpoint-dependent NAT (e.g. Azure's) the
// peer's own candidates don't include it: its STUN-derived address is the mapping toward the STUN server, and the
// live link used a peer-reflexive one toward this side. A resume from the same ports reuses that NAT mapping, so
// it is also tried.
export function observed(pc) {
  try {
    const c = iceOf(pc)?.nominated?.remoteCandidate;
    if (c && typeof c.host === 'string' && /^[0-9A-Fa-f.:]+$/.test(c.host) && Number.isInteger(c.port) && c.port > 0 && c.port < 65536) return {host: c.host, port: c.port};
  } catch {}
}
export const validSeen = s => s === undefined || (s && typeof s.host === 'string' && s.host.length < 64 && /^[0-9A-Fa-f.:]+$/.test(s.host) &&
  Number.isInteger(s.port) && s.port > 0 && s.port < 65536);
function withSeen(candidates, seen) {
  if (!seen || candidates.some(c => { const f = c.split(' '); return f[4] === seen.host && Number(f[5]) === seen.port; })) return candidates;
  return [...candidates, `seen 1 udp 1 ${seen.host} ${seen.port} typ host`];
}
// Each resume uses a new generation of both sides' ICE credentials, derived from their seeds, so nothing needs to
// be agreed after a resume. A resumed link's live identity must never be used again: a restarted peer's checks
// for it would be answered by this side's dead connection, which then never fails over. The ufrag names its
// generation, so the answering side can follow the offering side's.
export function credentialsAt(seed, gen) {
  const mac = label => createHmac('sha256', seed).update(`${label}:${gen}`).digest('hex');
  return {ufrag: `g${gen}x${mac('ufrag').slice(0, 12)}`, pwd: mac('pwd').slice(0, 32)};
}
const generationOf = ufrag => Number(/^g(\d{1,12})x[0-9a-f]{12}$/.exec(ufrag)?.[1] ?? NaN);
const placeholder = () => ({ufrag: randomBytes(8).toString('hex'), pwd: randomBytes(16).toString('hex')});
export const publicTicket = (mine, cert) => ({seed: mine.seed, fingerprint: fingerprintOf(cert), candidates: mine.candidates});
export function validTicket(t) {
  return t && token(t.seed, 32, 64) && fingerprintOk(t.fingerprint) &&
    Array.isArray(t.candidates) && t.candidates.length >= 1 && t.candidates.length <= 8 && t.candidates.every(candidateLine);
}

// The remote description the peer's resume connection will produce. Its data channel description is fixed, so
// only the agreed identity varies: werift offers actpass and answers active.
function describe(type, t) {
  return ['v=0', `o=- ${type === 'offer' ? 1 : 2} 0 IN IP4 0.0.0.0`, 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=msid-semantic:WMS *',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
    ...t.candidates.map(c => `a=candidate:${c}`), 'a=end-of-candidates',
    `a=ice-ufrag:${t.ufrag}`, `a=ice-pwd:${t.pwd}`, `a=fingerprint:sha-256 ${t.fingerprint}`,
    `a=setup:${type === 'offer' ? 'actpass' : 'active'}`, 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:32768', ''].join('\r\n');
}

// One attempt: resolves with {pc, dc} once the data channel opens, or rejects when the attempt fails, the wait
// ends or the signal aborts. Roles are fixed by peer ID, so both sides agree without talking. The answering side
// keeps accepting checks for the whole wait; the offering side's own checks end sooner, so callers retry.
// Accept only connectivity checks addressed to this connection's own ICE username fragment. werift otherwise answers
// (and counts as liveness) checks for any username on its port, so after a peer restarts on the same port, its new
// connection's checks would keep this side's dead connection to it looking alive.
export const ownChecks = ufrag => msg => String(msg.getAttributeValue('USERNAME') ?? '').split(':')[0] === ufrag();

// Generations: the offering side (fixed by peer ID) saves each generation before it sends checks with it, and uses
// the next one each attempt. The answering side starts with credentials no check can match and takes up each newer
// generation the offering side's checks name, saving it (`onGeneration`, synchronously) before it answers.
// So a generation that might be live on either side is saved on both, and every later attempt uses a newer one.
// Up to this many generations ahead are taken up; the offering side uses one per attempt, a few seconds each.
const AHEAD = 1000;
// How long the answering side keeps an attempt open after taking up a newer generation: the offering side's
// attempt (5 s) that just started. Their attempts start at unrelated times, so without this the answering side's
// own deadline could end it halfway and cost the next attempt too (test log: 21 s to reconnect after a restart).
const FOLLOW_MS = 6000;
// `gen` is the offering side's generation for this attempt, or the newest the answering side has taken up.
// `latest` is when the whole resume ends, which extending an attempt never passes.
// `ports` is the range to bind in, which the caller holds. Only the offering side can use a port other than the
// agreed one: the answering side sends nothing until a check reaches it there.
export async function attempt({me, peer, mine, theirs, seen, gen, certificate, wait, latest = Infinity, signal, onGeneration, ports = [mine.port, mine.port]}) {
  const offerer = me < peer;
  let local = offerer ? credentialsAt(mine.seed, gen) : placeholder(), remote = offerer ? credentialsAt(theirs.seed, gen) : placeholder();
  let current = offerer ? gen : undefined, settled = false, newer;
  // werift accepts only a range of two or more ports, but reads this array again when it binds.
  const range = [1024, 65535];
  const pc = new RTCPeerConnection({iceServers: [], iceUseDefaultStunServer: false, iceUseTcp: false,
    iceGatheringCompletion: 'blocking', icePortRange: range, certificates: [certificate],
    // werift also fails ICE this long after its own checks fail. The answering side's checks fail early (the offering
    // side may not listen yet), so it gets the whole resume window and the attempt's deadline below ends it instead.
    iceIncomingCheckTimeout: Math.max(1, Math.ceil((offerer || latest === Infinity ? wait : latest - Date.now()) / 1000)), maxMessageSize: 32768,
    iceFilterStunResponse: msg => ownChecks(() => local.ufrag)(msg) || (!offerer && !settled && follow(msg))});
  range.splice(0, 2, ...ports);
  const credentials = () => { const ice = iceOf(pc); ice.localUsername = local.ufrag; ice.localPassword = local.pwd; };
  // A check naming a newer generation of this side's credentials, which only the peer can derive: this attempt
  // switches to it in place and answers that check at once. A check is retransmitted for only about 1.5 s, so
  // dropping it or binding the port again would miss the offering side's attempt on a slow host, every generation
  // (0.2.9 live log: "Peer moved to a newer resume generation" until the window ended). werift picks the password
  // for a check's response before this filter runs, so each generation that can be taken up is registered first.
  function follow(msg) {
    const ufrag = String(msg.getAttributeValue('USERNAME') ?? '').split(':')[0], g = generationOf(ufrag);
    if (!(g > (current ?? gen)) || g > gen + AHEAD || credentialsAt(mine.seed, g).ufrag !== ufrag) return false;
    // Once ICE is connected, the attempt is bound to that generation's checks; the next attempt takes this one up.
    if (!['new', 'checking'].includes(pc.iceConnectionState)) { newer?.(Error('Peer moved to a newer resume generation')); return false; }
    onGeneration(g);
    current = g;
    local = credentialsAt(mine.seed, g);
    remote = credentialsAt(theirs.seed, g);
    const ice = iceOf(pc);
    credentials();
    ice.remoteUsername = remote.ufrag;
    ice.remotePassword = remote.pwd;
    for (const p of ice.protocols ?? []) if (p.localCandidate) p.localCandidate.ufrag = local.ufrag;
    // This side's checks already in flight carry the earlier credentials and can only fail, after their retries
    // (about 1.5 s, and the pair counted failed until the offering side checks again: 2.6 s to connect on a host
    // with a second network adapter). Cancelled, werift checks each pair again with these at once (RFC 8445 7.3.1.4).
    for (const p of ice.checkList ?? []) if (p.state === CandidatePairState.IN_PROGRESS) p.handle?.resolve?.();
    const until = Math.min(latest, Date.now() + FOLLOW_MS);
    if (until > endsAt) { endsAt = until; arm(); }
    return true;
  }
  function expect() {
    const ice = iceOf(pc);
    if (offerer || !ice) return;
    for (let g = gen + 1; g <= gen + AHEAD; g++) { const c = credentialsAt(mine.seed, g); ice.userHistory[c.ufrag] = c.pwd; }
  }
  // The whole attempt, including binding the port and setting descriptions, ends by the deadline.
  let expire, stage = 'bind', fail, endsAt = Date.now() + wait;
  const expired = new Promise((_, reject) => { fail = reject; });
  expired.catch(() => {});
  function arm() {
    clearTimeout(expire);
    expire = setTimeout(() => fail(Error('Resume attempt timed out')), Math.max(0, endsAt - Date.now()));
  }
  arm();
  try {
    return await Promise.race([expired, connect()]);
  } catch (e) {
    // What failed, for diagnostics: the last stage reached and the candidate pairs tried (no credentials).
    let pairs = [];
    try {
      pairs = (iceOf(pc)?.checkList ?? []).slice(0, 8).map(p => ({local: p.localCandidate?.toSdp?.().split(' ').slice(4, 8).join(' '),
        remote: p.remoteCandidate?.toSdp?.().split(' ').slice(4, 8).join(' '), state: p.state}));
    } catch {}
    e.details = {stage, error: e.message, ice: pc.iceConnectionState, connection: pc.connectionState, role: offerer ? 'offer' : 'answer',
      port: mine.port, gen: current ?? gen, ...(offerer ? {} : {followed: current !== undefined}), pairs};
    void pc.close().catch(() => {});
    throw e;
  } finally { clearTimeout(expire); }
  async function connect() {
    let dc;
    const channel = new Promise(resolve => {
      if (offerer) resolve(dc = pc.createDataChannel('agent-chat-v3'));
      else pc.onDataChannel.subscribe(c => { if (!dc && c.label === 'agent-chat-v3') resolve(dc = c); else c.close(); });
    });
    if (offerer) {
      await channel;
      credentials();
      await pc.setLocalDescription(await pc.createOffer());
      await pc.setRemoteDescription({type: 'answer', sdp: describe('answer', {...theirs, ...remote, candidates: withSeen(theirs.candidates, seen)})});
    } else {
      await pc.setRemoteDescription({type: 'offer', sdp: describe('offer', {...theirs, ...remote, candidates: withSeen(theirs.candidates, seen)})});
      credentials();
      expect();
      await pc.setLocalDescription(await pc.createAnswer());
      expect();
    }
    if (!pc.localDescription.sdp.includes(`a=ice-ufrag:${local.ufrag}`)) throw Error('Resume credentials not applied');
    // Nothing can arrive without a socket, so do not wait: the caller retries once the port is free.
    if (!pc.localDescription.sdp.includes('a=candidate:')) throw Error('Resume port could not be bound');
    stage = 'ice';
    pc.iceConnectionStateChange.subscribe(s => { if (s === 'connected' && stage === 'ice') stage = 'dtls'; });
    pc.connectionStateChange.subscribe(s => { if (s === 'connected') stage = 'data channel'; });
    await new Promise((resolve, reject) => {
      newer = reject;
      if (signal?.aborted) return reject(Error('Resume cancelled'));
      signal?.addEventListener('abort', () => reject(Error('Resume cancelled')), {once: true});
      pc.connectionStateChange.subscribe(s => { if (s === 'failed' || s === 'closed') reject(Error(`Resume ${s}`)); });
      channel.then(c => {
        if (c.readyState === 'open') resolve(); else c.stateChanged.subscribe(s => { if (s === 'open') resolve(); });
      });
    });
    settled = true;
    return {pc, dc, gen: current};
  }
}

// Private room state in the Copilot session's own directory, replaced atomically.
export function writeState(dir, state, name = STATE_FILE) {
  const file = join(dir, name), temp = `${file}.${process.pid}.tmp`;
  const fd = openSync(temp, 'w', 0o600);
  try { writeSync(fd, JSON.stringify(state)); fsyncSync(fd); } finally { closeSync(fd); }
  try { renameSync(temp, file); }
  catch (e) { rmSync(temp, {force: true}); throw e; }
}
export function readState(dir, name = STATE_FILE) {
  try { return JSON.parse(readFileSync(join(dir, name), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return; throw e; }
}
// The last failed resume, kept apart from the room so it outlives a lost room.
export const FAILURE_FILE = 'agent-chat-resume-failure-v1.json';
export function writeFailure(dir, record) {
  try { writeFileSync(join(dir, FAILURE_FILE), JSON.stringify(record, null, 1), {mode: 0o600}); } catch {}
}
export const clearState = (dir, name = STATE_FILE) => rmSync(join(dir, name), {force: true});
// The identity of a room this chat lost, kept apart from the room so that it outlives it (see chat.mjs, keepPrevious).
export const PREVIOUS_FILE = 'agent-chat-previous-v1.json';
