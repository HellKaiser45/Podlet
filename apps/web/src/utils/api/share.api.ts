/**
 * The single canonical Eden Treaty client for the web app.
 *
 * No other module may construct its own `appbase` client — import `api` from
 * here instead. The missing/empty env URL case is deliberately handled in this
 * file: `vite.config.ts` defines `VITE_API_URL` as a literal `""`, and
 * Eden cannot accept a relative base URL (it prepends `https://`, yielding an
 * unparseable `https:///api/...`), so the browser's own origin is used. There
 * is no `localhost` fallback: a defaulted dev origin would point at the wrong
 * backend in every deployed build.
 */
import { appbase } from "@podlet/api-client";

export const BASE_URL = (() => {
  const envUrl = import.meta.env.VITE_API_URL;
  // Absent or empty (`""` from define) both mean "same origin as the app".
  if (!envUrl) return window.location.origin;
  return envUrl;
})();

export const api = appbase(BASE_URL).api;
