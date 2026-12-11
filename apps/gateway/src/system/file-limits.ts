import { extname } from "node:path";

/**
 * The one place where upload limits are defined.
 *
 * These numbers are derived from the parsing branches in `sandbox.ts`
 * (`getAttachmentCategory` / `resolveAttachment` / `generateContentBlock`):
 *
 *  - `document` extensions are exactly `DOCUMENT_EXTENSIONS` (the formats
 *    handed to `officeparser`), minus `pdf`, which has its own branch.
 *  - `pdf` is capped by pdfjs rendering: a PDF becomes one image part per page
 *    and `MAX_PDF_PAGES` bounds the page count, not the bytes.
 *  - `image` mimes are exactly what `prepareImage` / `see_image` accept, and
 *    20MB is the cap `prepareFileContext` already applies.
 *  - `text` is everything else: the file is decoded as strict UTF-8, so
 *    "accepted" means "decodes as UTF-8", not "has a known extension".
 *  - `deny` is the hard floor: formats the gateway cannot parse at all and
 *    that no branch above would accept.
 *
 * The web app has no limits of its own — it fetches this structure from
 * `/api/files/limits` and validates against it.
 */
export const FILE_LIMITS = {
  categories: {
    text: {
      maxBytes: 10 * 1024 * 1024,
      extensions: "any-text",
      policy: "utf8-first",
    },
    document: {
      maxBytes: 25 * 1024 * 1024,
      extensions: [
        "docx", "odt", "rtf",
        "pptx", "odp",
        "xlsx", "xls", "ods",
      ],
    },
    pdf: {
      maxBytes: 25 * 1024 * 1024,
    },
    image: {
      maxBytes: 20 * 1024 * 1024,
      mimes: ["image/png", "image/jpeg", "image/webp", "image/gif"],
    },
  },
  deny: {
    extensions: [
      "exe", "dll", "so", "bin", "wasm", "class", "pyc",
      "zip", "tar", "gz", "7z", "rar", "iso",
      "sqlite", "db",
      "ttf", "otf", "woff", "woff2",
      "psd", "blend", "fbx", "glb",
    ],
    reason: "binary, not parseable",
  },
  maxBytesDefault: 10 * 1024 * 1024,
} as const;

export type FileLimits = typeof FILE_LIMITS;

const DENY_EXTENSIONS = new Set<string>(FILE_LIMITS.deny.extensions);
const DOCUMENT_EXTENSIONS = new Set<string>(FILE_LIMITS.categories.document.extensions);
const IMAGE_EXTENSIONS = new Set<string>(["png", "jpg", "jpeg", "webp", "gif"]);

/** Lowercase extension without the dot, or "" when the name has none. */
export function extensionOf(filename: string): string {
  return extname(filename).toLowerCase().replace(/^\./, "");
}

/**
 * True for a type some gateway branch can actually parse: an office document,
 * a PDF, or an image. These are allowed to contain binary bytes.
 */
export function isParseableExtension(ext: string): boolean {
  return ext === "pdf" || DOCUMENT_EXTENSIONS.has(ext) || IMAGE_EXTENSIONS.has(ext);
}

export function isDeniedExtension(ext: string): boolean {
  return DENY_EXTENSIONS.has(ext);
}

function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Magic-byte guard for the upload route.
 *
 * A null byte in the first 4KB means the payload is binary. That is fine for a
 * format a real branch parses (PNG/JPEG/PDF/office all contain nulls) and it is
 * the deny-list's whole point; everything else must still decode as UTF-8 or it
 * would be stored as mojibake text. Returns a human-readable reason when the
 * upload must be rejected, or null when it may proceed.
 */
export function checkUploadBytes(bytes: Uint8Array, filename: string): string | null {
  const head = bytes.subarray(0, 4096);
  if (!head.includes(0)) return null;

  const ext = extensionOf(filename);
  const label = ext ? `.${ext}` : `"${filename}"`;

  if (isDeniedExtension(ext)) {
    return `${label} is ${FILE_LIMITS.deny.reason}`;
  }
  if (isParseableExtension(ext)) return null;
  if (!isValidUtf8(bytes)) {
    return `${label} is binary and not valid UTF-8; it is neither a parseable document, a PDF nor an image`;
  }
  return null;
}