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

function fileUrl(runId: string, filePath: string, humanOverride: boolean): string {
  const url = `${BASE_URL}/api/file/${encodeURIComponent(runId)}/${encodeURIComponent(filePath)}`;
  return humanOverride ? `${url}?override=1` : url;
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
  anchor.href = `${BASE_URL}/api/file/download/${encodeURIComponent(runId)}/${encodeURIComponent(filePath)}`;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export async function deleteFile(
  runId: string,
  filePath: string,
  humanOverride = false
): Promise<boolean> {
  const res = await fetch(fileUrl(runId, filePath, humanOverride), { method: "DELETE" });
  return res.ok;
}

export async function updateFileContent(
  runId: string,
  filePath: string,
  content: string,
  humanOverride = false
): Promise<boolean> {
  const res = await fetch(fileUrl(runId, filePath, humanOverride), {
    method: "PATCH",
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    body: content,
  });
  return res.ok;
}

/** Same anchor navigation as a single file; the ZIP is streamed by the gateway. */
export async function downloadFolder(
  runId: string,
  folderPath: string,
  folderName: string
): Promise<void> {
  const anchor = document.createElement("a");
  anchor.href = `${BASE_URL}/api/file/download-zip/${encodeURIComponent(runId)}/${encodeURIComponent(folderPath)}`;
  anchor.download = `${folderName}.zip`;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}