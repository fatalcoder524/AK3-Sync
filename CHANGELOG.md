# AK3-Sync changelog

## v1.0.0 — 2026-12-24

# AK3-Sync v1.0.0

## Browse
- Releases browser: search by tag or commit, filter stable vs pre-release, pagination
- CI browser: workflow runs per branch, search by commit / `#run` / workflow name
- Per-run artifact list with an artifact filter, "has files" and "building" states

## Repositories
- Follow any number of repositories — `owner/repo` or a pasted GitHub URL
- Per-repository filename filters for AK3 zips, manager APKs and modules
- Private repositories, fetched with your own GitHub API key

## Keys & privacy
- API key kept out of `config.json`, stored encrypted in `secrets/github_token` (owner-only)
- Session-only option: the key is never written to disk
- The app tells you when a key is missing instead of failing silently

## Flash & install
- Install an AK3 zip straight to `slot_a` / `slot_b` — the slot is resolved from the device **and** the zip's `anykernel.sh`
- Single-slot devices written to the unsuffixed partition, `SLOT_SELECT` rewrite when the zip hardcodes a slot
- CAUTION confirm, live flash log by stage, change-active-slot and reboot actions
- Manager APKs and modules install too — every entry marked Installed / Failed / Not installed yet

## Speed & storage
- Shell and UI paint before the cache is read — no false "empty" flash, no language flash
- One cache file per repository, compressed once it passes 1 MiB
- Storage backends: KernelSU `io`, OPFS, `localStorage` — auto-selected with a visible fallback
- Downloads through shell `curl` with sha256 verification when GitHub reports one

## Phone-friendly
- 15 languages, including every error message
- Fixed 412px layout built for a KernelSU WebView, AMOLED black option
- All assets local — no CDN, no remote fonts
- Links leave the WebView and open in your browser

## Build & release
- Every branch and pull request builds; CI publishes artifacts only, never a release
- `versionCode` comes from the commit count at build time; the release repacks the artifact and never commits back
- Published releases update `update.json` + `CHANGELOG.md` on a `manifest` branch

