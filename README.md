<p align="center">
  <img src="webui/assets/banner/banner-640.png" width="640" alt="AK3-Sync">
</p>

<h1 align="center">AK3-Sync</h1>

<p align="center"><b>Sync AnyKernel3 builds straight from GitHub Releases and Actions CI to your boot slot.</b></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-blue.svg" alt="GPL-3.0"></a>
</p>

A KernelSU WebUI that browses the GitHub repositories you care about, caches them on the device,
downloads the zip you pick and installs it - without a terminal, and without leaving the WebUI.

> Flashing a kernel boots your device into whatever you gave it. Read the release notes for the
> build you pick, and keep a known-good `boot` image around. You are the last line of defence.

---

## What it does

- **Releases browser** - every repository you added, grouped and filterable, with tag date, upload
  date, size and file counts. AnyKernel3 zips, manager APKs and modules are told apart by name.
- **CI browser** - the same for GitHub Actions artifacts, per workflow run.
- **Cache on the device** - one file per repository, so a second launch is instant and a refresh
  only rewrites the repository that changed.
- **Download with the shell** - `curl`/`wget` through the KernelSU bridge, so GitHub's CORS rules
  never apply and big zips do not have to fit in the WebView's memory.
- **Install to the boot slot** - the zip is handed to AnyKernel3, which does the slot work.
- **History** - what was downloaded, what was installed, and the log each install produced.
- **15 languages**, fixed 412 px layout, and every asset local: no CDN, no web fonts, no network
  requests beyond `github.com` and the objects it serves.

## The shape of it

```
KernelSU manager ──▶ module/webroot/index.html   (the built WebUI, one file)
                        │
     github.com ───────▶│  releases + CI runs
                        │        │
                        │        ▼
                        │  cache/releases/<owner__repo>.json   one file per repo,
                        │  cache/runs/<owner__repo>.json       gzip above 1 MiB
                        │
                        ▼
              shell curl ──▶ downloads/<owner__repo>/<releases|ci>/<tag|run>/<file>
                        │
                        ▼
                 AnyKernel3 ──▶ your boot slot
```

<!--
Screenshots: drop 2-3 PNGs into webui/assets/ and reference them here, e.g.
<p align="center"><img src="webui/assets/screenshot-releases.png" width="300" alt="Releases"></p>
-->

## Requirements

| | |
|---|---|
| Root | KernelSU, KernelSU-Next, or a fork that provides the WebUI bridge (`window.ksu.exec`) |
| Architecture | arm64 |
| Network | only to reach `github.com` / `api.github.com` |
| GitHub token | optional - needed for private repositories, and lifts the 60-requests/hour anonymous limit |

## Install

1. Take a zip from one of these:
   - **`AK3-Sync-v<version>-<version-code>.zip`** - from
     [Releases](https://github.com/fatalcoder524/AK3-Sync/releases) (built on a `v*` tag)
   - **`AK3-Sync-<sha>.zip`** - the artifact of any green Actions run, built from that commit
2. Flash it in your KernelSU manager and reboot.
3. Open **AK3-Sync** from the manager's module page - the WebUI is part of the module.

Both zips are the same thing: the module plus the built WebUI at `webroot/index.html`. The WebUI
itself is a single self-contained `index.html`, so a new build is that one file and nothing else.

## Using it

1. **Settings → Followed repositories** - the defaults are the `WildKernels/*` repositories; add any
   `owner/repo` you need, or paste a full GitHub URL.
2. **Tap refresh** - each repository is fetched once, cached, and written to its own file. Later
   launches read the cache instead of GitHub.
3. **Filter** - all files, AnyKernel3 zips, APKs, or modules; per repository or across all of them.
4. **Tap a release** to see its files; tap a file to download it, then install it from the download
   sheet - it offers *Install* or *Reinstall* depending on what the history already knows about that
   file.
5. **History** keeps the result of each install, plus the log it produced.

### Private repositories

Add a personal access token in **Settings → GitHub API key**. A classic token needs the `repo`
checkbox; artifacts in a *private* repository's CI also need **Actions: read**. The token is stored
on the device under `/data/adb/ak3-sync/secrets/` and is only ever sent to `api.github.com`.

## Where things live

Everything the app writes is under `/data/adb/ak3-sync/`:

```
config.json                              repositories, settings
history.json                             downloads and install records
cache/releases/<owner__repo>.json        one file per repository
cache/runs/<owner__repo>.json            one file per repository
downloads/<owner__repo>/releases/<tag>/<file>
downloads/<owner__repo>/ci/<run-sha>/<file>
flash/logs/<stamp>/                      install logs
```

Cache files above 1 MiB are stored as a gzip envelope, so a large repository does not cost its full
size on every read. Exports go to `/sdcard/Download/AK3-Sync/<YYYYMMDD_HHMMSS>/`.

Downloads are verified against the `sha256` GitHub reports when one is available; when GitHub does
not report a digest the file is kept and the app says so rather than claiming a match.

## Repository layout

```
module/          the KernelSU module - customize.sh, module.prop, webroot/index.html
webui/           the WebUI source (Vite + React + TypeScript)
  src/           application, components, data layer, i18n
  tools/         build-input generators (localized strings, local fonts)
  assets/        icon and banner
.github/         workflows: build.yml (artifact per push), release.yml (bump + release), publish.yml (manifest)
```

## Releasing

Pushing publishes nothing. Every commit to any branch builds the module and uploads
**`AK3-Sync-<sha>.zip`** as a workflow artifact, kept 90 days (`build.yml`) so a branch can be
tested before it is merged. It is uploaded with
`archive: false`, so the artifact *is* the flashable zip - no zip inside a zip.

**`versionCode` is the commit count.** The pack step of `build.yml` runs `git rev-list --count HEAD`
and writes `versionCode=<commits>` into the *copy* of `module.prop` that goes inside the zip. Every
commit gets its own higher code, and **nothing is committed back to the repository** -
`module/module.prop` in the working tree is never modified.

`version=` is always bare `X.Y.Z` - digits only, no `v` prefix, no `-sha` or `+build` suffix. Every
build carries the same version until a release bumps it; the commit is named by `versionCode`, and
the artifact name carries the short sha.

> The one way this breaks: a shallow clone reports 1 commit, so every build would ship the same
> `versionCode` and managers would stop offering updates. The pack step refuses to run on a shallow
> clone, and the checkout uses `fetch-depth: 0`.

To publish, open **Actions → Release → Run workflow**:

| Input | What it does |
|---|---|
| **bump** | `patch`, `minor`, `major`, applied to the **last release tag** (ignored for the first release, which publishes the artifact's own version) |
| **branch** | where the build came from |
| **run_id** | which Build run to publish; empty = the latest green build on that branch |
| **draft / prerelease** | publish state of the GitHub Release |

`release.yml` downloads that run's artifact, keeps its `versionCode` (it belongs to the commit), sets
`version` to the bumped `X.Y.Z`, repacks it as **`AK3-Sync-v<version>-<versionCode>.zip`**, tags
`v<version>` at the built commit and publishes the release. Only the tag and the file name carry a
`v` - `module.prop` never does. **It rebuilds nothing and commits
nothing** - the published zip is the one CI built, from the commit you picked.

Two guards worth knowing:

- The bump is applied to the **highest existing release tag** - drafts and pre-releases included -
  not to `module.prop`, so cutting two releases from the same base cannot produce the same version
  twice. The first release is never bumped - with no
  previous tag there is nothing to bump from, and it publishes the version the artifact carries.
- `versionCode` is **always taken from the artifact** and never recomputed at release time. A build
  whose code is not above the latest release's is **refused**: root managers compare that number to
  decide whether an update exists, so publishing an older artifact would be silently ignored by every
  device.

### Update manifest

**`publish.yml`** owns the **`manifest`** branch - not `release.yml`. It runs when a release is
**published** (`release: published`) and never for a draft. The branch is created as an orphan the
first time, so it holds the manifest and nothing else: `update.json` and `CHANGELOG.md`.

| `update.json` field | value |
|---|---|
| `version` | the release's `X.Y.Z` |
| `versionCode` | the commit count, read from the release asset name |
| `zipUrl` | `.../releases/latest/download/AK3-Sync-v<version>-<versionCode>.zip`, or tag-pinned for a pre-release - `/releases/latest` ignores pre-releases |
| `changelog` | `.../raw/.../manifest/CHANGELOG.md` |

`CHANGELOG.md` is built from the **release body** - the notes on the release page, which the Release
workflow has GitHub generate - newest entry first with every earlier entry kept. Re-running Publish
for a tag that is already recorded replaces that entry rather than duplicating it.

One wrinkle it works around: a release created with `GITHUB_TOKEN` does **not** fire
`release: published`, because GitHub suppresses events raised by that token. So `release.yml`
dispatches `publish.yml` itself when it publishes directly, and dispatches nothing when it creates a
draft - publishing that draft in the UI fires the real event.

The build stamps `version` and `versionCode` into the copy of `module.prop` inside the zip, and
fails if `updateJson=` or `webuiIcon=` is missing there - `module.prop` owns those two, so a build can
never ship without an update URL. `icon.png` and `banner.png` are copied from `webui/assets/` to the
module root, which is where `webuiIcon` and `banner` point; the manager resolves both relative to the
module root.

## Build from source## Build from source

```bash
cd webui
npm ci
npm run dev      # http://localhost:5173
npm run build    # -> webui/dist/index.html, JS + CSS inlined
```

`npm run build` produces the single file the module ships. Packing it with `module/` into the
flashable zip - and stamping `versionCode` from the commit count - happens in CI only, in the pack
step of `build.yml`. Two helper scripts in `webui/tools/`
regenerate checked-in build inputs:

```bash
node tools/pack-locales.mjs   # after editing src/i18n/locales/*.ts
node tools/fetch-fonts.mjs    # after changing the local font set
```

### Project layout (`webui/src`)

```
App.tsx                 application shell, refresh loop, back handling
components/             releases, CI, history, settings, sheets, modals
data/
  github.ts             GitHub REST mapping
  storage.ts            file store, per-repo cache, compression, stats
  releaseCache.ts       the trimmed on-disk shape of the release cache
  downloads.ts          shell downloads, verification, sidecars
  flashAk3.ts           handing a zip to AnyKernel3
  externalLinks.ts      opening a link in the phone's browser
i18n/locales/           15 languages, packed into tools/generated/locales.json
```

## Principles

- **Local assets only.** The UI renders identically with the network unplugged; there is no
  telemetry and no remote font or script.
- **Failures name a cause and the fix.** "Failed" on its own is treated as a bug in the message.
- **The cache is data, not a screenshot of the UI.** Labels, URLs and counts are derived on load,
  which is why "3 weeks ago" is right every launch instead of frozen at fetch time.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "Requires KernelSU WebView", or downloads do nothing | No `window.ksu.exec` - the page is open in a normal browser. Open the WebUI from the KernelSU manager instead. |
| Blocked by CORS when downloading | The storage backend is OPFS/localStorage. Switch **Settings → Storage & cache** to the KernelSU backend, which downloads via the shell. |
| 403 "rate limit reached" | Anonymous GitHub allows 60 requests/hour. Add a token in Settings. |
| A repository is missing or empty after a refresh | Check the owner/repo spelling, and that the token can see it if it is private. Tap refresh to retry - the error under the repository names the cause. |

## Contributing

Issues and pull requests are welcome - [open an issue](https://github.com/fatalcoder524/AK3-Sync/issues/new/choose) with what you
expected, what happened, and the version from **About**. A log captured while the problem is on
screen is worth more than a paragraph of description.

## Credits

- [KernelSU](https://github.com/tiann/KernelSU) and
  [KernelSU-Next](https://github.com/KernelSU-Next/KernelSU-Next) - the manager and the WebUI bridge
- [AnyKernel3](https://github.com/osm0sis/AnyKernel3) - the flashing framework the zips are built on
- [WildKernels](https://github.com/WildKernels) and every maintainer whose builds this browses

## License

[GPL-3.0](LICENSE) © [fatalcoder524](https://github.com/fatalcoder524)
