# Releasing

ultragecko is distributed through GitHub Releases: a Linux AppImage, a Debian/Ubuntu `.deb`
and a Windows NSIS installer, all x86-64, plus `SHA256SUMS`. No macOS. Every release is
marked as a pre-release ("early") for now. Users install as described in the README
(Install); the game tells them about newer releases (`docs/guide.md`, Updating).

## What a package contains

Built by electron-builder from `shell/electron-builder.yml` (`scripts/package-app.mts` runs it):

- the Electron shell (`shell/dist/*.js`, `shell/assets/`) in `resources/app.asar`;
- `resources/ultragecko[.exe]`: the server, built with `cargo build --profile dist`
  (stripped). It embeds the game UI (`web/app/dist`) and the phone page (`web/mic/dist`), so
  it must be built after them (`package-app.mts` refuses a server older than the web builds).
  `shell/src/server.ts` finds it through `process.resourcesPath` when `app.isPackaged`;
- `resources/LICENSE.txt` (GPL-3.0-or-later) and `resources/THIRD-PARTY-NOTICES.md`, the
  output of `node scripts/third-party-notices.mts --full` (every bundled crate and web package
  with its licence texts); Electron's own `LICENSE.electron.txt` and `LICENSES.chromium.html`
  sit next to the executable. The `.deb` also has the GPL as
  `/usr/share/doc/ultragecko/copyright`;
- Linux: icons in every size from `shell/assets/icon-<size>.png` (hand-hinted small sizes, made
  by `scripts/build-icon.mts`), a desktop entry (Categories `Game;AudioVideo;`). The `.deb`
  installs to `/opt/ultragecko`, links `/usr/bin/ultragecko`, and on systems with AppArmor 4
  (Ubuntu 24.04+) installs an AppArmor profile that allows the Chromium sandbox its user
  namespaces (electron-builder's maintainer scripts);
- Windows: `shell/assets/icon.ico`; a per-user NSIS installer (no administrator rights,
  folder can be changed, Start menu and desktop shortcuts; uninstalling keeps user data).

App id `io.github.maximilian_walz.ultragecko`, product and executable name `ultragecko`.
The game updates itself (Windows, AppImage) or links to the releases page (`.deb`); see
`docs/game-ui.md`. For that every release needs `latest.yml` and `latest-linux.yml`, which
electron-builder writes next to the packages and the workflow attaches. **Never rename or
replace a file of a published release**: the names and checksums are in those two files.

## Version number

One source of truth: `[workspace.package] version` in `Cargo.toml`. `pnpm bump X.Y.Z`
(`scripts/version.mts`) writes it there and copies it into every `package.json` of the
workspace (the shell's becomes the app version: file names, `app.getVersion()`, the update
check) and into `Cargo.lock`. `pnpm bump` without a version checks that all copies agree;
the release workflow fails if they do not or if the tag is not `v` + that version.

## Cutting a release

1. On `main`, with everything committed and the full local checks green (`CONTRIBUTING.md`:
   Tests; at least `cargo test --workspace`, `pnpm typecheck`, `pnpm test`, `pnpm e2e`,
   `pnpm library-e2e`, `pnpm queue-e2e`, `pnpm join-e2e`, `pnpm party-e2e`):

   ```sh
   pnpm bump 0.2.0
   git commit -am "Release 0.2.0"
   git tag v0.2.0
   git push origin main v0.2.0
   ```

2. The tag starts `.github/workflows/release.yml` (Actions tab). It runs only for `v*` tags
   and when started by hand, never on push or pull request. Per OS (ubuntu-22.04,
   windows-2022) it runs the Rust tests, the typecheck and the unit tests, then builds and
   packages; a last job puts the files, the update information and `SHA256SUMS` into a **draft pre-release** named
   "ultragecko 0.2.0". Roughly 15–25 minutes with warm caches.
   Started by hand (Actions → release → Run workflow) on a branch, it only builds: the
   packages are attached to the run as artifacts for 14 days. Started by hand on a tag that
   has no release yet, it also creates the draft.
3. Test the draft's files (download them from the draft release page), see the checklist
   below.
4. Edit the draft: write the release notes (what changed, known problems), keep
   "Set as a pre-release" ticked, and **Publish release**. Only then can users and the
   update check see it (drafts are invisible to the public API).

A broken release: delete the draft (or the published release) and the tag
(`git push --delete origin v0.2.0`), fix, and release the next patch version. Do not move a
published tag: users may have the old files, and the checksums would no longer match.

### Test checklist

Linux (any machine with a display):

```sh
sha256sum -c SHA256SUMS --ignore-missing
chmod +x ultragecko-0.2.0-x86_64.AppImage
pnpm --dir shell package-check -- --app ~/Downloads/ultragecko-0.2.0-x86_64.AppImage
node shell/e2e/smoke.mts --app ~/Downloads/ultragecko-0.2.0-x86_64.AppImage   # optional, ~3 min
```

`package-check` (from a checkout; uses the demo library and a throwaway data directory):
songs listed and the start time, the bundled server, the version, the phone page on HTTPS,
a song starts, a clean quit without leftover processes, nothing written next to the file.
Then by hand:

- [ ] Start the AppImage by double-click from a file manager, with your real song folder
      (your normal data directory is used, so this is also the upgrade test).
- [ ] A phone joins through the QR code (certificate warning once), sings, and queues a song.
- [ ] `.deb` on a Debian/Ubuntu machine or VM: `sudo apt install ./ultragecko_0.2.0_amd64.deb`,
      start from the application menu (icon, name), `sudo apt remove ultragecko`. Before
      installing, `dpkg-deb -c` and (if installed) `lintian` show its contents and problems.
- [ ] On Ubuntu 24.04 or later (unprivileged user namespaces restricted by AppArmor): the
      `.deb` starts; note whether the AppImage starts (see "Linux sandbox" below).
- [ ] `shell/e2e/update-e2e.mts` (before tagging; the file says how to build its two AppImages).
- [ ] Right after publishing: an older AppImage downloads the new version and has it after
      quitting. From then on everybody gets it: a release that cannot start can no longer
      update itself either, so start the draft's files before publishing.

Windows (a real Windows 10/11 x64 machine or VM):

- [ ] Run the installer: SmartScreen warning → More info → Run anyway; installs without an
      administrator prompt; Start menu entry and icon.
- [ ] First start: Windows Firewall asks about network access → allow on private networks;
      no console window appears next to the game.
- [ ] Choose a song folder (native dialog), songs listed, a song plays with video.
- [ ] A phone joins over Wi-Fi (port 8443) and sings.
- [ ] Quit: the game and `ultragecko.exe` (Task Manager) are gone within a few seconds.
- [ ] Data in `%APPDATA%\ultragecko` (settings, certs), `%APPDATA%\ultragecko\electron`
      (profile) and `%LOCALAPPDATA%\ultragecko` (index, covers); nothing in the install folder.
- [ ] Update: with the previous version installed, the note says "Restart to update" a while
      after publishing; restarting installs without questions and starts the new version.
- [ ] Uninstall via Settings → Apps; data folders are kept.
- [ ] Optional: `node shell/e2e/package-check.mts --app "%LOCALAPPDATA%\Programs\ultragecko\ultragecko.exe"`
      from a checkout with `pnpm install` (the process checks are skipped on Windows).

## Building packages locally

```sh
pnpm dist          # all builds with the dist profile, licence texts, then the packages
```

Output in `shell/release/` (ignored by git): on Linux `ultragecko-<v>-x86_64.AppImage`,
`ultragecko_<v>_amd64.deb` and the unpacked app in `linux-unpacked/`; on Windows
`ultragecko-<v>-setup-x64.exe` and `win-unpacked/`. `node scripts/package-app.mts --linux
AppImage` (after the builds) packages only one target. electron-builder downloads Electron and
its packaging tools (AppImage runtime, fpm, NSIS) into its cache on first use.

A Linux package built on a new distribution needs that distribution's glibc for the server
(a build on Ubuntu 26.04 needs glibc 2.39); the release workflow builds on Ubuntu 22.04
(glibc 2.35) so the packages run on Debian 12, Ubuntu 22.04 and later. GitHub will retire the
ubuntu-22.04 runner image eventually; then move to the next one and say so in the README.

The AppImage uses electron-builder's newer static runtime (`toolsets.appimage: "1.0.3"`, a
beta toolset in electron-builder 26.18): it needs FUSE in the kernel but not `libfuse2`, which
Ubuntu 22.04 and later no longer install. With the legacy runtime (`"0.0.0"`) the AppImage
fails on such systems with "dlopen(): error loading libfuse.so.2" until the user installs
`libfuse2` (Ubuntu 24.04+: `libfuse2t64`). If the static runtime causes trouble, that is the
fallback, with a README note.

## Linux sandbox (Ubuntu 24.04 and later)

The game window runs Chromium's renderer sandbox (`sandbox: true`; the exception is the AppImage
below). On Linux that sandbox needs either a setuid `chrome-sandbox` helper or
unprivileged user namespaces. Ubuntu 24.04 and later restrict user namespaces to programs with
an AppArmor profile (`kernel.apparmor_restrict_unprivileged_userns=1`):

- `.deb`: works. Its post-install script installs `/etc/apparmor.d/ultragecko` (`userns,`
  for `/opt/ultragecko/ultragecko`), and makes `chrome-sandbox` setuid only where user
  namespaces are missing altogether.
- AppImage: has no AppArmor profile and cannot use a setuid helper (it runs from a `nosuid`
  FUSE mount). electron-builder's start script (`AppRun`) tries `unshare -Ur true` and adds
  `--no-sandbox` where that fails, so the game starts there, without the sandbox (seen on
  Ubuntu 26.04 with the restriction on). Flatpak instead of AppImage would bring one.

## Windows: what is tested

The workflow's Windows job passes: `cargo test --workspace`, `pnpm wasm`, the typecheck, the
unit tests, the web builds and `node scripts/*.mts` under Git Bash, and electron-builder
produces the NSIS installer. The installer and the game have been
used on Windows at a karaoke party (0.4.0, phones as microphones). Nobody has gone through
these points one by one yet:

- the NSIS installer: per-user install, shortcuts, icon (`assets/icon.ico` has 16–256 px),
  uninstall keeping `%APPDATA%\ultragecko`;
- the server is found as `resources\ultragecko.exe` and started without a console window
  (`windowsHide`); shutdown by closing its stdin (`--exit-on-stdin-close`; `kill()` is
  TerminateProcess on Windows and only the last resort);
- the Electron profile moved to `%APPDATA%\ultragecko\electron` (packaged Windows only);
- the firewall prompt for the HTTPS listener on 0.0.0.0:8443, phones over Wi-Fi; the shell
  itself briefly listens on 0.0.0.0:8443 to see whether the port is free (`portFree` in
  `shell/src/server.ts`), which may give a second prompt, for the game rather than the server
  (both executables are named `ultragecko.exe`);
- audio/video playback and microphones (WASAPI) in Electron on Windows (the codec spike was
  Linux only, `docs/spike-shell-playback.md`);
- `shell.openExternal` for the releases page;
- `package-check.mts` and the e2e suites with `--app` (the leftover-process check uses
  `pgrep` and is skipped on Windows).

## Signing (later)

Nothing is signed yet. With automatic updates this matters more: whoever can publish a release
here reaches every installed game (keep two-factor login on). Unsigned Windows installers trigger SmartScreen ("unknown
publisher", More info → Run anyway; README explains it); the Linux packages are verified by
`SHA256SUMS` from the release page only.

- **Windows code signing.** Options: an OV/EV code signing certificate (since 2023 the key
  must live on a hardware token or a cloud HSM, so it cannot simply be a secret file in CI),
  or Azure Trusted Signing (Microsoft's signing service, a monthly fee, works from GitHub
  Actions; electron-builder supports it as `win.azureSignOptions`). SignPath offers free
  signing for open-source projects. With a certificate in CI: add `win.signtoolOptions` (or
  `azureSignOptions`) to `electron-builder.yml`, pass the credentials as repository secrets
  to the Windows build step only (`CSC_LINK`/`CSC_KEY_PASSWORD`, or the Azure variables),
  remove `CSC_IDENTITY_AUTO_DISCOVERY: "false"`, and sign both the app executable and the
  installer (electron-builder does both). SmartScreen reputation still builds up over
  downloads, faster with EV.
- **Checksums signature.** Sign `SHA256SUMS` (GPG or minisign/signify, or Sigstore `cosign
  sign-blob` keyless from the workflow) and publish the public key in the README.
- **Build provenance.** `actions/attest-build-provenance` (commented out in the workflow)
  signs a SLSA provenance statement for every file with GitHub's Sigstore instance; users
  check a download with `gh attestation verify <file> --repo Maximilian-Walz/ultragecko`. It
  is free for public repositories and needs GitHub Enterprise Cloud for private ones, so it
  was left off while the repository was private. To enable it: uncomment the step and the `id-token: write` and `attestations: write` permissions of the
  `release` job, and document the verify command in the README.
- **Debian repository.** A signed APT repository (so `apt upgrade` updates the game) is
  more work than a `.deb` download; not planned.
