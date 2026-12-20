import { Elysia } from 'elysia';
import { getNetworkInfo, resolvePublicUrl, pairingUrl, loadOrCreateSecrets } from '@podlet/config';
import AppContainer from '../runtime';
import { isLoopbackRequest } from '../auth';

function lanUrlsFor(port: number): string[] {
  return getNetworkInfo(port).lanUrls;
}

/** The https twin of an http URL, on the TLS port (port + 1). */
function toHttps(baseUrl: string, httpsPort: number): string {
  try {
    const url = new URL(baseUrl);
    url.protocol = 'https:';
    url.port = String(httpsPort);
    return url.toString();
  } catch {
    return baseUrl;
  }
}

export default function networkRoutes(container: AppContainer) {
  return new Elysia({ prefix: '/network' }).get('/', async ({ request, set, server }) => {
    // This payload carries the gateway token, so it is loopback-only. The auth
    // guard already lets a paired LAN peer through with the shared token; that
    // would hand the token to anything on the LAN that ever paired, so the
    // loopback check is repeated here as the actual authorization decision.
    const ip: string | undefined = (server as any)?.requestIP?.(request)?.address;
    if (!isLoopbackRequest(ip)) {
      set.status = 403;
      return { error: 'forbidden' };
    }

    const port = container.initConfig.port;
    const token = (await loadOrCreateSecrets(container.initConfig.podletDir)).token;
    const publicUrl = resolvePublicUrl(container.initConfig);
    const httpsPort = port + 1;
    const https = container.initConfig.https === true;

    return {
      lanUrls: lanUrlsFor(port),
      publicUrl,
      pairingUrl: pairingUrl(publicUrl, token),
      httpsUrl: https ? toHttps(publicUrl, httpsPort) : null,
      httpsPairingUrl: https ? pairingUrl(toHttps(publicUrl, httpsPort), token) : null,
    };
  });
}
