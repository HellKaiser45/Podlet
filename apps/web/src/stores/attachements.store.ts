import { createSignal } from "solid-js";
import type { Attachment } from "../types/files";

// ─── Limits ─────────────────────────────────────────────────────────────────
//
// The gateway owns these numbers (/api/files/limits, derived from what its
// parsing branches actually accept). The web app keeps no copy of its own: it
// fetches them once and validates against whatever the gateway reports.

export interface FileLimits {
  categories: {
    text: { maxBytes: number; extensions: string; policy: string };
    document: { maxBytes: number; extensions: string[] };
    pdf: { maxBytes: number };
    image: { maxBytes: number; mimes: string[] };
  };
  deny: { extensions: string[]; reason: string };
  maxBytesDefault: number;
}

const BASE = (import.meta.env.VITE_API_URL ?? "http://localhost:3000") + "/api";

const [fileLimits, setFileLimits] = createSignal<FileLimits | null>(null);
const [attachmentError, setAttachmentError] = createSignal<string | null>(null);

let limitsRequest: Promise<FileLimits> | null = null;

async function fetchFileLimits(): Promise<FileLimits> {
  const res = await fetch(BASE + "/files/limits");
  if (!res.ok) {
    throw new Error(`Could not load upload limits from the gateway (HTTP ${res.status})`);
  }
  return (await res.json()) as FileLimits;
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

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

type Category = "text" | "document" | "pdf" | "image";

function extensionOf(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx <= 0 ? "" : name.slice(idx + 1).toLowerCase();
}

function categoryOf(file: File, limits: FileLimits): Category {
  const ext = extensionOf(file.name);
  if (limits.categories.image.mimes.includes(file.type) || IMAGE_EXTENSIONS.has(ext)) {
    return "image";
  }
  if (ext === "pdf") return "pdf";
  if (limits.categories.document.extensions.includes(ext)) return "document";
  // Unknown extension and not denied: text-first. The gateway decodes it as
  // UTF-8 or rejects it with a clear error.
  return "text";
}

function maxBytesFor(category: Category, limits: FileLimits): number {
  switch (category) {
    case "document": return limits.categories.document.maxBytes;
    case "pdf": return limits.categories.pdf.maxBytes;
    case "image": return limits.categories.image.maxBytes;
    case "text": return limits.categories.text.maxBytes;
  }
}

/** Throws with a human-readable reason when the file may not be uploaded. */
function assertWithinLimits(file: File, limits: FileLimits): void {
  const ext = extensionOf(file.name);

  // Deny-list by extension first: it overrides every category.
  if (ext !== "" && limits.deny.extensions.includes(ext)) {
    throw new Error(`"${file.name}" is ${limits.deny.reason} (.${ext})`);
  }

  const category = categoryOf(file, limits);
  const maxBytes = maxBytesFor(category, limits);
  if (file.size > maxBytes) {
    throw new Error(
      `"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)}MB — over the ` +
      `${(maxBytes / 1024 / 1024).toFixed(0)}MB ${category} limit`,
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
      type: categoryOf(file, limits) === "image" ? "image" : "text",
      file,
    };

    setAttachments(prev => [...prev, newFile]);
  }

  if (rejected.length > 0) setAttachmentError(rejected.join(" · "));
}

export const removeAttachment = (name: string) =>
  setAttachments(prev => prev.filter(a => a.name !== name));