/**
 * Hand a link to the phone's browser instead of the WebView.
 *
 * Inside the KernelSU WebUI a plain `<a target="_blank">` navigates *the WebUI
 * itself*: the About sheet vanishes and `github.com` loads where the app was,
 * with no address bar and no way back to the app except the back gesture.
 * `am start -a android.intent.action.VIEW -d <url>` asks Android to open the
 * URL with whatever app owns http(s) - Chrome, or the user's default browser.
 *
 * Three attempts, each only if the one before it failed:
 *
 *   1. `am start -a android.intent.action.VIEW -d <url>`
 *   2. the same with `--user 0`, the profile the WebUI is usually running as;
 *      on some ROMs the bare form is refused with a permission error
 *   3. `window.open(url, "_blank")` - what a desktop browser, or a WebUI with no
 *      `window.ksu.exec`, actually needs
 *
 * Every URL is single-quoted with `shQuote` before it reaches the shell: the
 * issue link carries `?body=...`, and `&`, `(` and `)` in a URL are shell syntax.
 *
 * The result says where the link went, so the caller can copy it when nothing
 * could take it (`"none"`) rather than leaving the tap with no effect.
 */

import { hasKernelSuShell, runKsuExec, shQuote } from "./ksuExec";

export type ExternalLinkTarget = "browser" | "window" | "none";

/** http(s) only - nothing else is ever handed to `am` or `window.open`. */
function isWebUrl(url: string): boolean {
  return /^https?:\/\/[^\s]+$/i.test(url);
}

function openInWindow(url: string): boolean {
  if (typeof window === "undefined" || typeof window.open !== "function") return false;
  try {
    // No `noopener` in the features string: browsers then return `null` even on
    // success, which would read as "blocked". Clearing `opener` afterwards gives
    // the same isolation and keeps "null means nothing opened" honest.
    const opened = window.open(url, "_blank");
    if (!opened) return false;
    try {
      opened.opener = null;
    } catch {
      // Cross-origin window: it already has no usable opener handle.
    }
    return true;
  } catch {
    return false;
  }
}

/** Whether `am` refused. It exits 0 and prints the refusal on some builds. */
function refused(result: { errno: number; stderr: string }): boolean {
  if (result.errno !== 0) return true;
  return /error|exception|unable|denied/i.test(result.stderr);
}

export async function openExternalLink(url: string): Promise<ExternalLinkTarget> {
  const target = url.trim();
  if (!isWebUrl(target)) return "none";

  if (hasKernelSuShell()) {
    const quoted = shQuote(target);
    const attempts = [
      `am start -a android.intent.action.VIEW -d ${quoted}`,
      `am start --user 0 -a android.intent.action.VIEW -d ${quoted}`,
    ];
    for (const command of attempts) {
      const result = await runKsuExec(command).catch(() => null);
      if (result && !refused(result)) return "browser";
      console.info(
        `[ak3-sync] link: \`${command.split(" -d ")[0]}\` refused (errno ${
          result?.errno ?? "no answer"
        }${result?.stderr ? `, ${result.stderr.trim().slice(0, 80)}` : ""})`
      );
    }
  }

  if (openInWindow(target)) return "window";

  console.info("[ak3-sync] link: no shell bridge and the popup was blocked - copy the link instead");
  return "none";
}
