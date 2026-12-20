import { Elysia, t } from 'elysia';
import AppContainer from '../runtime';
import { coreHeaders } from '../auth';

/**
 * Browser audio -> Python /transcribe. The gateway is a pass-through here: the
 * Python status code and JSON body are returned unchanged so a 400 (undecodable
 * audio) or 500 (model failure) reaches the UI as-is. Nothing is retried and no
 * empty transcript is ever invented.
 */
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export default function transcribeRoutes(container: AppContainer) {
  return new Elysia({ prefix: '/transcribe' }).post(
    '/',
    async ({ body, request, set }) => {
      // Cheapest check first: reject before buffering a huge multipart body.
      const declared = Number(request.headers.get('content-length') ?? '0');
      if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
        set.status = 413;
        return {
          error: `Upload is ${(declared / 1024 / 1024).toFixed(1)}MB — over the 25MB limit`,
        };
      }
      if (body.file.size > MAX_UPLOAD_BYTES) {
        set.status = 413;
        return {
          error: `Upload is ${(body.file.size / 1024 / 1024).toFixed(1)}MB — over the 25MB limit`,
        };
      }

      const form = new FormData();
      form.append('file', body.file, body.file.name || 'recording');
      if (body.language) form.append('language', body.language);
      if (body.model) form.append('model', body.model);

      // Same base-URL convention as fetchCapabilities.
      const baseUrl = (container.initConfig.llmApiUrl ?? '').replace(/\/$/, '');

      let res: Response;
      try {
        res = await fetch(`${baseUrl}/transcribe`, {
          method: 'POST',
          headers: container.initConfig.coreSecret ? coreHeaders(container.initConfig.coreSecret) : undefined,
          body: form,
        });
      } catch (e: any) {
        set.status = 502;
        return { error: `Could not reach the transcription service: ${e?.message ?? String(e)}` };
      }

      const raw = await res.text();
      set.status = res.status;
      set.headers['content-type'] = res.headers.get('content-type') ?? 'application/json';
      try {
        return raw ? JSON.parse(raw) : { error: 'Transcription service returned an empty body' };
      } catch {
        // Non-JSON upstream body: hand the raw text back rather than dropping it.
        return { error: raw };
      }
    },
    {
      body: t.Object({
        file: t.File(),
        language: t.Optional(t.String()),
        model: t.Optional(t.String()),
      }),
    },
  );
}