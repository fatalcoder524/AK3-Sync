import { githubAcceptFor, isGithubApiUrl } from "./httpHeaders";
import type { ActiveDownload } from "../types";
import type { FileStore } from "./fileStore";
import { buildDownloadRelPath, writeBinaryFile } from "./storage";

export interface DownloadProgress {
  progress: number; // 0..100
  speedLabel: string;
  etaLabel: string;
}

export interface DownloadResult {
  relPath: string;
  bytes: number;
  sha256?: string;
  verified: boolean;
}

export interface DownloadOptions {
  token?: string | null;
  signal: AbortSignal;
  /** Target store for the binary (defaults to the active backend). */
  store?: FileStore | null;
  onProgress?: (p: DownloadProgress) => void;
}

/**
 * Translate a raw fetch failure into an actionable reason. GitHub release/CI
 * URLs are cross-origin and do not send CORS headers, so browser-side
 * backends (OPFS / IndexedDB / localStorage / Memory) cannot fetch them.
 */
export function describeDownloadError(err: unknown): string {
  if (err instanceof DOMException && err.name === "AbortError") {
    return "Download cancelled.";
  }
  if (err instanceof TypeError && /failed to fetch|networkerror|network error/i.test(err.message)) {
    return "Blocked by the WebView (CORS): github.com does not allow cross-origin downloads. Switch the storage backend to KernelSU (native I/O) - it downloads via shell curl/wget instead.";
  }
  if (err instanceof Error && err.message) return err.message;
  return "Unknown download error.";
}

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "-";
  if (bytesPerSec < 1024) return `${bytesPerSec.toFixed(0)} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatEta(remainingBytes: number, bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "-";
  const sec = remainingBytes / bytesPerSec;
  if (sec < 0.8) return "<1s";
  if (sec < 60) return `~${Math.ceil(sec)}s`;
  return `~${Math.ceil(sec / 60)}m`;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string | undefined> {
  try {
    if (typeof crypto === "undefined" || !crypto.subtle) return undefined;
    const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return undefined;
  }
}

/**
 * Really download a file over HTTP(S) into the active storage backend under
 * `downloads/...`, streaming progress via `fetch` + ReadableStream. CI artifact
 * URLs on `api.github.com` need the saved PAT as a Bearer token.
 */
export async function downloadFileToStore(
  meta: Omit<ActiveDownload, "progress" | "speedLabel" | "etaLabel">,
  options: DownloadOptions
): Promise<DownloadResult> {
  if (!meta.downloadUrl) {
    throw new Error("No download URL for this file.");
  }

  const relPath = buildDownloadRelPath({
    repoSlug: meta.repoSlug,
    sourceKind: meta.sourceKind,
    sourceLabel: meta.sourceLabel,
    commitSha: meta.commitSha,
    fileName: meta.fileName,
  });

  /**
   * The media type has to match the endpoint, or GitHub refuses the request
   * before any bytes move: an artifact URL asked for octet-stream answers
   * **415 Unsupported Media Type**. Non-API URLs (CDN, plain download links)
   * get the permissive list.
   */
  const apiAccept = githubAcceptFor(meta.downloadUrl);
  const headers: Record<string, string> = {
    Accept:
      apiAccept ?? "application/octet-stream, application/zip, application/vnd.android.package-archive",
  };
  // Any api.github.com request is authorised when a token exists - CI
  // artifacts always, and release assets that belong to a private repo (the
  // public browser_download_url can't see them). A browser strips this header
  // when the redirect goes cross-origin, which is exactly what the signed CDN
  // URL needs.
  if (options.token && isGithubApiUrl(meta.downloadUrl)) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  const res = await fetch(meta.downloadUrl, {
    headers,
    signal: options.signal,
    credentials: "omit",
    redirect: "follow",
  });

  if (!res.ok) {
    const hint =
      res.status === 401
        ? " - the saved GitHub API key was not accepted. Check it in Settings → GitHub API key."
        : res.status === 403
        ? " - the token lacks access (a fine-grained token needs Actions: read for CI artifacts), or GitHub is rate-limiting this request."
        : res.status === 404
        ? " - expired/removed, or a private repo the token can't read."
        : res.status === 410
        ? " - GitHub deletes CI artifacts after 90 days. Rebuild and download the new one."
        : res.status === 415
        ? " - GitHub refused the media type. Retry from the CI tab; if it repeats, the artifact URL is not the one this app expects."
        : "";
    const where = apiAccept ? ` (asked for ${apiAccept})` : "";
    throw new Error(`Download failed: HTTP ${res.status} ${res.statusText}${where}${hint}`);
  }

  const total = Number(res.headers.get("content-length")) || meta.sizeBytes || 0;

  /**
   * A 200 is not a download. GitHub answers a botched asset request with a 200
   * and a JSON body, and a hotspot or a captive portal answers with an HTML
   * page - either of those saved as `kernel.zip` looks like a corrupt package
   * to the flash stage, which then blames the zip. Refuse it here, where we can
   * still say what arrived.
   */
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const looksBinary = /zip|octet-stream|android\.package-archive|x-gzip|gzip/.test(contentType);
  const looksLikeErrorBody = /json|text\/html|text\/plain/.test(contentType);
  if (looksLikeErrorBody && !looksBinary) {
    const peek = new TextDecoder()
      .decode(new Uint8Array(await res.clone().arrayBuffer()).slice(0, 200))
      .replace(/\s+/g, " ")
      .trim();
    throw new Error(
      `GitHub did not send the file: the response is ${contentType || "untyped"}` +
        `${peek ? ` and starts with "${peek.slice(0, 120)}"` : ""}. ` +
        "That is the API's answer, not the download - save a GitHub API key with Actions: read (CI artifacts) or retry in a minute."
    );
  }

  const reader = res.body?.getReader?.();

  if (reader) {
    const chunks: Uint8Array[] = [];
    let received = 0;
    let lastTime = performance.now();
      let lastBytes = 0;
      let smoothedBps = 0;

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;

          const now = performance.now();
          const dt = (now - lastTime) / 1000;
          if (dt >= 0.25 || lastBytes === 0) {
            const inst = (received - lastBytes) / dt;
            smoothedBps = smoothedBps === 0 ? inst : smoothedBps * 0.6 + inst * 0.4;
            lastTime = now;
            lastBytes = received;

            const progress = total > 0 ? Math.min(99.5, (received / total) * 100) : 0;
            options.onProgress?.({
              progress,
              speedLabel: formatSpeed(smoothedBps),
              etaLabel: formatEta(total - received, smoothedBps),
            });
          }
        }
        options.signal.throwIfAborted();
      }

      const bytes = new Uint8Array(received);
      let offset = 0;
      for (const c of chunks) {
        bytes.set(c, offset);
        offset += c.byteLength;
      }

      /**
       * The stream ending is not proof that the file arrived: a WebView that
       * drops the connection ends the reader too. A truncated zip then fails at
       * flash time with "not an AK3 zip", so the byte count is checked here,
       * against both the declared length and what GitHub said the asset is.
       */
      const short = (expected: number) => expected > 0 && received !== expected;
      if (short(total)) {
        throw new Error(
          `Incomplete download: received ${received} of ${total} bytes. Nothing was saved - download it again.`
        );
      }
      if (short(meta.sizeBytes ?? 0)) {
        throw new Error(
          `Incomplete download: GitHub lists ${meta.sizeBytes} bytes but ${received} arrived. ` +
            "Nothing was saved - download it again."
        );
      }

      const computedSha = await sha256Hex(bytes);
      const verified =
        !meta.sha256 || !computedSha ? !meta.sha256 : computedSha === meta.sha256;
      if (!verified) {
        throw new Error(
          `The file did not match its published SHA-256 (${computedSha?.slice(0, 12)}... vs ${meta.sha256?.slice(0, 12)}...). Nothing was saved - download it again.`
        );
      }

      const write = await writeBinaryFile(relPath, bytes);
      if (!write.ok) {
        throw new Error("Downloaded, but saving to storage failed (quota or permissions).");
      }

      return {
        relPath,
        bytes: received,
        sha256: computedSha,
        verified,
      };
  }

  // Fallback: no streaming body (older WebViews) - fetch whole buffer.
  const buffer = await res.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (total > 0 && bytes.byteLength !== total) {
    throw new Error(
      `Incomplete download: received ${bytes.byteLength} of ${total} bytes. Nothing was saved - download it again.`
    );
  }
  if (meta.sizeBytes && bytes.byteLength !== meta.sizeBytes) {
    throw new Error(
      `Incomplete download: GitHub lists ${meta.sizeBytes} bytes but ${bytes.byteLength} arrived. ` +
        "Nothing was saved - download it again."
    );
  }
  const computedSha = await sha256Hex(bytes);
  const verified = !meta.sha256 || !computedSha ? !meta.sha256 : computedSha === meta.sha256;
  if (!verified) {
    throw new Error(
      `The file did not match its published SHA-256. Nothing was saved - download it again.`
    );
  }
  options.onProgress?.({ progress: 100, speedLabel: formatSpeed(bytes.byteLength), etaLabel: "0s" });
  const write = await writeBinaryFile(relPath, bytes, options.store ?? undefined);
  if (!write.ok) {
    throw new Error("Downloaded, but saving to storage failed (quota or permissions).");
  }
  return { relPath, bytes: bytes.byteLength, sha256: computedSha, verified };
}
