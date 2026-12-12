import { lookup } from 'node:dns/promises';
import net from 'node:net';

// The server fetches URLs that clients hand it (/proxy, /proxy-transcode, /epg).
// Exposed to the internet, that would let anyone reach the server's private
// side (localhost, Docker, the tailnet, the LAN, cloud metadata). Every target,
// and every redirect hop, must resolve only to public addresses.

const BLOCKED_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

const blockList = new net.BlockList();
for (const [addr, prefix] of BLOCKED_V4) blockList.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
  ['64:ff9b::', 96], ['2001:db8::', 32], ['100::', 64],
]) blockList.addSubnet(addr, prefix, 'ipv6');

// Optional allow-list: RWX_ALLOWED_HOSTS="provider.tv,epg.example.com" limits
// targets to those hosts and their subdomains. Empty = any public host.
const ALLOWED_HOSTS = (process.env.RWX_ALLOWED_HOSTS || '')
  .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

export class BlockedTargetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BlockedTargetError';
  }
}

function isBlockedAddress(address) {
  const family = net.isIPv6(address) ? 'ipv6' : 'ipv4';
  const mapped = family === 'ipv6' && /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return blockList.check(mapped[1], 'ipv4');
  return blockList.check(address, family);
}

/** Throws BlockedTargetError unless the URL is http(s) and resolves only to public addresses. */
export async function assertPublicUrl(urlLike) {
  const url = urlLike instanceof URL ? urlLike : new URL(urlLike);
  if (!['http:', 'https:'].includes(url.protocol)) throw new BlockedTargetError('Unsupported protocol');

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (ALLOWED_HOSTS.length && !ALLOWED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
    throw new BlockedTargetError('Host not allowed');
  }

  const addresses = net.isIP(host) ? [host] : (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
  if (!addresses.length) throw new BlockedTargetError('Host did not resolve');
  if (addresses.some(isBlockedAddress)) throw new BlockedTargetError('Target address not allowed');
  return url;
}

/** fetch() that checks the target and every redirect hop (max 5) with assertPublicUrl. */
export async function guardedFetch(urlLike, options = {}) {
  let url = await assertPublicUrl(urlLike);
  for (let hop = 0; hop <= 5; hop += 1) {
    const response = await fetch(url, { ...options, redirect: 'manual' });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) {
      // Callers read upstream.url to resolve relative playlist entries.
      return hop === 0 ? response : withUrl(response, url);
    }
    try { await response.body?.cancel(); } catch { /* ignore */ }
    url = await assertPublicUrl(new URL(location, url));
  }
  throw new BlockedTargetError('Too many redirects');
}

// fetch() with redirect:'manual' reports the URL we asked for; after following
// hops ourselves, expose the final URL the same way redirect:'follow' would.
function withUrl(response, url) {
  return new Proxy(response, {
    get(target, prop) {
      if (prop === 'url') return url.toString();
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
