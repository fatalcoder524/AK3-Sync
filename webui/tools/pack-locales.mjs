/**
 * Packs the non-English dictionaries into one gzip blob, and writes it as
 * inert JSON rather than as a module.
 *
 * Fifteen locales of plain strings were 780,476 B of the bundle - 60% of the
 * shipped JavaScript - for a user who reads exactly one of them. Strings
 * compress about 4.5×, so the fourteen non-English ones travel gzipped and are
 * inflated the first time that language is chosen.
 *
 * `en` stays a normal module on purpose: the first painted frame must already
 * be in the right language, and English must never depend on a decode step.
 *
 * The blob ships as a `<script type="application/json">` island, not as a
 * JavaScript module, because a string literal that exists only to be decoded
 * later is *dead* bytes to a coverage audit and to the JS tokenizer. As inert
 * text the browser never parses it as code; `src/data/payload.ts` reads it back
 * with `textContent` and fflate inflates the one locale that was chosen.
 *
 * Inflating is **synchronous**, with fflate - a few KB of JavaScript - rather
 * than `DecompressionStream`, which needs WebView 80+. An old WebView then
 * cannot leave a user without a language at all.
 *
 *     node tools/pack-locales.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as esbuild from "../node_modules/esbuild/lib/main.js";
import { gzipSync } from "../node_modules/fflate/esm/browser.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.resolve(HERE, "..");
const DIR = path.join(ROOT, "src/i18n/locales");

/** English is not packed; everything else is. */
const CODES = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith(".ts") && f !== "en.ts")
  .map((f) => f.replace(/\.ts$/, ""));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ak3-locales-"));
const packed = {};

for (const code of CODES) {
  const source = path.join(DIR, `${code}.ts`);
  const out = path.join(tmp, `${code}.mjs`);
  await esbuild.build({
    entryPoints: [source],
    outfile: out,
    format: "esm",
    platform: "neutral",
    bundle: true,
    logLevel: "error",
  });
  const mod = await import(`file://${out}`);
  const dict = mod.default ?? Object.values(mod).find((v) => v && typeof v === "object");
  const json = JSON.stringify(dict);
  const gz = gzipSync(Buffer.from(json, "utf8"), { level: 9 });
  packed[code] = Buffer.from(gz).toString("base64");
  console.log(
    `${code.padEnd(8)} ${json.length.toString().padStart(7)} B json → ${gz.length
      .toString()
      .padStart(6)} B gzip → ${packed[code].length.toString().padStart(7)} B base64`
  );
}

fs.rmSync(tmp, { recursive: true, force: true });

const dir = path.join(ROOT, "tools/generated");
fs.mkdirSync(dir, { recursive: true });
const target = path.join(dir, "locales.json");
const json = JSON.stringify(packed);
fs.writeFileSync(target, json);

const raw = Object.values(packed).reduce((n, s) => n + s.length, 0);
console.log(`\n${Object.keys(packed).length} locales → ${target} (${json.length} B of inert JSON)`);
console.log(`base64 total ${raw} B, decoded only for the language in use`);
