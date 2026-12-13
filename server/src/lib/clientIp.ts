import { config } from './config';

/**
 * The `trust proxy` setting shared by Express (`req.ip`) and the socket layer
 * (`socketClientIp`): `TRUST_PROXY` (hop count, or "true") overrides; on
 * Render / production one proxy hop is trusted; locally none.
 */
export function trustProxySetting(): number | boolean | null {
  const raw = process.env.TRUST_PROXY?.trim();
  if (raw) return /^\d+$/.test(raw) ? Number(raw) : raw === 'true';
  if (config.isProd || process.env.RENDER) return 1;
  return null;
}

/** "::ffff:1.2.3.4" → "1.2.3.4"; trims spaces. */
function normalizeIp(ip: string): string {
  const t = ip.trim();
  return t.startsWith('::ffff:') ? t.slice(7) : t;
}

/**
 * The client address the way Express computes `req.ip` for the same trust
 * setting: walk `X-Forwarded-For` from the right, skipping `hops` trusted
 * proxies (`true` = trust all → left-most entry). Null when unknown.
 */
export function clientIpFrom(
  remoteAddress: string | undefined | null,
  forwardedFor: string | string[] | undefined,
  trust: number | boolean | null = trustProxySetting(),
): string | null {
  const remote = remoteAddress ? normalizeIp(remoteAddress) : '';
  if (!trust) return remote || null;
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor ?? '';
  const chain = header.split(',').map(normalizeIp).filter(Boolean);
  const addrs = [...chain, remote].filter(Boolean);
  if (addrs.length === 0) return null;
  if (trust === true) return addrs[0]!;
  return addrs[Math.max(0, addrs.length - 1 - trust)]!;
}
