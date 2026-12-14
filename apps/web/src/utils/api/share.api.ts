/**
 * The single canonical Eden Treaty client for the web app.
 *
 * No other module may construct its own `appbase` client — import `api` from
 * here instead. The empty-string env URL case is deliberately handled in this
 * file: `vite.config.ts` defines it as a literal `""`, and
 * Eden cannot accept a relative base URL (it prepends `https://`, yielding an
 * unparseable `https:///api/...`), so the browser's own origin is used.
 */
import { appbase } from "@podlet/api-client";


export const BASE_URL = typeof window !== 'undefined'
  ? (() => {
      const envUrl = import.meta.env.VITE_API_URL;
      if (envUrl === '') return window.location.origin;
      return envUrl ?? 'http://localhost:3000';
    })()
  : (process.env.API_URL ?? 'http://localhost:3000');

export const api = appbase(BASE_URL).api

