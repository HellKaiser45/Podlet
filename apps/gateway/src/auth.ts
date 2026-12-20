import { timingSafeEqual } from 'node:crypto';

/**
 * Gateway auth guard.
 *
 * Semantics, applied to every request by `createAuthGuard`:
 *
 *  - Loopback peer (`127.0.0.0/8`, `::1`, `::ffff:127.x`) + loopback `Host`
 *    (`localhost`, `*.localhost`, `127.x`, `[::1]`) -> allowed, no token needed.
 *    This keeps the local UI on http://localhost:3000 tokenless (invariant 1).
 *  - Loopback peer + NON-loopback `Host` (e.g. `Host: evil.com`) -> 403, the
 *    DNS-rebinding guard (invariant 3).
 *  - Non-loopback peer: the `Host` (port stripped) must name this server —
 *    `hostname`, `<hostname>.local`, `localhost`, one of `lanIps`, or the host of
 *    `publicUrl` when configured — else 403. The caller must then present the
 *    token either as `Authorization: Bearer <token>` or in the
 *    `podlet_token` cookie. Both are compared with `crypto.timingSafeEqual`
 *    on equal-length buffers; anything else (missing, wrong, wrong length) is
 *    401 `{ error: "unauthorized" }`.
 *  - Pairing: when the request carries `?pair=<token>` with a valid token (from
 *    any peer that passed the Host check) the guard answers 302 to the same
 *    path with the `pair` query param removed and sets
 *    `podlet_token=<token>; Path=/; HttpOnly; SameSite=Lax`. The browser's
 *    follow-up asset and API requests authenticate with that cookie instead of
 *    a token in the URL. The cookie is HttpOnly, so the SPA cannot read it in
 *    JS; the guard accepts the cookie directly, which is what lets those
 *    follow-up requests through.
 *
 * Token values are never logged.
 */

const COOKIE_NAME = 'podlet_token';

/** Strip the `:port` suffix; IPv6 literals keep their brackets. */
function stripPort(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end === -1 ? h : h.slice(0, end + 1);
  }
  const first = h.indexOf(':');
  if (first !== -1 && h.indexOf(':', first + 1) === -1) {
    h = h.slice(0, first);
  }
  return h;
}

/** Loopback peer addresses: 127.0.0.0/8, ::1, ::ffff:127.x. Unknown = no. */
export function isLoopbackRequest(ip: string | undefined): boolean {
  if (!ip) return false;
  const addr = ip.trim().toLowerCase();
  if (addr === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr)) return true;
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr)) return true;
  return false;
}

/** Loopback Host headers: localhost, *.localhost, 127.x, [::1]. */
export function isLoopbackHost(hostHeader: string): boolean {
  const h = stripPort(hostHeader ?? '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (h === '[::1]' || h === '::1') return true;
  return false;
}

/** Equal-length timing-safe string comparison; length mismatch is a reject. */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  try {
    return timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

function cookieToken(request: Request): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === COOKIE_NAME) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

/** Attach to every Python-bound fetch so the core accepts the call. */
export function coreHeaders(coreSecret: string): Record<string, string> {
  return { 'X-Podlet-Core-Secret': coreSecret };
}

export interface AuthGuardOptions {
  token: string;
  /** os.hostname() of this machine. */
  hostname: string;
  /** LAN IPv4 addresses (or their URLs) this server is reachable on. */
  lanIps: string[];
  /** Optional advertised public URL; its host is also accepted. */
  publicUrl?: string;
}

export function createAuthGuard(
  opts: AuthGuardOptions,
): (ctx: any) => void | Response {
  const { token } = opts;

  const allowedHosts = new Set<string>();
  const addHost = (value: string | undefined | null) => {
    if (!value) return;
    const h = stripPort(value);
    if (h) allowedHosts.add(h);
  };
  addHost(opts.hostname);
  if (opts.hostname) addHost(`${opts.hostname.toLowerCase()}.local`);
  addHost('localhost');
  for (const entry of opts.lanIps) {
    addHost(entry);
    try {
      addHost(new URL(entry).hostname);
    } catch {
      // Not a URL: already added as a bare address.
    }
  }
  if (opts.publicUrl) {
    try {
      addHost(new URL(opts.publicUrl).hostname);
    } catch {
      addHost(opts.publicUrl);
    }
  }

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  return (ctx: any): void | Response => {
    const request: Request | undefined = ctx?.request;
    if (!request) return;
    const url = new URL(request.url);
    const hostHeader = request.headers.get('host') ?? '';
    const ip: string | undefined = ctx?.server?.requestIP?.(request)?.address;

    if (isLoopbackRequest(ip)) {
      // Loopback caller: tokenless, but only for a loopback Host.
      if (isLoopbackHost(hostHeader)) return;
      return json(403, { error: 'forbidden' });
    }

    // Non-loopback caller: Host must name this server.
    if (!allowedHosts.has(stripPort(hostHeader))) {
      return json(403, { error: 'forbidden' });
    }

    // Pairing link: swap ?pair=<token> for the HttpOnly cookie and redirect to
    // the same path without the token in the URL.
    const pair = url.searchParams.get('pair');
    if (pair && safeEqual(pair, token)) {
      url.searchParams.delete('pair');
      const location = url.pathname + url.search;
      return new Response(null, {
        status: 302,
        headers: {
          Location: location,
          'Set-Cookie': `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax`,
        },
      });
    }

    const bearer = bearerToken(request);
    const cookie = cookieToken(request);
    if (
      (bearer && safeEqual(bearer, token)) ||
      (cookie && safeEqual(cookie, token))
    ) {
      return;
    }

    return json(401, { error: 'unauthorized' });
  };
}
