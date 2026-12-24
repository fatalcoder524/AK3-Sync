import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Writes the two generated payloads into the document as inert JSON.
 *
 * They are read from disk at build time and pasted in as text, so they are not
 * modules, not imports, and not part of the script: the browser never parses
 * them as code. `src/data/payload.ts` reads them back when they are needed.
 *
 * A missing file stops the build with the command that creates it - better a
 * failed build than a UI that silently offers English only.
 */
function inlinePayload(): Plugin {
  const sources = [
    { id: "ak3-locales", file: "locales.json", make: "node tools/pack-locales.mjs" },
    { id: "ak3-faces", file: "faces.json", make: "node tools/fetch-fonts.mjs" },
  ];
  return {
    name: "ak3-inline-payload",
    transformIndexHtml() {
      return sources.map(({ id, file, make }) => {
        const full = path.resolve(__dirname, "tools/generated", file);
        if (!fs.existsSync(full)) {
          throw new Error(
            `tools/generated/${file} is missing - run \`${make}\` once, then build again.`
          );
        }
        return {
          tag: "script",
          attrs: { type: "application/json", id },
          children: fs.readFileSync(full, "utf8").trim(),
          injectTo: "body" as const,
        };
      });
    },
  };
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), inlinePayload(), viteSingleFile()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
});
