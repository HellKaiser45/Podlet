import { Elysia, t } from 'elysia';
import AppContainer from '../runtime';
import { VirtualFileSystem } from '../system/sandbox';
import { FILE_LIMITS, checkUploadBytes } from '../system/file-limits';
import { FileUploadSchema } from '../types';

const vfsCache = new Map<string, VirtualFileSystem>();

function getVFS(rootDir: string, runId: string): VirtualFileSystem {
  const key = `${rootDir}:${runId}`;
  let vfs = vfsCache.get(key);
  if (!vfs) {
    vfs = new VirtualFileSystem(rootDir, runId);
    if (vfsCache.size > 50) {
      const firstKey = vfsCache.keys().next().value;
      if (firstKey !== undefined) vfsCache.delete(firstKey);
    }
    vfsCache.set(key, vfs);
  }
  return vfs;
}

/**
 * Paths travel in the URL percent-encoded (e.g. `artifacts%2Fsub%2Fa.py`) so a
 * nested relative path stays a single path segment. The payload is the plain
 * relative path — no opaque file id is exchanged anymore.
 */
function decodePath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * A synthetic directory row carries `isDir`, `fileCount` and `bytes`; a plain
 * file leaves them absent.
 */
const fileEntrySchema = t.Object({
  name: t.String(),
  vpath: t.String(),
  id: t.String(),
  type: t.UnionEnum(['text', 'image']),
  isDir: t.Optional(t.Boolean()),
  fileCount: t.Optional(t.Number()),
  bytes: t.Optional(t.Number()),
})

/**
 * The gateway's upload limits, served so the web app has none of its own.
 * Mounted at /api/files/limits (this router's own prefix is /file).
 */
export function filesLimitsRoutes() {
  return new Elysia({ prefix: '/files' }).get('/limits', function () {
    return FILE_LIMITS;
  });
}

export default function filesRoutes(container: AppContainer) {
  return new Elysia({ prefix: '/file' })
    .post('/upload', async function ({ body, set }) {
      const files = Array.isArray(body.files) ? body.files : [body.files];

      // Operational guard (empty / over-size only): runs before anything
      // touches the workspace, so a rejected upload leaves no partial tree
      // behind.
      for (const file of files) {
        const rejection = checkUploadBytes(
          new Uint8Array(await file.arrayBuffer()),
        );
        if (rejection !== null) {
          set.status = 413;
          return { error: rejection };
        }
      }

      const virtualManager = getVFS(container.initConfig.podletDir, body.runId)

      const result = await virtualManager.upload(body)

      return result
    }, {
      body: FileUploadSchema,
    })
    .get(
      '/all/:runid',
      async ({ params }) => {
        const vm = getVFS(container.initConfig.podletDir, params.runid)
        const ws = await vm.listFiles('workspace')
        const art = await vm.listFiles('artifacts')
        return ws.concat(art)
      },
      {
        response: t.Array(fileEntrySchema)
      }
    )
    /**
     * One directory level, for the drawer's lazy loading. `:root` is
     * `workspace` or `artifacts`; the rest of the path travels percent-encoded
     * in `?path=` because a nested path is not reliably a single URL segment.
     * `?includeIgnored=1` re-admits gitignored entries (NOISE stays hidden).
     * `?includeNoise=1` re-admits NOISE entries too (the drawer's show-ignored
     * toggle); HEAVY stays a single synthetic row either way.
     */
    .get('/tree/:runid/:root', async ({ params, query }) => {
      const vm = getVFS(container.initConfig.podletDir, params.runid)
      const root = params.root === 'artifacts' ? 'artifacts' : 'workspace'
      const rel = typeof query.path === 'string' ? decodePath(query.path) : ''
      const includeIgnored = query.includeIgnored === '1'
      const includeNoise = query.includeNoise === '1'
      const entries = await vm.listTreeLevel(root, rel, includeIgnored, includeNoise)
      return { entries }
    }, {
      response: t.Object({ entries: t.Array(fileEntrySchema) })
    })
    .get('download-zip/:runid/:folderid', async function ({ params }) {
      const folderPath = decodePath(params.folderid);
      const virtualManager = getVFS(container.initConfig.podletDir, params.runid);
      return virtualManager.streamFolderAsZip(folderPath);
    })
    .get('download/:runid/:fileid', async function ({ params, request, set }) {
      const virtualManager = getVFS(container.initConfig.podletDir, params.runid)
      const file = virtualManager.getFile(decodePath(params.fileid))

      // Resumable downloads: advertise byte ranges and honour a single-range
      // request. Anything else is served whole, exactly as before.
      set.headers['Accept-Ranges'] = 'bytes'

      const range = request.headers.get('range')
      if (range === null) return file

      const size = file.size
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
      if (match === null || (match[1] === '' && match[2] === '')) {
        set.status = 416
        set.headers['Content-Range'] = `bytes */${size}`
        return { error: `Unsupported Range header: "${range}"` }
      }

      const [, startRaw, endRaw] = match
      const start = startRaw === '' ? size - Number(endRaw) : Number(startRaw)
      const end = startRaw === '' || endRaw === '' ? size - 1 : Math.min(Number(endRaw), size - 1)

      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
        set.status = 416
        set.headers['Content-Range'] = `bytes */${size}`
        return { error: `Range "${range}" is not satisfiable for a ${size}-byte file` }
      }

      set.status = 206
      set.headers['Content-Range'] = `bytes ${start}-${end}/${size}`
      set.headers['Content-Length'] = String(end - start + 1)
      set.headers['Content-Type'] = file.type

      return file.slice(start, end + 1)
    })
    .get(':runid/:fileid', async function ({ params }) {
      const virtualManager = getVFS(container.initConfig.podletDir, params.runid)
      return virtualManager.readFileText(decodePath(params.fileid))
    })
    // Delete and edit are the HUMAN's routes, not the agent's: the agent's
    // tools go through updateFile/deleteFile and stay workspace-read-only.
    .delete('/:runid/:fileid', async function ({ params }) {
      const virtualManager = getVFS(container.initConfig.podletDir, params.runid)
      await virtualManager.deleteFileAsHuman(decodePath(params.fileid))
      return { success: true }
    })
    .patch('/:runid/:fileid', async function ({ params, body }) {
      const virtualManager = getVFS(container.initConfig.podletDir, params.runid);
      await virtualManager.updateFileAsHuman(decodePath(params.fileid), body);
      return { success: true };
    }, {
      body: t.String(),
    })


}