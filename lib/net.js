import dns from 'node:dns';
import net from 'node:net';
import { fetch as undiciFetch, Agent } from 'undici';

// Anyone with an account can ask this server to fetch a web address, so every request is checked to
// make sure it can't reach this machine or a private network (loopback, LAN, cloud metadata, etc.).
// ALLOW_PRIVATE_FETCH=1 turns the check off; it exists only for local testing.
const ALLOW = process.env.ALLOW_PRIVATE_FETCH === '1';
export const USER_AGENT = 'Mozilla/5.0 (compatible; ThereWasThisReader/1.0; +self-hosted)';

function privateV4(ip) {
  const [a, b, c] = ip.split('.').map(Number);
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function privateV6(ip) {
  const l = ip.toLowerCase();
  if (l === '::' || l === '::1') return true;
  const dotted = l.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return privateV4(dotted[1]);
  const hex = l.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const x = parseInt(hex[1], 16);
    const y = parseInt(hex[2], 16);
    return privateV4(`${x >> 8}.${x & 255}.${y >> 8}.${y & 255}`);
  }
  return /^f[cd]/.test(l) || /^fe[89ab]/.test(l) || /^ff/.test(l);
}

// Anything that isn't a plain public IP address counts as private.
export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return privateV4(ip);
  if (net.isIPv6(ip)) return privateV6(ip);
  return true;
}

const blocked = () => new Error('That address points to a private network and cannot be fetched');

// The check runs on the address the connection actually uses, so a hostname that quietly changes
// its DNS answer between our check and the connection cannot slip past.
const agent = new Agent({
  connect: {
    lookup(hostname, options, cb) {
      dns.lookup(hostname, options, (err, address, family) => {
        if (err) return cb(err);
        const list = Array.isArray(address) ? address : [{ address, family }];
        if (list.some((a) => isPrivateIp(a.address))) return cb(blocked());
        cb(null, address, family);
      });
    },
  },
});

async function readCapped(res, max, partial = false) {
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    chunks.push(value);
    if (total > max) {
      await reader.cancel();
      if (partial) break; // the start of the page is enough (headline, social tags)
      throw new Error('That page is too large');
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Fetches a web page or feed as text. Follows up to five redirects, re-checking each one.
export async function fetchText(url, { accept = '*/*', timeoutMs = 20000, maxBytes = 5_000_000, partial = false } = {}) {
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http and https addresses are allowed');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!ALLOW && net.isIP(host) && isPrivateIp(host)) throw blocked();

    const res = await undiciFetch(u, {
      dispatcher: ALLOW ? undefined : agent,
      redirect: 'manual',
      headers: { 'user-agent': USER_AGENT, accept },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      current = new URL(location, u).href;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    return { url: u.href, text: await readCapped(res, maxBytes, partial) };
  }
  throw new Error('Too many redirects');
}
