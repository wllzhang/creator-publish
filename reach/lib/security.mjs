import net from 'node:net';
import { ReachError } from './result.mjs';

export function domainMatches(host, domain) {
  const h = String(host || '').trim().toLowerCase().replace(/\.+$/, '');
  const d = String(domain || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!h || !d) return false;
  return h === d || h.endsWith(`.${d}`);
}

export function hostMatches(rawUrl, ...domains) {
  if (!rawUrl || domains.length === 0) return false;
  let parsed;
  try {
    parsed = new URL(String(rawUrl).trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return domains.some((d) => domainMatches(host, d));
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function isPrivateOrReservedIPv4(ip) {
  const n = ipv4ToInt(ip);
  if (n === null) return true;
  const ranges = [
    [0x00000000, 0x00ffffff], // 0.0.0.0/8
    [0x0a000000, 0x0affffff], // 10.0.0.0/8
    [0x64400000, 0x647fffff], // 100.64.0.0/10 (CGNAT / Tailscale)
    [0x7f000000, 0x7fffffff], // 127.0.0.0/8
    [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 (link-local / metadata)
    [0xac100000, 0xac1fffff], // 172.16.0.0/12
    [0xc0000000, 0xc00000ff], // 192.0.0.0/24
    [0xc0000200, 0xc00002ff], // 192.0.2.0/24
    [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16
    [0xc6120000, 0xc613ffff], // 198.18.0.0/15
    [0xe0000000, 0xffffffff], // multicast & reserved
  ];
  return ranges.some(([lo, hi]) => n >= lo && n <= hi);
}

function isPrivateOrReservedIPv6(ip) {
  const low = ip.toLowerCase().split('%')[0];
  if (low === '::' || low === '::1') return true;
  const mappedV4 = low.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mappedV4) return isPrivateOrReservedIPv4(mappedV4[1]);
  // fc00::/7 (unique local) -> fc.. or fd..
  if (/^f[cd][0-9a-f]{2}:/i.test(low) || /^f[cd][0-9a-f]{0,2}$/i.test(low)) return true;
  // fe80::/10 (link-local) -> fe8..feb
  if (/^fe[89ab][0-9a-f]?:/i.test(low)) return true;
  return false;
}

export function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain')
  ) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) return isPrivateOrReservedIPv4(host);
  if (ipVer === 6) return isPrivateOrReservedIPv6(host);
  return false;
}

export function assertPublicHttpUrl(rawUrl, { allowDomains = null } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new ReachError('BAD_INPUT', '无效的 URL 格式');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ReachError('BAD_INPUT', `不支持的协议: ${parsed.protocol}，仅支持 http/https`);
  }
  if (parsed.username || parsed.password) {
    throw new ReachError('BAD_INPUT', 'URL 中不允许携带用户名或密码');
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new ReachError('BAD_INPUT', `禁止访问内网、本地或保留地址: ${parsed.hostname}`);
  }
  if (Array.isArray(allowDomains) && allowDomains.length > 0) {
    if (!hostMatches(parsed.href, ...allowDomains)) {
      throw new ReachError('BAD_INPUT', `目标域名不在允许范围: ${parsed.hostname}`);
    }
  }
  return parsed.href;
}

export function scrubString(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/\b(Bearer|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+):([^/@\s]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(/\b(cookie|authorization|x-api-key|sessdata|bili_jct|token|secret)\s*([=:])\s*([^\s;,'"&]+)/gi, '$1$2[REDACTED]');
}

export function scrubCredentials(value) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return scrubString(value);
  if (Array.isArray(value)) return value.map((item) => scrubCredentials(item));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(cookie|cookies|authorization|token|password|secret|api_key|apikey)$/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = scrubCredentials(v);
      }
    }
    return out;
  }
  return value;
}
