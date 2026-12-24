import { Profiler, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import { reportCommit } from "./data/perf";

/**
 * The `Profiler` answers one question the long-task log cannot: was that
 * 100 ms block a React commit, or something else? `actualDuration` is React's
 * own measure, so a block with no matching commit and no timed data work in it
 * is neither - it is layout, paint, or the WebView itself.
 */
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Profiler id="ak3-sync" onRender={(_id, phase, actual, base) => reportCommit(phase, actual, base)}>
      <App />
    </Profiler>
  </StrictMode>
);
