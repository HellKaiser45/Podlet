import { createSignal } from "solid-js";
import { appbase } from "@podlet/api-client";
import type { Attachment } from "../types/files";

// ─── Eden client ─────────────────────────────────────────────────────────────

/**
 * Treaty takes the server root: the `/api` segment comes from the gateway's own
 * route tree, so this is `BASE` from http.ts without the `/api` suffix.
 */
const API_ROOT = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

const api = appbase(API_ROOT).api;

// ─── Limits ─────────────────────────────────────────────────────────────────
//
// The gateway owns these numbers (/api/files/limits, derived from what its
// parsing branches actually accept). The web app keeps no copy of its own: it
// fetches them once and validates against whatever the gateway reports.

export interface FileLimits {
  maxBytes: number;
  categories: {
    text: { maxBytes: number; extensions: string; policy: string };
    document: { maxBytes: number; extensions: string[] };
    pdf: { maxBytes: number };
    image: { maxBytes: number; mimes: string[] };
  };
  maxBytesDefault: number;
}

const [fileLimits, setFileLimits] = createSignal<FileLimits | null>(null);
const [attachmentError, setAttachmentError] = createSignal<string | null>(null);

let limitsRequest: Promise<FileLimits> | null = null;

async function fetchFileLimits(): Promise<FileLimits> {
  const { data, error } = await api.files.limits.get();
  if (error || !data) {
    const status = error && typeof error.status === "number" ? error.status : 0;
    throw new Error(`Could not load upload limits from the gateway (HTTP ${status})`);
  }
  return data as unknown as FileLimits;
}

/**
 * The gateway's limits, fetched once. A failure is thrown, never swallowed:
 * without them there is no correct way to validate an upload.
 */
export async function loadFileLimits(): Promise<FileLimits> {
  const cached = fileLimits();
  if (cached) return cached;

  if (limitsRequest === null) {
    limitsRequest = fetchFileLimits().then(
      (limits) => {
        setFileLimits(limits);
        limitsRequest = null;
        return limits;
      },
      (err) => {
        limitsRequest = null;
        throw err;
      },
    );
  }
  return limitsRequest;
}

// Store init, same as the other stores loading their config on import.
loadFileLimits().catch((err) => {
  setAttachmentError(err instanceof Error ? err.message : String(err));
});

// ─── Validation ─────────────────────────────────────────────────────────────

type Category = "text" | "image" | "audio" | "video";

/**
 * The label decides which native part the bubble renders and which streams the
 * gateway may forward natively; it never gates the upload — unrecognised mimes
 * fall through to "text" and the gateway routes them to the workspace.
 */
function categoryOf(file: File): Category {
  if (file.type.startsWith("image/")) return "image";
  if (file.type.startsWith("audio/")) return "audio";
  if (file.type.startsWith("video/")) return "video";
  return "text";
}

/**
 * Throws with a human-readable reason when the file may not be uploaded.
 *
 * Every file type is accepted; the only rejection is size over the gateway's
 * single enforced cap.
 */
function assertWithinLimits(file: File, limits: FileLimits): void {
  if (file.size > limits.maxBytes) {
    throw new Error(
      `"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)}MB — over the ` +
      `${(limits.maxBytes / 1024 / 1024).toFixed(0)}MB limit`,
    );
  }
}

// ─── Attachments ────────────────────────────────────────────────────────────

export const [attachments, setAttachments] = createSignal<Attachment[]>([]);

export { attachmentError, setAttachmentError };

function uniqueName(name: string): string {
  if (!attachments().some(a => a.name === name)) return name;

  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot) : "";
  const base = name.slice(0, name.length - ext.length);

  let candidate = name;
  let counter = 1;
  while (attachments().some(a => a.name === candidate)) {
    candidate = `${base} (${counter})${ext}`;
    counter++;
  }
  return candidate;
}

/**
 * Validate and attach the picked files. Files that fail validation are not
 * substituted or silently dropped — they are reported through
 * `attachmentError`; a failure to load the limits throws.
 */
export async function processFile(files: File[]) {
  setAttachmentError(null);
  const limits = await loadFileLimits();

  const rejected: string[] = [];

  for (const file of files) {
    try {
      assertWithinLimits(file, limits);
    } catch (err) {
      rejected.push(err instanceof Error ? err.message : String(err));
      continue;
    }

    const newFile: Attachment = {
      name: uniqueName(file.name),
      type: categoryOf(file),
      file,
    };

    setAttachments(prev => [...prev, newFile]);
  }

  if (rejected.length > 0) setAttachmentError(rejected.join(" · "));
}

export const removeAttachment = (name: string) =>
  setAttachments(prev => prev.filter(a => a.name !== name));