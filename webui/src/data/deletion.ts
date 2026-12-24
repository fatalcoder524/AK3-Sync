import {
  KSU_STORAGE_DIR,
  browserHasRelPath,
  removeFromBrowserStoresDetailed,
  type FileStore,
} from "./fileStore";
import { recordDeleteAttempt } from "./diagnostics";
import { hasKernelSuShell, runKsuExec, shQuote } from "./ksuExec";

/**
 * Deleting a file or folder in the app's storage.
 *
 * Deletion used to be a single `store.remove()`, which is unreliable in three
 * ways that all look identical from the UI - nothing happens and the toast
 * still says "deleted":
 *
 *   1. the KernelSU-Next store's `remove()` catches its own errors and resolves
 *      anyway (`ksuIOStore.ts`), and it used to hand a *directory* path to
 *      `removeFile()` - the one thing that call refuses - so a History folder
 *      delete could do nothing at all and still report success. It empties the
 *      tree first now, but the swallowed error is why nothing it does is taken
 *      as final;
 *   2. a store can be pointed somewhere other than where the files really are,
 *      so files written while a different backend was active stay behind
 *      forever (e.g. `/data/adb/<module>/cache/...` while OPFS is selected);
 *   3. `remove()` can sit in a per-path queue and never settle.
 *
 * So a delete is: let the native store try (when it has one that is worth
 * trying), remove every plausible copy through the root shell, then *verify* -
 * the shell is asked which paths still exist, and the store is asked whether it
 * still has the file. Success means all of them are gone. The store is trusted
 * to make an attempt, never to declare the outcome: only the shell's `[ -e ]`
 * (or, with no shell, a store that can prove a `stat`) can say "gone".
 */

const DELETE_LOG_PREFIX = "[ak3-sync/delete]";

export type DeleteHow = "shell" | "store" | "none";

export interface DeleteResult {
  deleted: boolean;
  how: DeleteHow;
  /** Absolute paths that were tried through the shell. */
  tried: string[];
  /** Paths still present afterwards. */
  leftovers: string[];
  /** Whatever `rm` printed - usually the reason it refused. */
  detail?: string;
}

function trimSlash(path: string): string {
  return path.replace(/\/+$/, "");
}

/** Absolute roots worth trying: the store's own, plus the module directory. */
function candidateRoots(store: FileStore): string[] {
  const roots: string[] = [];
  const storeRoot = trimSlash(store.rootPath ?? "");
  if (storeRoot.startsWith("/")) roots.push(storeRoot);
  if (!roots.includes(KSU_STORAGE_DIR)) roots.push(KSU_STORAGE_DIR);
  return roots;
}

async function timeout<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Absolute paths (of `paths`) that still exist, according to the shell.
 * `null` means the shell could not answer at all - which must never be read as
 * "nothing is there", the mistake that made failed deletes look successful.
 */
let shellProven: boolean | null = null;

/**
 * Whether a shell can actually run a command right now.
 *
 * `hasKernelSuShell()` only says a bridge object exists; it can be true while
 * every call fails, and it can be false while `exec` still works. Deletion
 * decisions must not rest on it, so run something and check the answer.
 */
export async function shellReady(): Promise<boolean> {
  if (shellProven !== null) return shellProven;
  if (!hasKernelSuShell()) {
    shellProven = false;
    return false;
  }
  const res = await timeout(
    runKsuExec("echo __AK3SYNC_OK__", 5_000).catch(() => null),
    6_000,
    null
  );
  shellProven = Boolean(res && `${res.stdout ?? ""}`.includes("__AK3SYNC_OK__"));
  return shellProven;
}

async function shellExisting(paths: string[]): Promise<string[] | null> {
  if (paths.length === 0) return [];
  // A marker is printed even when nothing matches, so an empty answer can be
  // told apart from a command that never ran.
  const tests = paths
    .map((p) => `[ -e ${shQuote(p)} ] && echo ${shQuote(p)}`)
    .join("; ");
  const res = await timeout(
    runKsuExec(`${tests}; echo __DONE__`, 8_000).catch(() => null),
    10_000,
    null
  );
  if (!res) return null;
  const out = `${res.stdout ?? ""}`;
  if (!out.includes("__DONE__")) return null;
  return paths.filter((p) => out.split("\n").some((line) => line.trim() === p));
}

async function shellRemove(abs: string, recursive: boolean): Promise<string> {
  const res = await timeout(
    runKsuExec(`${recursive ? "rm -rf" : "rm -f"} ${shQuote(abs)} && echo __RM_OK__`, 10_000).catch(
      () => null
    ),
    12_000,
    null
  );
  if (!res) return "shell did not answer";
  return `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
}

async function storeHas(store: FileStore, rel: string): Promise<boolean | null> {
  try {
    const result = await timeout(
      (async () => {
        if (typeof store.exists === "function") return await store.exists(rel);
        return (await store.readText(rel)) !== null;
      })(),
      4_000,
      null as never
    );
    return result === null ? null : Boolean(result);
  } catch {
    return null;
  }
}

/**
 * Removes whole storage subtrees from the device with the root shell, then
 * reports what is still there. Used by "reset app state" and (for `cache/`)
 * by "clear cache", where per-file deletion has proven unreliable.
 */
export async function purgeModuleStorage(
  store: FileStore,
  relPaths: string[]
): Promise<{ removed: string[]; leftovers: string[] }> {
  if (!(await shellReady())) return { removed: [], leftovers: relPaths };

  const roots = candidateRoots(store);
  const targets = Array.from(
    new Set(roots.flatMap((root) => relPaths.map((rel) => `${root}/${rel.replace(/^\/+/, "")}`)))
  );

  for (const abs of targets) await shellRemove(abs, true);

  const leftovers = (await shellExisting(targets)) ?? [];
  const removed = relPaths.filter((rel) => {
    const relAbs = targets.filter((abs) => abs.endsWith(`/${rel.replace(/^\/+/, "")}`));
    return relAbs.length > 0 && relAbs.every((abs) => !leftovers.includes(abs));
  });
  return { removed, leftovers };
}

/**
 * Deletes `relPath` (e.g. `cache/releases.json`) from the app's storage.
 * `recursive` removes a directory tree (flash run folders).
 */
export async function deleteRelPath(
  store: FileStore,
  relPath: string,
  opts: { recursive?: boolean } = {}
): Promise<DeleteResult> {
  const rel = relPath.replace(/^\/+/, "");
  const recursive = opts.recursive === true;
  const fsBacked = trimSlash(store.rootPath ?? "").startsWith("/");
  const roots = candidateRoots(store);
  const tried = Array.from(new Set(roots.map((root) => `${root}/${rel}`)));
  const shell = await shellReady();
  let how: DeleteHow = "none";

  // Recorded before anything is attempted, so a delete that never returns is
  // still visible in the report instead of looking like it never happened.
  recordDeleteAttempt({
    at: Date.now(),
    relPath: rel,
    deleted: false,
    how: "none",
    backend: store.backend,
    rootPath: store.rootPath,
    tried,
    leftovers: [],
    note: shell ? "start (shell)" : "start (no shell)",
  });

  // 1. The native store first, when it has a real one.
  //
  //    Both native stores count: `method: "io"` (`ksu.io()` on KernelSU and
  //    forks that expose it) and `method: "next-io"` (KernelSU-Next's
  //    `listFile`/`removeFile`). Neither needs a `su` exec. On a fork where
  //    every `exec` costs real money (FinaSU does signature and whitelist work
  //    per call) that is the difference between a snappy History and a
  //    stuttering one; on KSUN it saves a round trip for nothing. When `io`
  //    fails, the shell is the fallback - the same shell-first path every other
  //    backend has always used.
  //
  //    The store may *try*; it may not *decide*. Whatever it says, the shell is
  //    asked afterwards, and a native remove that leaves the path in place is
  //    simply followed by the shell removal below. A silently swallowed
  //    failure therefore cannot become a claimed success.
  const outputs: string[] = [];
  const nativeFirst =
    fsBacked && (store.method === "io" || store.method === "next-io");
  let shellAnswer: string[] | null = null;
  let goneAfterNative = false;

  if (nativeFirst) {
    const settled = await timeout(
      store.remove(rel).then(() => true).catch(() => false),
      6_000,
      false
    );
    if (!settled) outputs.push("native remove failed or timed out");
    if (shell) {
      shellAnswer = await shellExisting(tried);
      goneAfterNative = shellAnswer !== null && shellAnswer.length === 0;
      if (goneAfterNative) how = "store";
    }
  }

  // 2. Every absolute copy - the active one, and a stale one left by a backend
  //    switch. Harmless when the path does not exist, and skipped when the
  //    native remove already finished the job.
  const rmTargets = tried;
  if (!goneAfterNative && shell) {
    for (const abs of rmTargets) outputs.push(await shellRemove(abs, recursive));
    how = "shell";
  }

  // 3. Ask the shell straight away whether that was enough. When it was, do not
  //    also poke a store whose queue may stall for seconds.
  if (!goneAfterNative) shellAnswer = shell ? await shellExisting(tried) : null;
  // Only a filesystem-backed store can be judged by the shell. For OPFS the
  // shell is looking at `/data/adb/...`, which of course has no such file - and
  // that "gone" used to skip the browser removal entirely, so nothing happened.
  let goneAfterShell =
    goneAfterNative || (fsBacked && shellAnswer !== null && shellAnswer.length === 0);

  // Something put the file back (a save that was already in flight) - remove
  // it again rather than reporting a failure the user cannot act on.
  if (shell && !goneAfterShell) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    for (const abs of rmTargets) outputs.push(`retry: ${await shellRemove(abs, recursive)}`);
    shellAnswer = await shellExisting(tried);
    goneAfterShell = fsBacked && shellAnswer !== null && shellAnswer.length === 0;
  }

  let browserAnswer: boolean | null = null;

  if (!goneAfterShell && !nativeFirst) {
    await timeout(store.remove(rel).catch(() => undefined), 6_000, undefined);
    if (fsBacked) {
      if ((await storeHas(store, rel)) === false && how === "none") how = "store";
    } else {
      // A browser store's own `exists()` can answer from a handle that no
      // longer matches the directory, so ask the directory itself.
      browserAnswer = await timeout(
        browserHasRelPath(rel).catch(() => null),
        4_000,
        null
      );
      if (browserAnswer !== false) {
        // A writable stream that was open a moment ago is the usual reason
        // OPFS refuses; give it a beat and try the same file again - twice.
        let direct = { removed: false, detail: "" };
        for (const waitMs of [0, 300, 900]) {
          if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
          direct = await timeout(
            removeFromBrowserStoresDetailed(rel).catch(() => ({
              removed: false,
              detail: "direct removal threw",
            })),
            6_000,
            { removed: false, detail: "direct removal timed out" }
          );
          browserAnswer = await timeout(browserHasRelPath(rel).catch(() => null), 4_000, null);
          if (browserAnswer === false) break;
        }
        outputs.push(`browser: ${direct.detail}`);
      }
      if (browserAnswer === false) how = how === "shell" ? "shell" : "store";
    }
    if (shell) shellAnswer = await shellExisting(tried);
  }

  // 3. Verify. A path that still exists means the delete did not happen, and so
  //    does a shell that could not answer.
  const storeStillHas = fsBacked ? await storeHas(store, rel) : null;

  const shellSaysGone = shellAnswer !== null && shellAnswer.length === 0;
  const storeSaysGone = fsBacked ? storeStillHas === false : browserAnswer === false;
  // The shell is authoritative for real paths; the store is authoritative when
  // the shell cannot speak (browser backends).
  // The shell is authoritative for real paths. Not because the store's
  // `exists()` is known to lie - the KernelSU-Next one re-lists the parent
  // directory, and nobody has shown that listing to be stale - but because a
  // store that *swallows its own failures* cannot be the judge of its own work,
  // while the `__DONE__` marker proves the shell command actually ran.
  let deleted: boolean;
  if (fsBacked) {
    deleted = shellAnswer !== null ? shellSaysGone : storeSaysGone;
  } else if (browserAnswer === false) {
    deleted = true;
  } else if (browserAnswer === true) {
    deleted = false;
  } else {
    // No usable directory listing: the store is all there is to ask.
    deleted = (await storeHas(store, rel)) === false;
  }

  // `how` names what actually removed it. A shell that never answered removed
  // nothing, so a delete only the store can prove is the store's work - and
  // without this the report blamed the shell for the native path's success.
  if (deleted && (how === "none" || (fsBacked && shellAnswer === null && storeSaysGone))) {
    how = "store";
  }

  recordDeleteAttempt({
    at: Date.now(),
    relPath: rel,
    deleted,
    how: deleted ? how : "none",
    backend: store.backend,
    rootPath: store.rootPath,
    tried,
    leftovers: shellAnswer ?? [],
    note: deleted
      ? `done:${how}`
      : `failed rm: ${outputs.join(" | ") || "not run"} browser-has: ${String(browserAnswer)}`,
  });

  if (!deleted) {
    const leftovers = shellAnswer ?? [];
    // The toast has room for one line; this is the whole story.
    console.error(
      `${DELETE_LOG_PREFIX} could not delete ${rel}`,
      JSON.stringify(
        {
          rel,
          backend: store.backend,
          rootPath: store.rootPath,
          fsBacked,
          identitySamePath: store.rootPath.replace(/\/+$/, "") === KSU_STORAGE_DIR,
          shell: shell ? (shellAnswer === null ? "no answer" : "answered") : "unavailable",
          shellLeftovers: leftovers,
          storeStillHas,
          browserStillHas: browserAnswer,
          rmTargets,
          shellOutput: outputs,
        },
        null,
        2
      )
    );
    return { deleted: false, how: "none", tried, leftovers, detail: outputs.join(" | ") };
  }
  console.info(`${DELETE_LOG_PREFIX} deleted ${rel}`, {
    how,
    backend: store.backend,
    rootPath: store.rootPath,
    attempts: outputs,
  });
  return { deleted: true, how, tried, leftovers: [], detail: outputs.join(" | ") };
}
