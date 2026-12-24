/**
 * Back should close what is open, not leave the app.
 *
 * The WebUI is a single page with layers drawn on top of it: the release sheet,
 * the CI run sheet, the log screen, the history tab, dialogs. None of them were
 * a step in the WebView's history, so the system back gesture had nothing to pop
 * and the activity closed instead.
 *
 * Each open layer pushes one entry. Back pops exactly **one** entry and closes
 * exactly the topmost layer - a single listener for the whole stack, because
 * every layer listening on its own meant one back closed all of them (History →
 * Install log → back landed on Releases, both layers having closed at once).
 *
 * Closing a layer with its own button gives the entry back, and the popstate
 * that follows is skipped so it cannot close the layer underneath.
 */
import { useEffect, useRef } from "react";
import type { TabId } from "../types";

interface Layer {
  id: string;
  close: () => void;
}

const stack: Layer[] = [];
let popsWeCaused = 0;
let listening = false;

function onPopState() {
  if (popsWeCaused > 0) {
    popsWeCaused -= 1;
    return;
  }
  const top = stack.pop();
  if (top) top.close();
}

function listen() {
  if (listening) return;
  listening = true;
  try {
    window.addEventListener("popstate", onPopState);
  } catch {
    // No window (tests, SSR): nothing to listen to.
  }
}

export function useBackToClose(open: boolean, onClose: () => void, layer: string): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const entryRef = useRef<Layer | null>(null);

  useEffect(() => {
    if (open) {
      listen();
      const entry: Layer = {
        id: layer,
        close: () => closeRef.current(),
      };
      entryRef.current = entry;
      stack.push(entry);
      // Keep whatever the entry already carried (the current tab, for one), so
      // a pop can restore both the tab and the overlay state.
      pushLayerEntry(layer);
      return;
    }

    // Closed by its own button rather than by back: take the entry back.
    const entry = entryRef.current;
    entryRef.current = null;
    if (!entry) return;
    const index = stack.indexOf(entry);
    if (index < 0) return; // already popped by back - nothing to return
    stack.splice(index, 1);
    popsWeCaused += 1;
    try {
      window.history.back();
    } catch {
      popsWeCaused = 0;
    }
  }, [open, layer]);
}

/**
 * Tabs are pages, not overlays.
 *
 * Switching tab used to change a React state value and nothing else - no
 * history entry - so back from CI or Settings had nothing to pop and closed the
 * WebUI, while back from History worked by accident (History was registered as
 * an overlay). Now every tab switch pushes one entry carrying the tab in its
 * state, so back walks the chain you actually visited:
 *
 *     Releases → CI → Settings → back → CI → back → Releases → back → leave
 *
 * Only Releases has nothing behind it, which is where leaving is expected.
 */
export const TAB_IDS: TabId[] = ["releases", "ci", "history", "settings"];

/**
 * How many steps back the WebUI may stack.
 *
 * A WebView's history is append-only: every tab switch added an entry, and a
 * user who taps around for a minute then has to press back dozens of times to
 * get out. Six steps is enough to walk back through what you were just doing,
 * and after that a new screen **replaces** the current step instead of adding
 * another. The bottom of the stack is always Releases, because the root entry
 * is written once at boot and never replaced.
 *
 *     Releases(0) → CI(1) → History(2) ... Settings(6) → back ×6 → Releases → leave
 */
export const BACK_LIMIT = 6;

type HistoryState = Record<string, unknown>;

function safeHistory(): History | null {
  try {
    if (typeof window === "undefined") return null;
    return window.history ?? null;
  } catch {
    return null;
  }
}

function readState(): HistoryState {
  const history = safeHistory();
  if (!history) return {};
  try {
    const state = history.state as HistoryState | null;
    return state && typeof state === "object" ? { ...state } : {};
  } catch {
    return {};
  }
}

/** How many steps above the root entry the current entry sits. */
export function historyDepth(): number {
  const raw = readState().ak3syncDepth;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/** `undefined` members are dropped, so a closed layer cannot leak onto a tab entry. */
function clean(state: HistoryState): HistoryState {
  const out: HistoryState = {};
  for (const [key, value] of Object.entries(state)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * The root entry: the screen the WebUI opened on, always Releases, at depth 0.
 * Back from here is the one time leaving the app is what the user meant.
 */
export function resetTabHistory(tab: TabId): void {
  const history = safeHistory();
  if (!history) return;
  try {
    history.replaceState(clean({ ...readState(), ak3syncTab: tab, ak3syncDepth: 0 }), "");
  } catch {
    /* a WebView that refuses history calls: back behaves as it did before */
  }
}

/**
 * One tab switch: a new step while there is room, otherwise the top step is
 * overwritten. `replaced` says which happened, which is what a caller needs to
 * know when it later wants to take the step back.
 */
export function pushTabEntry(tab: TabId): { replaced: boolean; depth: number } {
  const history = safeHistory();
  const depth = historyDepth();
  if (!history) return { replaced: false, depth };
  const state = clean({
    ...readState(),
    ak3syncLayer: undefined,
    ak3syncTab: tab,
    ak3syncDepth: depth >= BACK_LIMIT ? depth : depth + 1,
  });
  try {
    if (depth >= BACK_LIMIT) {
      history.replaceState(state, "");
      return { replaced: true, depth };
    }
    history.pushState(state, "");
    return { replaced: false, depth: depth + 1 };
  } catch {
    return { replaced: false, depth };
  }
}

/**
 * One overlay: always a real step. Sheets and dialogs are opened and closed in
 * a tap or two, and their entries are handed back when they close, so they do
 * not accumulate the way tab switches did.
 */
export function pushLayerEntry(layer: string): boolean {
  const history = safeHistory();
  if (!history) return false;
  const depth = historyDepth();
  try {
    history.pushState(
      clean({ ...readState(), ak3syncLayer: layer, ak3syncDepth: depth + 1 }),
      ""
    );
    return true;
  } catch {
    return false;
  }
}

/** Put a closed layer's entry back to the state that was under it. */
export function restoreLayerEntry(previous: HistoryState): void {
  const history = safeHistory();
  if (!history) return;
  try {
    history.replaceState(clean({ ...previous, ak3syncLayer: undefined }), "");
  } catch {
    /* ignore */
  }
}

/** The state under the current entry, for a layer that closes itself. */
export function stateWithoutLayer(): HistoryState {
  return clean({ ...readState(), ak3syncLayer: undefined });
}

/** The tab a history entry stands for, or `null` if it is an overlay entry. */
export function tabFromHistoryState(state: unknown): TabId | null {
  const raw = (state as { ak3syncTab?: unknown } | null | undefined)?.ak3syncTab;
  return typeof raw === "string" && (TAB_IDS as string[]).includes(raw) ? (raw as TabId) : null;
}

/** Exposed for tests: how many layers are open. */
export function backStackDepth(): number {
  return stack.length;
}

/** Exposed for tests and for a page that reloads itself. */
export function resetBackStack(): void {
  stack.length = 0;
  popsWeCaused = 0;
}
