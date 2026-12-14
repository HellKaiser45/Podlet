import { api, BASE_URL } from "./share.api";

type FileItem = Awaited<ReturnType<typeof fetchFiles>>[number];
type FilesByOrigin = Record<"workspace" | "artifact", FileItem[]>;

export async function fetchFiles(runId: string) {
  const { data, error } = await api.file.all({ runid: runId }).get();
  if (error || !data) return [];
  return data;
}

export function groupFilesByOrigin(files: FileItem[]): FilesByOrigin {
  return files.reduce<FilesByOrigin>(
    (acc, file) => {
      if (file.vpath.startsWith("workspace/")) {
        acc.workspace.push(file);
      } else if (file.vpath.startsWith("artifacts/")) {
        acc.artifact.push(file);
      }
      return acc;
    },
    { workspace: [], artifact: [] }
  );
}

function fileUrl(runId: string, filePath: string): string {
  return `${BASE_URL}/api/file/${encodeURIComponent(runId)}/${encodeURIComponent(filePath)}`;
}

/**
 * Navigate to the download URL instead of fetching it.
 *
 * The browser streams the response straight to disk, so a large file never sits
 * in page memory and never needs a blob URL. The gateway sets
 * Content-Disposition, and its Range support makes the download resumable.
 */
export async function downloadFile(
  runId: string,
  filePath: string,
  fileName: string
): Promise<void> {
  const anchor = document.createElement("a");
  // Raw URL by design: browser <a href> navigation for streamed download — not an Eden call site.
  anchor.href = `${BASE_URL}/api/file/download/${encodeURIComponent(runId)}/${encodeURIComponent(filePath)}`;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/**
 * Bytes of a generated artifact, for every media element and link on a card.
 * The path is a virtual path ("artifacts/generated/x.png") and is encoded whole,
 * so the slashes survive as part of one path segment.
 */
export function artifactFileUrl(runId: string, filePath: string): string {
  // Raw URL by design: browser <a href> navigation for streamed download — not an Eden call site.
  return `${BASE_URL}/api/file/download/${encodeURIComponent(runId)}/${encodeURIComponent(filePath)}`;
}

export async function deleteFile(
  runId: string,
  filePath: string
): Promise<boolean> {
  // EDEN-TODO: param encoding differs — Eden treaty appends dynamic path params
  // verbatim (no percent-encoding), so "artifacts/sub/a.py" would become three
  // URL segments instead of one encoded segment and miss /:runid/:fileid.
  const res = await fetch(fileUrl(runId, filePath), { method: "DELETE" });
  return res.ok;
}

export async function updateFileContent(
  runId: string,
  filePath: string,
  content: string
): Promise<boolean> {
  // EDEN-TODO: param encoding differs — same verbatim-param issue as deleteFile:
  // the virtual path must travel as ONE percent-encoded segment.
  const res = await fetch(fileUrl(runId, filePath), {
    method: "PATCH",
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    body: content,
  });
  return res.ok;
}

/**
 * One directory level of a virtual root, for lazy tree expansion.
 *
 * `path` is a percent-encoded path relative to the root ("" = the root itself).
 * `showIgnored` is the drawer's toggle: it re-admits BOTH gitignored entries
 * and NOISE entries (node_modules, .git, …). HEAVY directories stay a single
 * synthetic, downloadable row either way.
 */
export async function fetchTreeLevel(
  runId: string,
  root: "workspace" | "artifacts",
  path = "",
  showIgnored = false,
): Promise<FileItem[]> {
  // Only `runid` and `root` are path params here (a plain id and a fixed literal),
  // so Eden's verbatim params stay byte-identical to the old hand-built URL; the
  // virtual path travels as a query value, which Eden does percent-encode.
  const query: { path?: string; includeIgnored?: string; includeNoise?: string } = {};
  if (path) query.path = path;
  if (showIgnored) {
    query.includeIgnored = "1";
    query.includeNoise = "1";
  }
  const { data, error } = await api.file.tree({ runid: runId })({ root }).get({ query });
  if (error) {
    const status = (error as { status?: number } | null)?.status ?? 0;
    throw new Error(`GET /api/file/tree/${root} failed: ${status}`);
  }
  if (!data) throw new Error(`GET /api/file/tree/${root} failed: empty response`);
  return data.entries;
}

/** Same anchor navigation as a single file; the ZIP is streamed by the gateway. */
export async function downloadFolder(
  runId: string,
  folderPath: string,
  folderName: string
): Promise<void> {
  const anchor = document.createElement("a");
  // Raw URL by design: browser <a href> navigation for streamed download — not an Eden call site.
  anchor.href = `${BASE_URL}/api/file/download-zip/${encodeURIComponent(runId)}/${encodeURIComponent(folderPath)}`;
  anchor.download = `${folderName}.zip`;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}
