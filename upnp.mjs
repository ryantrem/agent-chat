import dgram from 'node:dgram';

// Best-effort UPnP IGD port mapping so peers behind symmetric NAT can reach our server-reflexive candidate.
const WAN = /urn:schemas-upnp-org:service:WAN(IP|PPP)Connection:\d/;
let gateway;

function discover(timeout = 1500) {
  return new Promise(resolve => {
    const s = dgram.createSocket('udp4');
    const done = value => { clearTimeout(t); try { s.close(); } catch {} resolve(value); };
    const t = setTimeout(() => done(undefined), timeout);
    s.on('error', () => done(undefined));
    s.on('message', m => {
      const loc = /^location:\s*(\S+)/im.exec(m.toString())?.[1];
      if (loc) done(loc);
    });
    s.bind(() => s.send('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\n' +
      'ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n', 1900, '239.255.255.250'));
  });
}

async function findGateway() {
  if (gateway !== undefined) return gateway;
  try {
    const loc = await discover();
    if (!loc) return gateway = null;
    const xml = await (await fetch(loc, {signal: AbortSignal.timeout(2000)})).text();
    for (const svc of xml.split(/<service>/i).slice(1)) {
      const type = /<serviceType>([^<]+)/i.exec(svc)?.[1];
      const ctl = /<controlURL>([^<]+)/i.exec(svc)?.[1];
      if (type && ctl && WAN.test(type)) return gateway = {type, url: new URL(ctl, loc).href, local: new URL(loc).hostname};
    }
  } catch {}
  return gateway = null;
}

async function soap(g, action, body) {
  const res = await fetch(g.url, {method: 'POST', signal: AbortSignal.timeout(2000),
    headers: {'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${g.type}#${action}"`},
    body: `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ` +
      `s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${g.type}">${body}` +
      `</u:${action}></s:Body></s:Envelope>`});
  const text = await res.text();
  if (!res.ok) throw Error(`${action} ${res.status}`);
  return text;
}

// candidates: werift local candidates. Returns a release function and the mapped ports.
export async function mapReflexive(candidates, lease = 900) {
  if (process.env.PEER_CHAT_UPNP === '0') return {ports: [], release() {}};
  const srflx = candidates.filter(c => c.type === 'srflx' && c.transport.toLowerCase() === 'udp' && c.relatedPort &&
    c.relatedAddress && !['0.0.0.0', '::'].includes(c.relatedAddress));
  if (!srflx.length) return {ports: [], release() {}};
  const g = await findGateway();
  if (!g) return {ports: [], release() {}};
  let external;
  try { external = /<NewExternalIPAddress>([^<]+)/i.exec(await soap(g, 'GetExternalIPAddress', ''))?.[1]; } catch {}
  const ports = [];
  for (const c of srflx) {
    if (external && c.host !== external) continue;
    try {
      await soap(g, 'AddPortMapping', `<NewRemoteHost></NewRemoteHost><NewExternalPort>${c.port}</NewExternalPort>` +
        `<NewProtocol>UDP</NewProtocol><NewInternalPort>${c.relatedPort}</NewInternalPort>` +
        `<NewInternalClient>${c.relatedAddress}</NewInternalClient><NewEnabled>1</NewEnabled>` +
        `<NewPortMappingDescription>agent-chat</NewPortMappingDescription><NewLeaseDuration>${lease}</NewLeaseDuration>`);
      ports.push(c.port);
    } catch {}
  }
  return {ports, release() {
    for (const port of ports) soap(g, 'DeletePortMapping', `<NewRemoteHost></NewRemoteHost><NewExternalPort>${port}</NewExternalPort>` +
      `<NewProtocol>UDP</NewProtocol>`).catch(() => {});
  }};
}
