import { KSU_STORAGE_DIR, browserTree, type FileStore } from "./fileStore";
import { hasKernelSuShell, hasKsuSpawn, runKsuExec, shQuote } from "./ksuExec";
import { describeNativeIO } from "./ksuIOStore";
import { describeSecretStorage } from "./storage";

/**
 * A copy-pasteable report of what the storage layer actually sees.
 *
 * Deletions have failed on device in ways the UI cannot distinguish, so this
 * asks the shell directly: who am I, which paths exist, and which directories
 * hold files nobody can reach from the active backend.
 */

export interface DeleteAttempt {
  at: number;
  relPath: string;
  deleted: boolean;
  how: string;
  backend: string;
  rootPath: string;
  tried: string[];
  leftovers: string[];
  /** Free-form marker: phase, or why it ended. */
  note?: string;
}

const ATTEMPT_KEY = "ak3sync.deleteAttempts";

/**
 * Attempts are persisted, not just held in memory: the KernelSU WebView can be
 * recreated between the tap and the report, and an in-memory log then looks
 * like "nothing was ever attempted" when the opposite is true.
 */
const memoryAttempts: DeleteAttempt[] = [];

function readStoredAttempts(): DeleteAttempt[] {
  try {
    const raw = localStorage.getItem(ATTEMPT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as DeleteAttempt[]) : [];
  } catch {
    return [];
  }
}

/**
 * Records written twice by the same call are one record.
 *
 * `recordDeleteAttempt()` used to append to `loadAttempts()`, and that falls
 * back to the in-memory list - which already held the attempt being recorded.
 * The first record of every WebView session therefore appeared twice with the
 * same millisecond timestamp. This also cleans up copies already on the device.
 */
function dedupeAttempts(list: DeleteAttempt[]): DeleteAttempt[] {
  const out: DeleteAttempt[] = [];
  for (const attempt of list) {
    const prev = out[out.length - 1];
    const same =
      prev &&
      prev.at === attempt.at &&
      prev.relPath === attempt.relPath &&
      (prev.note ?? "") === (attempt.note ?? "") &&
      prev.deleted === attempt.deleted &&
      prev.how === attempt.how;
    if (!same) out.push(attempt);
  }
  return out;
}

function loadAttempts(): DeleteAttempt[] {
  const stored = readStoredAttempts();
  // No localStorage (tests, or a WebView that blocks it): keep them in memory
  // so the report still shows what happened in this session.
  return dedupeAttempts(stored.length > 0 ? stored : [...memoryAttempts]);
}

function saveAttempts(list: DeleteAttempt[]): void {
  try {
    localStorage.setItem(ATTEMPT_KEY, JSON.stringify(list.slice(-20)));
  } catch {
    /* no localStorage */
  }
}

export function recordDeleteAttempt(attempt: DeleteAttempt): void {
  memoryAttempts.push(attempt);
  if (memoryAttempts.length > 40) memoryAttempts.shift();
  const stored = readStoredAttempts();
  // Read the stored list, never `loadAttempts()`: that one falls back to the
  // in-memory copy, which already includes this attempt, so appending to it
  // wrote the same record twice.
  const list = stored.length > 0 ? [...stored, attempt] : [...memoryAttempts];
  saveAttempts(dedupeAttempts(list));
}

export function deleteAttempts(): readonly DeleteAttempt[] {
  return loadAttempts();
}

export function clearDeleteAttempts(): void {
  memoryAttempts.length = 0;
  try {
    localStorage.removeItem(ATTEMPT_KEY);
  } catch {
    /* no localStorage */
  }
}

/**
 * Run `cmd` when `dir` exists, otherwise say the folder is absent.
 *
 * An empty section reads as "there is nothing there" - the same lie the
 * empty-state work was about. "Not created yet" and "empty" are different
 * facts and this report exists to tell them apart.
 */
function onlyIfDir(dir: string, cmd: string): string {
  return `if [ -d ${shQuote(dir)} ]; then ${cmd}; else echo "  (no folder yet)"; fi`;
}

function trimSlash(path: string): string {
  return path.replace(/\/+$/, "");
}

function candidates(store: FileStore): string[] {
  const roots: string[] = [];
  const storeRoot = trimSlash(store.rootPath ?? "");
  if (storeRoot.startsWith("/")) roots.push(storeRoot);
  if (!roots.includes(KSU_STORAGE_DIR)) roots.push(KSU_STORAGE_DIR);
  return Array.from(new Set(roots));
}

/**
 * One line for the "recent deletions" block.
 *
 * A delete writes two records: a *start* marker before anything is attempted
 * (so a delete that never returns is still visible) and a *result*. The start
 * marker used to print as "FAILED", which made every healthy delete look like a
 * failure followed by a success. It says "started" now.
 */
function formatAttempt(a: DeleteAttempt): string {
  const note = (a.note ?? "").trim();
  const started = !a.deleted && /^start\b/.test(note);
  const label = a.deleted ? "deleted" : started ? "started" : "FAILED";
  let detail: string;
  if (started) {
    const tail = note.replace(/^start\s*/, "").trim(); // "(shell)" / "(no shell)"
    detail = tail ? ` ${tail}` : "";
  } else {
    detail = ` (${a.how}, store ${a.backend} @ ${a.rootPath})`;
  }
  const left = a.leftovers ?? [];
  const leftovers = left.length ? ` leftovers: ${left.join(", ")}` : "";
  return `  ${new Date(a.at).toISOString()} ${a.relPath} → ${label}${detail}${leftovers}`;
}

/** Runs the probe and returns the report as plain text. */
export async function storageReport(
  store: FileStore,
  token?: string | null
): Promise<string> {
  const lines: string[] = [];
  const push = (key: string, value: string | number | boolean | undefined) =>
    lines.push(`${key}: ${value === undefined ? "-" : String(value)}`);

  push("generated", new Date().toISOString());
  push("backend", store.backend);
  push("label", store.label);
  push("method", store.method);
  // `spawn` keeps the WebView responsive while a command runs; `exec` blocks it.
  push("spawn", hasKsuSpawn() ? "available" : "unavailable");
  // `ksu.io` is a *factory*: the native function itself has no `.File`, and
  // `ksu.io.File === undefined` is normal. Only the value it returns when
  // called holds the file methods, so print what that value looks like.
  lines.push(`native io: ${describeNativeIO()}`);
  push("rootPath", store.rootPath);
  push("persistent", store.persistent);
  push("appRoot", `${store.rootPath.replace(/\/+$/, "")}`);

  // The browser side is printed even when there is no shell: an OPFS store can
  // only be understood by looking at what the origin actually holds.
  lines.push("--- browser storage ---");
  lines.push(await browserTree([store.rootPath.replace(/\/+$/, "")]));

  // Can this backend actually write inside a secret directory? On some KernelSU
  // forks `mkdirs()` or the owner-only `chmod` refuses, and the key save is the
  // only place that reports it. Print the answer so a report says it for us.
  lines.push("--- secret store ---");
  for (const line of await secretStoreProbe(store)) lines.push(line);
  // The probe above proves `secrets/` is writable; these two lines say whether
  // the token that is actually there can be read, and by which reader.
  for (const line of await describeSecretStorage(store).catch(() => [])) lines.push(line);

  if (!hasKernelSuShell()) {
    lines.push("--- shell ---");
    lines.push("unavailable (no window.ksu.exec)");
    lines.push("--- github reachability ---");
  for (const line of await githubReachability(token)) lines.push(line);

  lines.push("--- recent deletions ---");
    const recentNoShell = loadAttempts();
    if (recentNoShell.length === 0) lines.push("none");
    for (const a of recentNoShell.slice(-10)) lines.push(formatAttempt(a));
    return lines.join("\n");
  }

  const roots = candidates(store);
  const probePath = `${roots[0]}/.ak3sync-probe`;
  const script = [
    "echo __WHOAMI__",
    "id 2>/dev/null",
    "echo __ROOTS__",
    ...roots.map((root) => `echo "## ${root}"`),
    ...roots.flatMap((root) => [
      `ls -la ${shQuote(root)} 2>&1 | head -n 20`,
      `ls -la ${shQuote(`${root}/cache`)} 2>&1 | head -n 20`,
      `ls -la ${shQuote(`${root}/flash/logs`)} 2>&1 | head -n 20`,
      // `downloads/` was never listed here, so the question this report is most
      // often opened for - "is the file I downloaded actually on disk?" - could
      // not be answered from it. Files with their real sizes, then the folders a
      // delete may have emptied.
      `echo "## ${root}/downloads (size|path)"`,
      onlyIfDir(
        `${root}/downloads`,
        `find ${shQuote(`${root}/downloads`)} -type f -exec stat -c '%s|%n' {} + 2>/dev/null | head -n 25`
      ),
      `echo "## ${root}/downloads (empty folders)"`,
      onlyIfDir(
        `${root}/downloads`,
        `find ${shQuote(`${root}/downloads`)} -type d -empty 2>/dev/null | head -n 10`
      ),
    ]),
    "echo __PROBE__",
    `touch ${shQuote(probePath)} && rm -f ${shQuote(probePath)} && { [ -e ${shQuote(
      probePath
    )} ] && echo "probe: touch+rm FAILED, file still there" || echo "probe: touch+rm OK"; }`,
    "echo __END__",
  ].join("; ");

  const res = await runKsuExec(script, 20_000).catch(() => null);
  if (!res) {
    lines.push("shell: probe failed");
    return lines.join("\n");
  }
  lines.push("--- shell ---");
  lines.push(`${res.stdout ?? ""}`.trim());
  if (`${res.stderr ?? ""}`.trim()) {
    lines.push("--- stderr ---");
    lines.push(`${res.stderr}`.trim());
  }

  lines.push("--- recent deletions ---");
  const recent = loadAttempts();
  if (recent.length === 0) lines.push("none");
  for (const a of recent.slice(-10)) lines.push(formatAttempt(a));

  return lines.join("\n");
}

/**
 * What the *device* can reach, not what the browser can.
 *
 * Downloads run through shell curl, which uses the system resolver and the
 * system network path - so a hosts-file ad blocker, a private DNS / DoT
 * resolver, a filtering VPN or a captive portal can break a download while the
 * WebView still looks fine. Each probe reports curl's own exit code as well as
 * the HTTP status, which is what tells DNS blocking (6), no route (7), a TLS
 * interception (35/60) and a refusal (22 + status) apart.
 */
export async function githubReachability(token?: string | null): Promise<string[]> {
  if (!hasKernelSuShell()) return ["unavailable (no window.ksu.exec)"];
  const auth = token ? `-H ${shQuote(`Authorization: Bearer ${token}`)}` : "";
  const script = [
    "PATH=/data/adb/ksu/bin:/data/adb/finasu/bin:/data/adb/ap/bin:/data/adb/magisk:$PATH",
    "echo __DNS__",
    "(getent hosts api.github.com 2>/dev/null || nslookup api.github.com 2>&1) | head -n 2",
    "echo __API__",
    "out=$(curl -sS -o /dev/null -w '%{http_code} %{time_total}s %{remote_ip}' --connect-timeout 6 --max-time 12 " +
      "https://api.github.com/rate_limit 2>&1); echo \"rc=$? $out\"",
    "echo __CDN__",
    "out=$(curl -sS -o /dev/null -I -w '%{http_code} %{remote_ip}' --connect-timeout 6 --max-time 12 " +
      "https://objects.githubusercontent.com/ 2>&1); echo \"rc=$? $out\"",
    "echo __RATE__",
    `curl -sS --connect-timeout 6 --max-time 12 ${auth} -H 'Accept: application/vnd.github+json' ` +
      "-H 'User-Agent: AK3-Sync' https://api.github.com/rate_limit 2>/dev/null | tr -d '\\n' | head -c 320",
    "echo",
    "echo __PROXY__",
    "env | grep -i _proxy || echo none",
  ].join("\n");

  const res = await runKsuExec(script, 40_000).catch(() => null);
  const raw = (res?.stdout ?? "").trim();
  if (!raw) return [`probe failed (errno ${res?.errno ?? "?"})${res?.stderr ? `: ${res.stderr.slice(0, 120)}` : ""}`];

  const out: string[] = [];
  let section = "";
  for (const line of raw.split("\n")) {
    const marker = /^__(DNS|API|CDN|RATE|PROXY)__$/.exec(line.trim());
    if (marker) {
      section = marker[1].toLowerCase();
      out.push(`${section}:`);
      continue;
    }
    if (!line.trim()) continue;
    out.push(`  ${line.trim()}`);
  }
  // A one-line verdict, because the interesting part is easy to miss.
  const apiLine = raw.split("__API__")[1] ?? "";
  const rc = Number((/rc=(\d+)/.exec(apiLine) ?? [])[1] ?? NaN);
  if (rc === 6) out.push("verdict: api.github.com does not resolve - DNS is being filtered or is broken");
  else if (rc === 7) out.push("verdict: resolved but unreachable - firewall, VPN or a blocking proxy");
  else if (rc === 28) out.push("verdict: timed out - very slow network or a black-holed connection");
  else if (rc === 35 || rc === 60) out.push("verdict: TLS interception or an untrusted/invalid certificate");
  else if (rc === 0 && /\b403\b/.test(apiLine)) out.push("verdict: reachable, but GitHub refused the request (probably rate limiting)");
  else if (rc === 0) out.push("verdict: api.github.com reachable");
  return out;
}

/**
 * Write/read/remove a probe file under `secrets/` and report presence of the
 * real secret files. Never throws; every failure becomes a line of the report.
 */
async function secretStoreProbe(store: FileStore): Promise<string[]> {
  const out: string[] = [];
  const probeRel = "secrets/.ak3sync-probe";
  try {
    const written = await store.writeText(probeRel, "probe");
    out.push(
      `write ${probeRel}: ${written?.ok ? "ok" : `FAILED${written?.error ? ` (${written.error})` : ""}`}`
    );
    if (written?.ok) {
      const back = await store.readText(probeRel).catch(() => null);
      out.push(`read back: ${back === "probe" ? "ok" : "FAILED"}`);
      await store.remove(probeRel).catch(() => undefined);
    }
  } catch (err) {
    out.push(`write ${probeRel}: threw ${err instanceof Error ? err.message : String(err)}`);
  }
  for (const rel of ["secrets/github_token", "secrets/.wrap"]) {
    const raw = await store.readText(rel).catch(() => null);
    out.push(`${rel}: ${raw === null ? "absent" : `present (${raw.length} chars)`}`);
  }
  return out;
}
