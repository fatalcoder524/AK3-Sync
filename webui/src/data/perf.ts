/**
 * Timing for the things a tap actually costs, kept apart on purpose.
 *
 * "Switching tabs is slow" is ambiguous: either the tap waited for the main
 * thread (a synchronous `ksu.io()` walk, a 12 MB `JSON.stringify`) and nothing
 * was rendered yet, or the view was asked for at once and its own first render
 * was expensive - or the browser simply had to re-rasterise everything. These
 * numbers separate those cases, and they print under the `ak3-sync` tag.
 *
 * Three sources:
 *   1. `markTap` / `reportTapHandled` - input delay, from `event.timeStamp`.
 *   2. `markNav` / `reportViewReady` - request → first paint for a tab.
 *   3. `startPerfMonitor` - every main-thread task over 80 ms, and every event
 *      that took that long, reported by the browser itself. That one catches
 *      work nobody instrumented, including GC pauses.
 *
 * Two things make those lines attributable rather than merely alarming. Every
 * line carries `t+N.Ns` since the page started, so the *rate* is visible: fifty
 * blocks spread over two minutes is a different animal from fifty in ten
 * seconds. And a block names the last timed operation that finished inside it
 * (`last work: computeStats walk (67ms)`), which separates our data work from
 * a slow React commit or a paint. A `<Profiler>` around the app reports the
 * commits themselves, so "the render is the cost" can be confirmed, not guessed.
 */

const LOG_PREFIX = "[ak3-sync/perf]";

/* ------------------------------------------------------------------ */
/* 0. the switch                                                       */
/* ------------------------------------------------------------------ */

let loggingEnabled = true;

/**
 * Turn performance logging on or off (Settings → Preferences).
 *
 * Off silences every `[ak3-sync/perf]` line *and* disconnects the observers, so
 * it is not only tidier - the browser stops measuring long tasks and event
 * durations on the app's behalf. On by default: the numbers are how a slow
 * report gets answered, and nothing else in the app depends on them.
 */
export function setPerfLogging(on: boolean): void {
  const next = on === true;
  if (next === loggingEnabled) return;
  loggingEnabled = next;
  if (next) {
    if (monitorStarted) attachObservers();
  } else {
    detachObservers();
  }
}

/** Whether perf lines are currently written. */
export function perfLoggingEnabled(): boolean {
  return loggingEnabled;
}

/** `requestAnimationFrame` with a timer fallback, so this also runs under node. */
function nextFrame(cb: () => void): void {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => cb());
  else setTimeout(cb, 16);
}

/** `t+12.3s` - where in the session a line happened. */
export function stamp(now: number = performance.now()): string {
  return ` · t+${(now / 1000).toFixed(1)}s`;
}

/* ------------------------------------------------------------------ */
/* 0. what just finished                                              */
/* ------------------------------------------------------------------ */

let lastWork: { label: string; ms: number; end: number } | null = null;

/**
 * Record a completed unit of work so a block can name it.
 *
 * `timeSync` / `timeAsync` call this for every timed operation, however small:
 * the point is not the operation's own threshold, it is whether it is the thing
 * that filled the task the browser complained about.
 */
export function noteWorkDone(label: string, ms: number): void {
  lastWork = { label, ms, end: performance.now() };
}

/**
 * ` · last work: computeStats walk (67ms, ended 3ms ago)` when the last timed
 * operation finished inside the task being reported, else `""`. A block that
 * started long after the work ended is not that work's fault - 50 ms is the
 * window a long task can still be blamed for.
 */
export function describeLastWork(now: number = performance.now()): string {
  if (!lastWork) return "";
  const since = Math.round(now - lastWork.end);
  if (since > 50) return "";
  return ` · last work: ${lastWork.label} (${Math.round(lastWork.ms)}ms, ended ${since}ms ago)`;
}

function heapSuffix(): string {
  const memory = (performance as unknown as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } })
    .memory;
  if (!memory) return "";
  const mb = (n: number) => Math.round(n / 1_048_576);
  return ` · heap ${mb(memory.usedJSHeapSize)}/${mb(memory.jsHeapSizeLimit)} MB`;
}

/* ------------------------------------------------------------------ */
/* 1. input delay                                                      */
/* ------------------------------------------------------------------ */

let pendingTapAt: number | null = null;

/**
 * Call from `onPointerDown`. `event.timeStamp` shares the `performance.now()`
 * clock, so it records when the tap *happened* - not when the app got to it.
 */
export function markTap(at?: number): void {
  pendingTapAt = typeof at === "number" && at > 0 ? at : performance.now();
}

/**
 * Call when a tap is finally handled. Logs and returns the input delay in
 * milliseconds, or `-1` when no tap was marked (a programmatic update).
 */
export function reportTapHandled(what: string): number {
  if (pendingTapAt === null) return -1;
  const delay = Math.round(performance.now() - pendingTapAt);
  pendingTapAt = null;
  if (!loggingEnabled) return delay;
  console.info(`${LOG_PREFIX} ${what}: handled ${delay}ms after the tap${heapSuffix()}${stamp()}`);
  return delay;
}

/* ------------------------------------------------------------------ */
/* 2. request → paint                                                  */
/* ------------------------------------------------------------------ */

let pendingNav: { name: string; at: number } | null = null;

/** Called from the render that starts a tab change, before its children render. */
export function markNav(name: string): void {
  pendingNav = { name, at: performance.now() };
}

/** Called from the tab view's mount effect. */
export function reportViewReady(name: string): void {
  const nav = pendingNav;
  if (!nav) return;
  nextFrame(() => {
    const painted = Math.round(performance.now() - nav.at);
    if (!loggingEnabled) return;
    console.info(`${LOG_PREFIX} tab ${name}: ${painted}ms from request to painted${heapSuffix()}${stamp()}`);
    if (pendingNav === nav) pendingNav = null;
  });
}

/** Call from a component that should become visible. */
export function reportPainted(what: string): void {
  const startedAt = performance.now();
  nextFrame(() => {
    const delay = Math.round(performance.now() - startedAt);
    if (!loggingEnabled) return;
    console.info(`${LOG_PREFIX} ${what}: painted ${delay}ms after the request${stamp()}`);
  });
}

/* ------------------------------------------------------------------ */
/* 2b. React commits                                                   */
/* ------------------------------------------------------------------ */

/**
 * Report a commit that took real time, from the `<Profiler>` in `main.tsx`.
 *
 * `actualDuration` is React's own measure of the render, so a 100 ms task with
 * no commit and no timed data work in it is neither: it is layout, paint, or the
 * WebView's own work - and that is worth knowing before anything is "fixed".
 */
export function reportCommit(phase: string, actual: number, base: number): void {
  if (!loggingEnabled || actual < 40) return;
  console.info(
    `${LOG_PREFIX} render ${phase}: ${Math.round(actual)}ms of react (base ${Math.round(
      base
    )}ms)${heapSuffix()}${stamp()}`
  );
}

/* ------------------------------------------------------------------ */
/* 3. the browser's own verdict                                        */
/* ------------------------------------------------------------------ */

let monitorStarted = false;

/**
 * Report main-thread blocks and slow events the browser sees, including work
 * nothing instrumented - a `longtask` entry is time the UI could not respond.
 */
export function startPerfMonitor(): void {
  if (monitorStarted) return;
  monitorStarted = true;
  if (!loggingEnabled) return;
  attachObservers();
}

let observers: PerformanceObserver[] = [];

/** Connect the browsers' observers; called on boot and when logging is turned back on. */
function attachObservers(): void {
  if (observers.length > 0) return;
  if (typeof PerformanceObserver === "undefined") return;

  try {
    const longtask = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const ms = Math.round(entry.duration);
        if (ms < 80) continue;
        console.warn(
          `${LOG_PREFIX} main thread blocked ${ms}ms${heapSuffix()}${describeLastWork()}${stamp()}`
        );
      }
    });
    longtask.observe({ entryTypes: ["longtask"] });
    observers.push(longtask);
  } catch {
    /* not every WebView exposes longtask */
  }

  try {
    const events = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const ms = Math.round(entry.duration);
        if (ms < 80) continue;
        const event = entry as PerformanceEntry & { processingStart?: number };
        const input =
          typeof event.processingStart === "number"
            ? Math.round(event.processingStart - entry.startTime)
            : null;
        console.info(
          `${LOG_PREFIX} slow ${entry.name}: ${ms}ms${
            input === null ? "" : ` (input delay ${input}ms)`
          }${heapSuffix()}${describeLastWork()}${stamp()}`
        );
      }
    });
    events.observe({ type: "event", durationThreshold: 80 } as PerformanceObserverInit);
    observers.push(events);
  } catch {
    /* older WebViews: per-event timing is optional */
  }
}

/** Stop measuring; the browser stops doing the bookkeeping too. */
function detachObservers(): void {
  for (const observer of observers) {
    try {
      observer.disconnect();
    } catch {
      /* already gone */
    }
  }
  observers = [];
}

/* ------------------------------------------------------------------ */
/* 4. naming the work that blocks                                      */
/* ------------------------------------------------------------------ */

/**
 * One event-loop turn. A native read of the 12 MB release cache is ~400 JS-to-
 * native round trips; doing them all in one task is a two-second freeze, while
 * yielding between batches keeps every tap answerable in tens of milliseconds.
 */
export function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Log a named operation when it takes long enough to notice. */
export async function timeAsync<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    const ms = Math.round(performance.now() - start);
    if (loggingEnabled) {
      noteWorkDone(label, ms);
      if (ms >= 40) console.info(`${LOG_PREFIX} ${label}: ${ms}ms${stamp()}`);
    }
  }
}

/** Same, for work that cannot be awaited. */
export function timeSync<T>(label: string, fn: () => T): T {
  const start = performance.now();
  try {
    return fn();
  } finally {
    const ms = Math.round(performance.now() - start);
    if (loggingEnabled) {
      noteWorkDone(label, ms);
      if (ms >= 40) console.info(`${LOG_PREFIX} ${label}: ${ms}ms${stamp()}`);
    }
  }
}
