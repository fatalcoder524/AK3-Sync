export interface KsuExecBridge {
  exec?: (
    command: string,
    optionsOrCallback?: string,
    callbackName?: string
  ) => unknown;
  /**
   * `ksu.spawn` is the asynchronous sibling of `exec`: the child streams instead
   * of blocking the WebView for the whole command, which is what made the UI
   * freeze while a few hundred KB of cache was read through the shell.
   */
  spawn?: (
    command: string,
    args?: string[],
    options?: Record<string, unknown>
  ) => unknown;
}

export interface ExecResult {
  errno: number;
  stdout: string;
  stderr: string;
}

let ksuCallbackSeq = 0;

export const KSU_EXEC_TIMEOUT_MS = 15_000;

function getKsuBridge(): KsuExecBridge | undefined {
  if (typeof window !== "undefined") {
    const winKsu = (window as unknown as { ksu?: KsuExecBridge }).ksu;
    if (winKsu) return winKsu;
  }
  return (globalThis as unknown as { ksu?: KsuExecBridge }).ksu;
}

export function hasKernelSuShell(): boolean {
  const ksu = getKsuBridge();
  return Boolean(ksu && typeof ksu.exec === "function");
}

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function normalizeExecValue(value: unknown): ExecResult {
  if (typeof value === "string") {
    return { errno: 0, stdout: value, stderr: "" };
  }
  if (value && typeof value === "object") {
    const obj = value as { errno?: unknown; code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      errno: Number(obj.errno ?? obj.code ?? 0) || 0,
      stdout: String(obj.stdout ?? ""),
      stderr: String(obj.stderr ?? ""),
    };
  }
  return { errno: 0, stdout: "", stderr: "" };
}

/**
 * Execute a shell command using the standard `kernelsu.js` callback protocol
 * (`ksu.exec(cmd, "{}", cbName)`), with compatibility for 2-arg callback,
 * synchronous string-return, and Promise-returning WebView forks.
 */
export function runKsuExec(
  command: string,
  timeoutMs: number = KSU_EXEC_TIMEOUT_MS
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const host = (
      typeof window !== "undefined" ? window : globalThis
    ) as unknown as Record<string, unknown>;
    const ksu = getKsuBridge();
    const execFn = ksu?.exec;
    if (typeof execFn !== "function") {
      reject(new Error("Requires KernelSU WebView (window.ksu.exec)."));
      return;
    }

    const cbName = `__kf_ksu_exec_${Date.now()}_${++ksuCallbackSeq}`;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      try {
        delete host[cbName];
      } catch {
        host[cbName] = undefined;
      }
    };

    const finish = (res: ExecResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const timer = setTimeout(() => {
      fail(new Error("KernelSU shell command timed out."));
    }, timeoutMs);

    host[cbName] = (errno: unknown, stdout?: unknown, stderr?: unknown) => {
      if (typeof errno === "string" && stdout === undefined && stderr === undefined) {
        finish({ errno: 0, stdout: errno, stderr: "" });
        return;
      }
      finish({
        errno: Number(errno) || 0,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
      });
    };

    try {
      const ret = execFn.call(ksu, command, "{}", cbName);
      if (typeof ret === "string") {
        finish({ errno: 0, stdout: ret, stderr: "" });
      } else if (ret && typeof (ret as PromiseLike<unknown>).then === "function") {
        (ret as PromiseLike<unknown>).then(
          (val) => finish(normalizeExecValue(val)),
          (err) => fail(err)
        );
      }
    } catch (firstErr) {
      // Fallback for 2-argument `ksu.exec(cmd, callbackName)` bridges
      try {
        const ret = execFn.call(ksu, command, cbName);
        if (typeof ret === "string") {
          finish({ errno: 0, stdout: ret, stderr: "" });
        } else if (ret && typeof (ret as PromiseLike<unknown>).then === "function") {
          (ret as PromiseLike<unknown>).then(
            (val) => finish(normalizeExecValue(val)),
            (err) => fail(err)
          );
        }
      } catch {
        fail(firstErr);
      }
    }
  });
}


/* ------------------------------------------------------------------ */
/* spawn: the non-blocking route to the same shell                     */
/* ------------------------------------------------------------------ */

export function hasKsuSpawn(): boolean {
  const ksu = getKsuBridge();
  return Boolean(ksu && typeof ksu.spawn === "function");
}

interface SpawnChild {
  stdout?: { on?: (event: string, cb: (chunk: unknown) => void) => void };
  stderr?: { on?: (event: string, cb: (chunk: unknown) => void) => void };
  stdin?: { write?: (chunk: string) => void; end?: (chunk?: string) => void };
  on?: (event: string, cb: (code: unknown) => void) => void;
  kill?: () => void;
}

function chunkToText(chunk: unknown): string {
  if (typeof chunk === "string") return chunk;
  if (chunk && typeof chunk === "object") {
    const obj = chunk as { data?: unknown; toString?: () => string };
    if (typeof obj.data === "string") return obj.data;
    if (typeof obj.toString === "function") return obj.toString();
  }
  return "";
}

/**
 * Run a command through `ksu.spawn` when the WebView has it.
 *
 * Three shapes exist in the wild, so each is tried in turn and anything that
 * does not behave like a child process falls straight back to `exec` - the
 * behaviour we already ship. `onStdout` sees data as it arrives, which is what
 * makes a long read feel instant instead of freezing the page.
 */
export function runKsuSpawn(
  command: string,
  options: { timeoutMs?: number; onStdout?: (chunk: string) => void } = {}
): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs ?? KSU_EXEC_TIMEOUT_MS;
  const ksu = getKsuBridge();
  const spawnFn = ksu?.spawn;
  if (!spawnFn) return runKsuExec(command, timeoutMs);

  return new Promise<ExecResult>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let child: SpawnChild | null = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const done = (res: ExecResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const fallback = () => {
      if (settled) return;
      settled = true;
      cleanup();
      // Never lose the command: the callback protocol still works everywhere.
      runKsuExec(command, timeoutMs).then(resolve, reject);
    };

    timer = setTimeout(() => {
      if (settled) return;
      try {
        child?.kill?.();
      } catch {
        /* ignore */
      }
      fallback();
    }, timeoutMs);

    let started: unknown;
    try {
      started = spawnFn.call(ksu, "sh", ["-c", command], {});
    } catch {
      fallback();
      return;
    }

    if (!started) {
      fallback();
      return;
    }

    if (typeof started === "object" && started !== null) {
      const thenable = started as PromiseLike<unknown>;
      if (typeof thenable.then === "function") {
        thenable.then(
          (value) => done(normalizeExecValue(value)),
          () => fallback()
        );
        return;
      }
    }

    if (typeof started === "string") {
      done({ errno: 0, stdout: started, stderr: "" });
      return;
    }

    child = started as SpawnChild;
    const stdoutStream = child.stdout;
    const stderrStream = child.stderr;

    if (!stdoutStream || typeof stdoutStream.on !== "function") {
      // Not a stream-shaped child: hand the command back to `exec`.
      fallback();
      return;
    }

    let stdout = "";
    let stderr = "";
    try {
      stdoutStream.on("data", (chunk) => {
        const text = chunkToText(chunk);
        if (!text) return;
        stdout += text;
        options.onStdout?.(text);
      });
      stderrStream?.on?.("data", (chunk) => {
        stderr += chunkToText(chunk);
      });
      child.on?.("exit", (code) => {
        done({ errno: Number(code) || 0, stdout, stderr });
      });
      child.on?.("close", (code) => {
        done({ errno: Number(code) || 0, stdout, stderr });
      });
    } catch {
      fallback();
    }
  });
}

/** spawn when it exists, exec otherwise. Same result, different blocking. */
export function runKsuShell(
  command: string,
  options: { timeoutMs?: number; onStdout?: (chunk: string) => void } = {}
): Promise<ExecResult> {
  return hasKsuSpawn() ? runKsuSpawn(command, options) : runKsuExec(command, options.timeoutMs);
}
