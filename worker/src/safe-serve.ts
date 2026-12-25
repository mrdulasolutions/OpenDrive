/**
 * Headers for serving user-uploaded blobs from the console's own origin.
 *
 * A file's stored `format` is whatever the uploader declared (an agent, a
 * sandbox token, or an anonymous dropbox visitor), so it can be text/html,
 * image/svg+xml, application/xhtml+xml, etc. Served inline on this origin,
 * such a file runs script with access to the console's localStorage (which
 * holds the signed-in API key). To prevent that:
 *
 *  - only passive media types render inline; everything else is forced to
 *    download with `Content-Disposition: attachment`;
 *  - every response carries a CSP `sandbox` (opaque origin, no script), except
 *    PDFs, which browsers refuse to open in their viewer under `sandbox`.
 */

const INLINE_SAFE_EXACT = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "application/pdf",
  "application/octet-stream",
  "application/json",
  "text/plain",
  "text/csv",
  "text/markdown",
  "text/tab-separated-values",
]);

const SANDBOX_CSP = "sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'";

export function baseMimeType(format: string | null | undefined): string {
  return (format || "application/octet-stream").split(";")[0].trim().toLowerCase();
}

export function isInlineSafeMime(format: string | null | undefined): boolean {
  const base = baseMimeType(format);
  if (INLINE_SAFE_EXACT.has(base)) return true;
  return base.startsWith("video/") || base.startsWith("audio/");
}

function contentDisposition(kind: "inline" | "attachment", filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\\r\n]/g, "_") || "download";
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * Applies safe Content-Type / Content-Disposition / CSP headers for a blob.
 * `forceDownload` always uses `attachment` (e.g. explicit download requests).
 */
export function applySafeBlobHeaders(
  headers: Headers,
  format: string | null | undefined,
  filename: string,
  forceDownload = false
): void {
  const base = baseMimeType(format);
  const inline = !forceDownload && isInlineSafeMime(base);
  // Never echo an attacker-chosen active type back to the browser.
  headers.set("Content-Type", isInlineSafeMime(base) ? (format || base) : "application/octet-stream");
  headers.set("Content-Disposition", contentDisposition(inline ? "inline" : "attachment", filename));
  headers.set("X-Content-Type-Options", "nosniff");
  if (base !== "application/pdf") {
    headers.set("Content-Security-Policy", SANDBOX_CSP);
  }
}
