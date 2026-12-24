import { GITHUB_API, githubAcceptFor } from "./httpHeaders";
import { hasKernelSuShell, runKsuExec, shQuote } from "./ksuExec";

const LOG_PREFIX = "[ak3-sync/download]";
const POLL_INTERVAL_MS = 400;
const POLL_TIMEOUT_MS = 10 * 60 * 1000;
const PROBE_TIMEOUT_MS = 6_000;

export interface ShellDownloadHandle {
  pid: string;
  tmp: string;
  status: string;
  /** Where the fetcher recorded HTTP status/type/size. */
  diag?: string;
  /** What was being downloaded, and with what - for an honest error message. */
  url?: string;
  hadToken?: boolean;
  cancel(): Promise<void>;
}

export interface ShellPollState {
  done: boolean;
  ok: boolean;
  reason?: string;
  bytes: number;
}

export interface ShellDownloadOptions {
  url: string;
  /** Absolute path curl/wget writes the body to (caller-managed temp file). */
  tmpPath: string;
  /** Absolute path the downloader exit code is written to. */
  statusPath: string;
  /** Absolute path of the pidfile; lets a new attempt kill a stale fetcher. */
  pidPath: string;
  /** Absolute path where the fetcher records HTTP status / type / size. */
  diagPath?: string;
  token?: string | null;
  /**
   * Continue an existing `.part` instead of starting over (`curl -C -`).
   * A retry that restarts a 100 MB transfer from zero is how a slow link turns
   * into a very slow download.
   */
  resume?: boolean;
}

/**
 * Headers for a GitHub asset fetch.
 *
 * `Accept: application/octet-stream` is what turns the *API* asset URL into a
 * redirect to the file. Without it GitHub answers 200 with the asset's
 * metadata JSON (a couple of KB) - which looks exactly like a truncated
 * download. It is sent whether or not a token exists; the token only adds
 * `Authorization`.
 */
function buildHeaders(url: string, token: string | null | undefined, style: "curl" | "wget"): string {
  const isApi = url.includes(GITHUB_API);
  const headers: string[] = [];
  if (isApi) {
    // The two API endpoints want different media types, and asking for the
    // wrong one is not a silent no-op: `/actions/artifacts/<id>/zip` answers
    // 415 Unsupported Media Type to `application/octet-stream`, which reached
    // the CI page as "HTTP 415" on a perfectly good artifact. The rule lives in
    // `httpHeaders.ts` so the WebView fetch path cannot drift from this one.
    headers.push(`Accept: ${githubAcceptFor(url) ?? "application/vnd.github+json"}`);
    // GitHub requires a User-Agent on API calls and refuses requests without
    // one; curl sends its own, but a busybox/toybox build may not.
    headers.push("User-Agent: AK3-Sync");
  }
  if (token && (isApi || url.includes("objects.githubusercontent.com"))) {
    headers.push(`Authorization: Bearer ${token}`);
  }
  if (headers.length === 0) return "";
  if (style === "wget") {
    return headers.map((h) => `--header=${shQuote(h)}`).join(" ");
  }
  return headers.map((h) => `-H ${shQuote(h)}`).join(" ");
}

function buildFetcherChain(
  qUrl: string,
  qTmp: string,
  auth: string,
  wgetAuth: string,
  qDiag: string,
  qTried: string,
  force?: "curl" | "wget",
  resume?: boolean
): string {
  // `-w` records what actually came back, so a body that is not the asset can
  // be explained (HTTP code, content type, effective URL).
  const resumeFlag = resume ? "-C - " : "";
  const curlAt = (bin: string) =>
    `${bin} -fSL ${resumeFlag}--retry 2 --connect-timeout 20 ${auth} -o ${qTmp} ` +
    `-w '%{http_code} %{size_download} %{content_type} %{url_effective} %{speed_download}' ` +
    `${qUrl} > ${qDiag} 2>/dev/null`;
  const wgetAt = (bin: string, headers: boolean) =>
    `${bin} wget -q ${headers ? wgetAuth : ""} -O ${qTmp} ${qUrl} 2>/dev/null`;

  /**
   * Every candidate is *tried*, in order, and the first one that succeeds ends
   * the script.
   *
   * This used to be an `if / elif / elif` chain, which meant the first condition
   * that merely looked true - `command -v curl`, say - decided everything, and a
   * candidate that existed but failed (permissions, a broken applet, a mount
   * namespace that hides it) ended the search. On a device where
   * `/data/adb/ksu/bin/busybox` is present, the chain still finished with
   * "no downloader on device". Sequential attempts cannot do that: a failure
   * moves on to the next candidate instead of giving up.
   */
  const attempts: string[] = [];
  const attempt = (test: string, run: string) =>
    attempts.push(
      `if ${test}; then`,
      `  ${run} && exit 0`,
      "fi"
    );

  if (force !== "wget") {
    attempt("command -v curl >/dev/null 2>&1", curlAt("curl"));
    for (const bin of ["/system/bin/curl", "/system/xbin/curl", "/data/adb/ksu/bin/curl"]) {
      attempt(`[ -e ${shQuote(bin)} ]`, curlAt(shQuote(bin)));
    }
  }

  attempt("command -v wget >/dev/null 2>&1", wgetAt("wget", true));
  for (const bin of [
    "/data/adb/ksu/bin/busybox",
    "/data/adb/ksu/bin/bb",
    "/data/adb/finasu/bin/busybox",
    "/data/adb/ap/bin/busybox",
    "/data/adb/magisk/busybox",
    "/system/bin/busybox",
    "/system/xbin/busybox",
    "/vendor/bin/busybox",
    "/data/local/tmp/busybox",
  ]) {
    // `-e`, not `-x`: the WebUI shell's view of permissions is not the whole
    // story (a mounted busybox can refuse `test -x` yet still run), and the
    // attempt itself is the real test.
    attempt(`[ -e ${shQuote(bin)} ]`, wgetAt(shQuote(bin), true));
  }

  // Busybox applets are also reachable through the multi-call binary on PATH.
  attempt("command -v busybox >/dev/null 2>&1", wgetAt("busybox", true));

  // A busybox that arrived with a module (busybox-ndk and friends) lives under
  // /data/adb/modules/<id>/system/... - the most common place on a device whose
  // root manager ships none of its own.
  attempts.push(
    'for B in /data/adb/modules/*/system/bin/busybox /data/adb/modules/*/system/xbin/busybox /data/adb/modules/*/bin/busybox; do',
    `  [ -e "$B" ] && { ${wgetAt('"$B"', true)} && exit 0; }`,
    "done"
  );

  // Android's toybox has wget on most modern releases. It takes no custom
  // headers, so it is only useful for the signed CDN URL.
  for (const bin of ["/system/bin/toybox", "/system/xbin/toybox"]) {
    attempt(`[ -e ${shQuote(bin)} ]`, wgetAt(shQuote(bin), false));
  }

  const survey = buildSurvey(qTried);

  return [...attempts, survey, "exit 127"].join("\n");
}

/**
 * Before giving up, write down what this shell can actually see: it is the one
 * thing that turns "no downloader on device" into an answer. Paths a device
 * *has* but cannot use are as important as the ones it lacks.
 */
function buildSurvey(qTried: string): string {
  return [
    "{",
    '  echo "PATH=$PATH"',
    '  echo "shell: $(id 2>/dev/null)"',
    '  for C in curl wget busybox toybox; do echo "which $C: $(command -v $C 2>/dev/null || echo none)"; done',
    "  for P in " +
      [
        "/data/adb/ksu/bin",
        "/data/adb/finasu/bin",
        "/data/adb/ap/bin",
        "/data/adb/magisk",
        "/system/bin",
        "/system/xbin",
      ]
        .map(shQuote)
        .join(" ") +
      '; do echo "ls $P: $(ls "$P" 2>&1 | tr \"\\n\" \" \" | head -c 200)"; done',
    '  for P in /data/adb/ksu/bin/busybox /data/adb/ksu/bin/curl /system/bin/curl /system/bin/busybox /system/bin/toybox /data/adb/modules/*/system/bin/busybox; do',
    '    echo "$P: $([ -e "$P" ] && echo exists || echo absent)$([ -x "$P" ] && echo executable)"',
    "  done",
    `} > ${qTried} 2>&1`,
  ].join("\n");
}


function buildDownloadScript(
  url: string,
  tmp: string,
  status: string,
  token?: string | null,
  diag?: string,
  force?: "curl" | "wget",
  resume?: boolean
): string {
  const auth = buildHeaders(url, token, "curl");
  const wgetAuth = buildHeaders(url, token, "wget");
  const qUrl = shQuote(url);
  const qTmp = shQuote(tmp);
  const qStatus = shQuote(status);
  const qDiag = shQuote(diag ?? `${status}.http`);
  const qTried = shQuote(`${tmp}.tried`);

  const chain = buildFetcherChain(qUrl, qTmp, auth, wgetAuth, qDiag, qTried, force, resume);
  const isApi = url.includes("api.github.com");

  // GitHub's API answers an asset request with a 302 to a signed CDN URL. curl
  // forwards custom headers across the redirect, and the CDN then sees both a
  // signature and an Authorization header and refuses - which surfaced as a
  // bare "curl exit 22" on the CI page. So: ask for the redirect with the
  // headers, then fetch the signed URL with none.
  const qApiBody = shQuote(`${tmp}.api`);
  const qErrs = shQuote(`${tmp}.curlerr`);
  const twoStep = [
    // One request that records the status, the metadata and the body GitHub
    // sends. `-f` is deliberately absent: with it the body is thrown away, and
    // the body is the only thing that says *why* a request was refused.
    `out=$(curl -sS -o ${qApiBody} --connect-timeout 20 ${auth} ` +
      `-w '%{http_code} %{size_download} %{content_type} %{redirect_url}' ${qUrl} 2> ${qErrs})`,
    'rc=$?',
    // Record it *before* deciding anything: an empty diagnostics file is what
    // used to turn every refused request into a bare "curl exit 22" with no
    // status, no reason and no advice.
    `printf '%s' "$out" > ${qDiag}`,
    'code=${out%% *}',
    'rest=${out#* }',
    'content=${rest#* }',
    'content=${content%% *}',
    'final=${out##* }',
    // curl never got an answer (DNS, no route, TLS, timeout): hand its own exit
    // code on instead of pretending the server said something.
    'if [ -z "$out" ] && [ "$rc" -ne 0 ]; then exit "$rc"; fi',
    'if [ -n "$final" ] && [ "$final" != "$code" ]; then',
    `  curl -fSL --retry 2 --connect-timeout 20 -o ${qTmp} ` +
      `-w '%{http_code} %{size_download} %{content_type} %{url_effective}' "$final" > ${qDiag} 2>> ${qErrs}`,
    "else",
    // No redirect. If that was the asset itself (some endpoints answer 200 with
    // the bytes) keep it; if it was GitHub's JSON metadata, fail with the status
    // we just recorded rather than an unexplained 22.
    '  n=$((code + 0))',
    '  if [ "$n" -ge 200 ] && [ "$n" -lt 300 ]; then',
    `    case "$content" in *json*) exit 22 ;; *) mv ${qApiBody} ${qTmp}; exit 0 ;; esac`,
    '  fi',
    "  exit 22",
    "fi",
  ].join("\n");

  /**
   * The API path needs curl: resolving a `302` to the signed CDN URL and then
   * fetching that URL *without* the auth headers is what curl's `-w` makes
   * possible. Without curl the honest answer is "use the WebView downloader",
   * which a browser does correctly on its own - so mark it as such instead of
   * failing with a status nobody can act on.
   */
  const body = isApi
    ? [
        "if command -v curl >/dev/null 2>&1; then",
        twoStep,
        "else",
        buildSurvey(qTried),
        "  exit 127",
        "fi",
      ].join("\n")
    : chain;

  return [
    `rm -f ${qTmp} ${qStatus} ${qDiag} ${qTried} ${shQuote(`${tmp}.api`)}`,
    "PATH=/data/adb/ksu/bin:/data/adb/finasu/bin:/data/adb/ap/bin:/data/adb/magisk:$PATH",
    `(${body}) >/dev/null 2>&1`,
    `printf '%s' "$?" > ${qStatus}`,
  ].join("\n");
}

/**
 * True for the "there is no curl/wget/busybox here" failure, which is the one
 * case the caller can work around: the WebView can still fetch the same URL.
 */
export function isNoDownloaderError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /no downloader on device/i.test(message);
}

/** True when `window.ksu.exec` is available for shell-driven downloads. */
export function canShellDownload(): boolean {
  return hasKernelSuShell();
}

/**
 * Start a background download via shell curl/wget (bypasses WebView CORS
 * entirely) and return a handle the caller can poll / cancel.
 */
export async function startShellDownload(
  options: ShellDownloadOptions & { forceFetcher?: "curl" | "wget" }
): Promise<ShellDownloadHandle> {
  if (!hasKernelSuShell()) {
    throw new Error("Shell downloads require a KernelSU WebView (window.ksu.exec).");
  }

  const tmp = options.tmpPath;
  const status = options.statusPath;
  const pidFile = options.pidPath;
  const destDir = tmp.slice(0, tmp.lastIndexOf("/"));
  const qTmp = shQuote(tmp);
  const qStatus = shQuote(status);
  const qPid = shQuote(pidFile);

  const mkdirRes = await runKsuExec(`mkdir -p ${shQuote(destDir)}`, PROBE_TIMEOUT_MS);
  if (mkdirRes.errno !== 0) {
    throw new Error(`Could not create download folder: ${mkdirRes.stderr || destDir}`);
  }

  const script = buildDownloadScript(
    options.url,
    tmp,
    status,
    options.token,
    options.diagPath,
    options.forceFetcher,
    options.resume
  );
  // A previous attempt for this file may still be running: starting a second
  // download from the UI only aborts the JS side, and a killed subshell does
  // not always take curl/wget with it. Two fetchers writing the same `.part`
  // and the same `.status` is exactly how a body ends up truncated while the
  // status file still says "0" - which then looks like a broken asset forever.
  // Setsid makes the fetcher its own process-group leader so the whole chain
  // can be killed, not just the shell that spawned it.
  const keepPartial = Boolean(options.resume);
  const startRes = await runKsuExec(
    [
      `P=$(cat ${qPid} 2>/dev/null)`,
      `[ -n "$P" ] && { kill -9 -"$P" 2>/dev/null || kill -9 "$P" 2>/dev/null; }`,
      `rm -f ${qPid} ${keepPartial ? "" : qTmp} ${shQuote(`${tmp}.api`)} ${shQuote(`${tmp}.curlerr`)} ${qStatus} ${shQuote(options.diagPath ?? `${status}.http`)}`,
      `if command -v setsid >/dev/null 2>&1; then`,
      `  setsid sh -c ${shQuote(script)} >/dev/null 2>&1 &`,
      `else`,
      `  sh -c ${shQuote(script)} >/dev/null 2>&1 &`,
      `fi`,
      `printf '%s' "$!" > ${qPid}`,
      `cat ${qPid}`,
    ].join("\n"),
    PROBE_TIMEOUT_MS
  );

  const pid = startRes.stdout.trim();
  if (!pid || Number.isNaN(Number(pid))) {
    console.error(LOG_PREFIX, "background start failed:", startRes);
    throw new Error("Could not start background download on device.");
  }

  const killTree = `kill -9 -${shQuote(pid)} 2>/dev/null || kill -9 ${shQuote(pid)} 2>/dev/null`;

  return {
    pid,
    tmp,
    status,
    diag: options.diagPath,
    url: options.url,
    hadToken: Boolean(options.token),
    async cancel(): Promise<void> {
      await runKsuExec(`${killTree}; rm -f ${qTmp} ${qStatus} ${qPid}`).catch(() => undefined);
    },
  };
}

/** One poll shot: bytes written so far plus completion state. */
export async function pollShellDownload(handle: ShellDownloadHandle): Promise<ShellPollState> {
  /**
   * `wc -c < file` *reads* the file. Polling it five times a second meant
   * re-reading a growing multi-megabyte download off flash over and over,
   * competing with the transfer that was writing it - the download got slower
   * the bigger it grew. `stat` asks the filesystem how big the file is, which
   * costs nothing. `ls -l` and `wc` stay as fallbacks for a busybox without
   * `stat -c`.
   */
  const qTmpPoll = shQuote(handle.tmp);
  const res = await runKsuExec(
    `cat ${shQuote(handle.status)} 2>/dev/null || printf '__'\n` +
      `printf '\\n'\n` +
      `stat -c %s ${qTmpPoll} 2>/dev/null || ` +
      `ls -ln ${qTmpPoll} 2>/dev/null | awk '{print $5}' || printf '0'`,
    PROBE_TIMEOUT_MS
  ).catch((err) => {
    console.error(LOG_PREFIX, "poll failed:", err);
    return { errno: -1, stdout: "", stderr: String(err) };
  });

  if (res.errno !== 0) {
    return { done: false, ok: false, reason: res.stderr || "Poll failed.", bytes: 0 };
  }

  const lines = res.stdout.split("\n");
  const statusRaw = (lines[0] ?? "__").trim();
  const bytes = Number((lines[1] ?? "0").trim()) || 0;

  if (statusRaw === "__") return { done: false, ok: false, bytes };

  const code = Number(statusRaw);
  if (code === 0) return { done: true, ok: true, bytes };

  let reason: string;
  if (code === 127) {
    // The survey the script wrote before giving up says what this shell can
    // see, which is the difference between "no busybox" and "busybox is there
    // but not usable from here".
    const survey = await shellHead(`${handle.tmp}.tried`, 900).catch(() => "");
    const seen = survey
      ? ` Device said: ${survey
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, 8)
          .join(" · ")
          .slice(0, 420)}.`
      : "";
    reason =
      "No downloader on device: none of curl, wget, busybox or toybox could be used from the " +
      `WebUI shell.${seen} Switching to the WebView downloader.`;
  } else if (code === 22) {
    // curl exit 22 is `--fail` doing its job: the server answered 4xx/5xx.
    // The status code is in the diagnostics file, and the API body - which
    // says why - is kept next to the temp file.
    const diag = handle.diag ? await shellFetchDiag(handle.diag).catch(() => "") : "";
    const http = Number((/^\s*(\d{3})\b/.exec(diag) ?? [])[1] ?? 0);
    const body = await shellSniffHead(`${handle.tmp}.api`, 400).catch(() => "");
    const curlErr = await shellSniffHead(`${handle.tmp}.curlerr`, 240).catch(() => "");
    reason = describeHttpFailure(http, diag, jsonMessage(body) ?? body, {
      curlError: curlErr,
      hadToken: handle.hadToken ?? true,
      url: handle.url ?? "",
    });
  } else if (CURL_EXITS[code]) {
    const curlErr = await shellSniffHead(`${handle.tmp}.curlerr`, 240).catch(() => "");
    reason = describeFetcherExit(code, curlErr);
  } else {
    reason = `Downloader exited with code ${code}. Try again - if it fails the same way, the root manager's downloader on this device is not behaving as expected.`;
  }

  return { done: true, ok: false, reason, bytes };
}

/**
 * curl's own exit codes, for the failures that never reach GitHub.
 * These are transport problems, not refusals: nothing was downloaded because
 * the request did not get there, and the useful answer is always "try again".
 */
const CURL_EXITS: Record<number, string> = {
  5: "the proxy name could not be resolved",
  6: "DNS lookup failed, so github.com could not be resolved",
  7: "no connection could be made to GitHub",
  16: "the request used an unsupported HTTP/2 feature",
  18: "the transfer stopped early",
  28: "the connection timed out before GitHub answered",
  35: "the TLS handshake failed",
  52: "GitHub closed the connection without answering",
  55: "the connection was dropped mid-transfer",
  56: "the connection was reset while receiving data",
  60: "the device does not trust GitHub's TLS certificate",
};

/** A failure that never reached GitHub: transport, DNS, TLS, timeouts. */
function describeFetcherExit(code: number, curlError: string): string {
  const detail = CURL_EXITS[code] ?? "the downloader stopped before GitHub answered";
  const said = curlError ? ` The downloader said: "${curlError.slice(0, 160)}".` : "";
  const hint =
    code === 6 || code === 7
      ? " Check the connection - a VPN, a private DNS setting or a firewall can block curl while the browser still works."
      : code === 60
      ? " Check the device date and time; a clock that is off makes every certificate look invalid."
      : "";
  return (
    `The download never reached GitHub (curl exit ${code}): ${detail}.${said}${hint}` +
    " Try again - this kind of failure is usually temporary." +
    " Settings → copy storage report now includes a network probe for this device (DNS, api.github.com, the CDN), in case something on it is blocking the request."
  );
}

/** Turns `--fail`'s exit 22 into something worth reading. */
function describeHttpFailure(
  http: number,
  diag: string,
  apiMessage?: string,
  context?: { curlError?: string; hadToken?: boolean; url?: string }
): string {
  // Keep the whole URL: a message that stops mid-path hides the very thing it
  // is reporting on.
  const tail = diag ? ` (server said: ${diag.replace(/\s+/g, " ").slice(0, 220)})` : "";
  const said = apiMessage ? ` GitHub said: "${apiMessage.slice(0, 160)}".` : "";
  switch (http) {
    case 401:
      return `GitHub refused the request (HTTP 401)${tail}.${said} The token is not accepted - check it in Settings → GitHub API key.`;
    case 403: {
      if (/rate limit/i.test(apiMessage ?? "")) {
        return `GitHub rate-limited this request (HTTP 403)${tail}.${said} Wait for the limit to reset (an hour at most) and retry - or save a personal access token, which gets a much higher allowance.`;
      }
      if (/resource not accessible|actions: read|admin/i.test(apiMessage ?? "")) {
        return `The token cannot download artifacts from this repository (HTTP 403)${tail}.${said} A fine-grained token needs Actions: read access to this repo - or switch the token to "All repositories".`;
      }
      return (
        `GitHub refused the request (HTTP 403)${tail}.${said} ` +
        "The saved token may lack Actions: read access to this repository, or GitHub is throttling the download."
      );
    }
    case 404:
      return (
        `GitHub returned HTTP 404${tail}. ` +
        "The run or artifact no longer exists, or the repository is private and the token cannot see it."
      );
    case 410:
      return `That CI artifact has expired (HTTP 410)${tail}. GitHub removes artifacts after 90 days - rebuild and download the new one.`;
    case 429:
      return `GitHub rate-limited the download (HTTP 429)${tail}. Wait a minute and try again.`;
    case 0:
    default: {
      if (http >= 400) {
        return `GitHub answered HTTP ${http}${tail}.${said} Try again in a moment.`;
      }
      // No status at all. Say that plainly instead of inventing one, and say
      // what usually causes it on this endpoint.
      const isArtifact = (context?.url ?? "").includes("/actions/artifacts/");
      const tokenHint =
        isArtifact && !context?.hadToken
          ? " CI artifacts are never served anonymously, even from a public repository: save a personal access token in Settings → GitHub API key (fine-grained tokens need Actions: read on the repo), then download it again."
          : isArtifact
          ? " The saved token may lack Actions: read on this repository, or the artifact was deleted between listing and download."
          : "";
      const curlSaid = context?.curlError
        ? ` The downloader said: "${context.curlError.slice(0, 160)}".`
        : "";
      return (
        `The download failed before GitHub returned a status we could read (curl exit 22)${tail}.` +
        `${said}${curlSaid}${tokenHint} Try again - the request is retried from scratch each time.`
      );
    }
  }
}

/** What the fetcher reported: HTTP code, declared size, content type, URL. */
export async function shellFetchDiag(path: string): Promise<string> {
  const res = await runKsuExec(`cat ${shQuote(path)} 2>/dev/null`, PROBE_TIMEOUT_MS).catch(() => null);
  return (res?.stdout ?? "").trim().split("\n")[0]?.slice(0, 240) ?? "";
}

/** First bytes of a text file, kept line-structured (unlike `shellSniffHead`). */
export async function shellHead(path: string, bytes = 700): Promise<string> {
  const res = await runKsuExec(`head -c ${bytes} ${shQuote(path)} 2>/dev/null`, PROBE_TIMEOUT_MS).catch(
    () => null
  );
  return (res?.stdout ?? "").replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim();
}

/** First bytes of a body, cleaned up in JS - shell `tr` mangled the text. */
export async function shellSniffHead(path: string, bytes = 160): Promise<string> {
  const res = await runKsuExec(`head -c ${bytes} ${shQuote(path)} 2>/dev/null`, PROBE_TIMEOUT_MS).catch(
    () => null
  );
  const raw = res?.stdout ?? "";
  const text = raw
    .replace(/[\u0000-\u001f]+/g, " ")
    .replace(/[\ufffd]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 90 ? `${text.slice(0, 90)}...` : text;
}

/** Pulls GitHub's error text out of a JSON body, when there is one. */
function jsonMessage(body: string): string | undefined {
  const m = /"message"\s*:\s*"([^"]{1,120})"/.exec(body);
  if (m) return m[1];
  const n = /"name"\s*:\s*"([^"]{1,120})"/.exec(body);
  return n ? `metadata for "${n[1]}"` : undefined;
}

/** Free space, in bytes, on the filesystem holding `dir` (0 when unknown). */
export async function shellFreeSpace(dir: string): Promise<number> {
  const res = await runKsuExec(
    `df -k ${shQuote(dir)} 2>/dev/null | tail -n 1 | tr -s ' ' | cut -d' ' -f4`,
    PROBE_TIMEOUT_MS
  ).catch(() => null);
  const kb = Number((res?.stdout ?? "").trim());
  return Number.isFinite(kb) && kb > 0 ? kb * 1024 : 0;
}

function formatBytes(bytes: number): string {
  if (!bytes) return "unknown";
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(0)} MB` : `${Math.round(bytes / 1024)} KB`;
}

/** Polls one attempt to completion, reporting progress as bytes grow. */
async function pollUntilDone(
  handle: ShellDownloadHandle,
  hooks: { signal: AbortSignal; expected: number; onBytes?: (bytes: number, expected: number) => void }
): Promise<{ bytes: number }> {
  const started = Date.now();
  let lastBytes = -1;

  while (Date.now() - started < POLL_TIMEOUT_MS) {
    if (hooks.signal.aborted) {
      throw Object.assign(new Error("Download cancelled"), { name: "AbortError" });
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    const state = await pollShellDownload(handle);

    if (state.bytes !== lastBytes) {
      lastBytes = state.bytes;
      hooks.onBytes?.(state.bytes, hooks.expected);
    }

    if (state.done) {
      if (!state.ok) throw new Error(state.reason ?? "Download failed on device.");
      return { bytes: state.bytes };
    }
  }
  throw new Error("Download timed out.");
}

/**
 * Run a shell download to completion, driving progress via polling.
 *
 * A finished fetcher whose byte count does not match the asset is retried once
 * from a clean slate: a truncated body is nearly always a dead fetcher left
 * over from an earlier attempt, not a broken asset.
 */
export async function runShellDownload(
  options: ShellDownloadOptions & { destPath: string },
  hooks: {
    signal: AbortSignal;
    expectedBytes?: number;
    onBytes?: (bytes: number, expected: number) => void;
  }
): Promise<{ bytes: number }> {
  const expected = hooks.expectedBytes ?? 0;
  const attempts = 2;
  let lastBytes = 0;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    // Second attempt uses wget instead: a different redirect/auth code path.
    // Each attempt keeps its own diagnostics, since the temp file is removed
    // with the attempt that produced it.
    const attemptDiag = options.diagPath ? `${options.diagPath}.${attempt}` : undefined;
    const startedAt = Date.now();
    const handle = await startShellDownload({
      ...options,
      diagPath: attemptDiag,
      forceFetcher: attempt === 1 ? "curl" : "wget",
      // Keep the bytes the failed attempt managed to fetch and continue.
      resume: attempt > 1,
    });
    try {
      const { bytes } = await pollUntilDone(handle, {
        signal: hooks.signal,
        expected,
        onBytes: (b, e) => {
          lastBytes = b;
          hooks.onBytes?.(b, e);
        },
      });

      if (expected > 0 && bytes !== expected) {
        console.error(
          LOG_PREFIX,
          `attempt ${attempt}: ${bytes} of ${expected} bytes, status said done`
        );
        // Inspect before cancelling: cancel deletes the body and diagnostics.
        const dir = options.destPath.slice(0, options.destPath.lastIndexOf("/"));
        const diagPaths = Array.from({ length: attempt }, (_, i) =>
          options.diagPath ? `${options.diagPath}.${i + 1}` : `${options.statusPath}.http`
        );
        const [free, head, ...diags] = await Promise.all([
          shellFreeSpace(dir),
          shellSniffHead(options.tmpPath),
          ...diagPaths.map((dp) => shellFetchDiag(dp)),
        ]);
        const diag = diags.filter(Boolean).join(" | ");
        await handle.cancel();
        if (attempt < attempts) continue;
        if (options.diagPath) {
          void runKsuExec(
            `rm -f ${shQuote(`${options.diagPath}.1`)} ${shQuote(`${options.diagPath}.2`)} 2>/dev/null; true`
          ).catch(() => undefined);
        }
        const isJson = /application\/json/i.test(diag);
        const jsonHint = isJson
          ? `GitHub returned asset metadata${jsonMessage(head) ? ` (${jsonMessage(head)})` : ""}, not the file - ` +
            "the request must send Accept: application/octet-stream."
          : "";
        const parts = [
          `Incomplete download (${bytes} of ${expected} bytes) after ${attempts} attempts.`,
          jsonHint,
          diag ? `Server said: ${diag}.` : "",
          head && !isJson ? `Body starts with: "${head}".` : "",
          free ? `Free space: ${formatBytes(free)}.` : "",
        ];
        throw new Error(parts.filter(Boolean).join(" "));
      }
      const seconds = (Date.now() - startedAt) / 1000;
      console.info(
        LOG_PREFIX,
        `${formatBytes(bytes)} in ${seconds.toFixed(1)}s` +
          ` (${seconds > 0 ? formatBytes(Math.round(bytes / seconds)) : "?"}/s, attempt ${attempt})`
      );
      if (options.diagPath) {
        void runKsuExec(
          `rm -f ${shQuote(`${options.diagPath}.1`)} ${shQuote(`${options.diagPath}.2`)} 2>/dev/null; true`
        ).catch(() => undefined);
      }
      return { bytes };
    } catch (err) {
      console.error(LOG_PREFIX, "shell download failed:", err);
      await handle.cancel();
      throw err;
    }
  }

  throw new Error(`Incomplete download (${lastBytes} of ${expected} bytes).`);
}

/** Atomic move inside the KSU storage root (shell `mv -f`). */
export async function shellMoveFile(src: string, dest: string): Promise<void> {
  const res = await runKsuExec(`mv -f ${shQuote(src)} ${shQuote(dest)}`, PROBE_TIMEOUT_MS);
  if (res.errno !== 0) {
    throw new Error(res.stderr.trim() || `Could not move file into place: ${dest}`);
  }
}

/** Compute SHA-256 on device (falls back to `undefined` when unavailable). */
export async function shellSha256(path: string): Promise<string | undefined> {
  try {
    const res = await runKsuExec(`sha256sum ${shQuote(path)} 2>/dev/null | cut -d' ' -f1`, PROBE_TIMEOUT_MS);
    const hex = res.stdout.trim();
    return /^[0-9a-f]{64}$/i.test(hex) ? hex.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}
