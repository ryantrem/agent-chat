// Resumable links. Copilot restarts an extension (for example after a managed-settings refresh) by killing its
// process and every process it started (a job object without breakaway on Windows), while the chat itself keeps
// running. So nothing of a room can outlive the process; instead each pair of members agrees, over its live
// authenticated link, on how both sides will reconnect: each side's ICE credentials, DTLS certificate
// fingerprint, UDP port and candidates. After a restart, or when a link drops, both sides rebuild a connection
// from those fixed identities on the same ports (whose NAT mappings are still fresh), with no new invitation and
// nothing relayed. DTLS pins the agreed fingerprints, so only the original members can resume.
import { RTCCertificate, RTCDtlsTransport, RTCPeerConnection } from 'werift';
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const STATE_FILE = 'agent-chat-room-v1.json';
export const iceOf = pc => pc.iceTransports[0]?.connection;
const strip = line => line.replace(/ generation \d+.*$/, '');
const candidateLine = value => typeof value === 'string' && value.length < 300 &&
  /^[A-Za-z0-9+/]+ 1 udp \d+ [0-9A-Fa-f.:]+ \d+ typ (host|srflx|prflx)( raddr [0-9A-Fa-f.:]+ rport \d+)?$/.test(value);
const fingerprintOk = value => typeof value === 'string' && /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(value);
const token = (value, min, max) => typeof value === 'string' && value.length >= min && value.length <= max && /^[A-Za-z0-9+/]+$/.test(value);

export const newCertificate = () => RTCDtlsTransport.generateCertificate();
export const saveCertificate = c => ({key: c.privateKey, pem: c.certPem, hash: c.signatureHash});
export const loadCertificate = s => new RTCCertificate(s.key, s.pem, s.hash);
export const fingerprintOf = c => c.getFingerprints()[0].value;

// This side's identity for resuming a live link: fresh ICE credentials and the port and candidates of the
// selected pair, so the restarted side binds the same port and the peer already knows where to send checks.
export function identity(pc) {
  const ice = iceOf(pc);
  const local = ice?.nominated?.localCandidate;
  if (!local?.port) return;
  const port = local.port;
  const candidates = ice.localCandidates.filter(c => c.port === port || (c.type === 'srflx' && c.relatedPort === port))
    .map(c => strip(c.toSdp())).filter(candidateLine).slice(0, 8);
  return {...credentials(), gen: 1, port, candidates};
}
const credentials = () => ({ufrag: randomBytes(6).toString('base64url').replace(/[-_]/g, 'a'), pwd: randomBytes(18).toString('base64').replace(/[+/=]/g, 'b')});
// After a resume, the link's live ICE identity is the one just used. The next resume needs a new one: a restarted
// peer's checks for the old one would be answered by this side's dead connection, which then never fails over.
export const rotate = mine => ({...mine, ...credentials(), gen: (mine.gen ?? 1) + 1});
export const publicTicket = (mine, cert) => ({ufrag: mine.ufrag, pwd: mine.pwd, gen: mine.gen ?? 1, fingerprint: fingerprintOf(cert), candidates: mine.candidates});
export function validTicket(t) {
  return t && (t.gen === undefined || (Number.isSafeInteger(t.gen) && t.gen > 0)) && token(t.ufrag, 4, 32) && token(t.pwd, 22, 64) && fingerprintOk(t.fingerprint) &&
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

export async function attempt({me, peer, mine, theirs, certificate, wait, signal}) {
  const offerer = me < peer;
  const pc = new RTCPeerConnection({iceServers: [], iceUseDefaultStunServer: false, iceUseTcp: false,
    iceGatheringCompletion: 'blocking', icePortRange: [mine.port, Math.min(65535, mine.port + 1)], certificates: [certificate],
    iceIncomingCheckTimeout: Math.max(1, Math.ceil(wait / 1000)), maxMessageSize: 32768,
    iceFilterStunResponse: ownChecks(() => mine.ufrag)});
  const credentials = () => { const ice = iceOf(pc); ice.localUsername = mine.ufrag; ice.localPassword = mine.pwd; };
  // The whole attempt, including binding the port and setting descriptions, ends by the deadline.
  let expire, stage = 'bind';
  const expired = new Promise((_, reject) => { expire = setTimeout(() => reject(Error('Resume attempt timed out')), wait); });
  expired.catch(() => {});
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
      port: mine.port, mineGen: mine.gen ?? 1, theirsGen: theirs.gen ?? 1, pairs};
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
      await pc.setRemoteDescription({type: 'answer', sdp: describe('answer', theirs)});
    } else {
      await pc.setRemoteDescription({type: 'offer', sdp: describe('offer', theirs)});
      credentials();
      await pc.setLocalDescription(await pc.createAnswer());
    }
    if (!pc.localDescription.sdp.includes(`a=ice-ufrag:${mine.ufrag}`)) throw Error('Resume credentials not applied');
    stage = 'ice';
    pc.iceConnectionStateChange.subscribe(s => { if (s === 'connected' && stage === 'ice') stage = 'dtls'; });
    pc.connectionStateChange.subscribe(s => { if (s === 'connected') stage = 'data channel'; });
    await new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(Error('Resume cancelled'));
      signal?.addEventListener('abort', () => reject(Error('Resume cancelled')), {once: true});
      pc.connectionStateChange.subscribe(s => { if (s === 'failed' || s === 'closed') reject(Error(`Resume ${s}`)); });
      channel.then(c => {
        if (c.readyState === 'open') resolve(); else c.stateChanged.subscribe(s => { if (s === 'open') resolve(); });
      });
    });
    return {pc, dc};
  }
}

// Private room state in the Copilot session's own directory, replaced atomically.
export function writeState(dir, state) {
  const file = join(dir, STATE_FILE), temp = `${file}.${process.pid}.tmp`;
  const fd = openSync(temp, 'w', 0o600);
  try { writeSync(fd, JSON.stringify(state)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, file);
}
export function readState(dir) {
  try { return JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return; throw e; }
}
// The last failed resume, kept apart from the room so it outlives a lost room.
export const FAILURE_FILE = 'agent-chat-resume-failure-v1.json';
export function writeFailure(dir, record) {
  try { writeFileSync(join(dir, FAILURE_FILE), JSON.stringify(record, null, 1), {mode: 0o600}); } catch {}
}
export const clearState = dir => rmSync(join(dir, STATE_FILE), {force: true});
