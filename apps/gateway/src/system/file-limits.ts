/**
 * The one place where upload limits are defined.
 *
 * Contract: **every** file type is accepted. The file is stored in the run's
 * `workspace/` as its original bytes, whatever it is (image, PDF, office
 * document, plain text, executable, archive, font, unknown binary). The model
 * is told the file exists at that path and can read or inspect it with its
 * tools.
 *
 * The only two rejections are:
 *
 *  - an **empty** file (`byteLength === 0`), and
 *  - a file **over `maxBytes`**, the single enforced cap.
 *
 * There is no extension-based rejection of any kind.
 *
 * `categories[].maxBytes` is kept as an *informational* per-category hint the
 * web app may display; it is not enforced. The enforced cap is `maxBytes`.
 *
 * The web app has no limits of its own — it fetches this structure from
 * `/api/files/limits` and validates against it.
 */
export const FILE_LIMITS = {
  maxBytes: 200 * 1024 * 1024,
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
  maxBytesDefault: 10 * 1024 * 1024,
} as const;

export type FileLimits = typeof FILE_LIMITS;

/**
 * Operational guard for the upload route. Every file type is accepted; the
 * payload is only rejected when it is empty or larger than the single enforced
 * cap. Returns a human-readable reason when the upload must be rejected, or
 * null when it may proceed.
 */
export function checkUploadBytes(bytes: Uint8Array): string | null {
  if (bytes.byteLength === 0) return "empty file";
  if (bytes.byteLength > FILE_LIMITS.maxBytes) {
    const limitMb = (FILE_LIMITS.maxBytes / 1024 / 1024).toFixed(0);
    const sizeMb = (bytes.byteLength / 1024 / 1024).toFixed(1);
    return `file is ${sizeMb}MB — over the ${limitMb}MB limit`;
  }
  return null;
}