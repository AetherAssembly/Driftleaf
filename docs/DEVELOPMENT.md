# Development Guide

Everything you need to build, test, and package Driftleaf locally.

## Table of Contents

- [Prerequisites](#prerequisites)
- [Local Development](#local-development)
- [Building Packages](#building-packages)
- [Android](#android)
- [Platform-Specific Requirements](#platform-specific-requirements)
- [Troubleshooting](#troubleshooting)

---

## Prerequisites

### Base Requirements

| Tool | Version | Required For |
| ---- | ------- | ------------ |
| Node.js | v24.22.1 | Frontend build tools and Node-based reference/test scripts; not needed by installed apps |
| npm | v8+ | All builds |
| Rust toolchain (`cargo`, `rustc`) | stable | Building/running the Tauri shell and storage backend |
| WebKitGTK + GTK3 dev packages (Linux) | — | `webkit2gtk-4.1`, `javascriptcoregtk-4.1`, `gtk+-3.0` and their `-devel`/`-dev` packages, by whatever name your distro uses |

### Important Notice

> Installing build tools, package manager dependencies, or third-party packages can modify your system, add services, change package versions, and in some cases break software already installed on your machine. Only install packages you understand and trust, and use the commands in this guide at your own risk.
>
> AetherAssembly and its contributors are not responsible for any system breakage, dependency conflicts, data loss, or other issues caused by following these instructions or installing packages from external sources.

### Platform-Specific Build Tools

#### **Arch Linux**

```bash
sudo pacman -S --needed webkit2gtk-4.1 gtk3 libappindicator-gtk3 libgcc librsvg rust nodejs npm
```

#### **Debian/Ubuntu**

```bash
sudo apt-get install libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf build-essential libgcc-s1
```

#### **Fedora/RHEL/CentOS**

```bash
sudo dnf install webkit2gtk4.1-devel gtk3-devel libappindicator-gtk3-devel librsvg2-devel rpm-build libgcc
```

#### **openSUSE**

```bash
sudo zypper install webkit2gtk3-devel gtk3-devel libappindicator3-devel librsvg-devel libgcc
```

Install Rust itself from [rustup.rs](https://rustup.rs/) on any platform, including Windows and macOS.

> **AppImage Exception:** Most Linux dependencies are bundled inside the AppImage. However, FUSE3 may be required at runtime on some distributions (`sudo apt install libfuse2` for legacy support).

---

## Local Development

### Initial Setup for Linux

```sh
# GitHub Packages auth (one-time setup)
echo "//npm.pkg.github.com/:_authToken=<your-token>" >> ~/.npmrc

# Install dependencies
npm install

# Launch the Tauri shell in dev mode
npx tauri dev
```

### Initial Setup for Windows

### 1. Open your User Folder

1. Press **`Windows Key + R`** to open the Run dialog.
2. Type `%userprofile%` and press **Enter**.
   *(This opens your user folder, like `C:\Users\YourName`)*.

### 2. Create the `.npmrc` file

1. Inside that folder, right-click and select **New > Text Document**.
2. Name the file exactly: **`.npmrc`**
3. **Important:** Windows might add `.txt` to the end. You need to make sure the final name is `.npmrc`, not `.npmrc.txt`.
   * If you can't see file extensions: In File Explorer, click **View** at the top, and check the box for **File name extensions**. Then rename the file to remove the `.txt`.
   * Alternatively, when saving, select "All Files" as the file type and name it `.npmrc`.

   <details>
   <summary>Show example</summary>

   ![Windows .npmrc example](./screenshots/npmrc-example.png)

   </details>

### 3. Add the content

1. Right-click the newly created `.npmrc` file and choose **Open with > Notepad**.
2. Paste the following line inside:

   ```text
   //npm.pkg.github.com/:_authToken=YOUR_TOKEN
   ```

3. Replace `YOUR_TOKEN` with your actual GitHub Personal Access Token (PAT).
   *(Make sure the token has the `read:packages` scope enabled, as the image notes).*
4. **Save** the file and close Notepad.

> In-Depth `aether-packages` installation notes are available in the [repo](https://github.com/AetherAssembly/aether-packages) and on the [wiki](https://wiki.aetherassembly.org/aether-packages/).

### 4. Verify and use

1. Open a new **PowerShell** or **CMD** window.
2. Run `npm install` again. It should now use the token in that file to authenticate with GitHub Packages.

**⚠️ Note: Never commit this `.npmrc` file to a public Git repository, as it contains your secret token!**

### Building without a GitHub token

The token is only needed for `@aetherAssembly/ui`.

**Its source is public, so you can build that one package yourself instead.**

### From the Driftleaf folder, on Linux or macOS

```sh
# The UI library's source, at the version package-lock.json names
git clone --depth 1 --branch v1.0.5 https://github.com/AetherAssembly/aether-packages ../aether-packages

# Install everything else from the public npm registry
npm pkg delete "dependencies.@aetherAssembly/ui"
npm install

# Build the UI library and put it where npm would have
ln -s "$PWD/node_modules" ../aether-packages/node_modules
npx tsc -p ../aether-packages/packages/ui/tsconfig.json
mkdir -p node_modules/@aetherAssembly
cp -r ../aether-packages/packages/ui node_modules/@aetherAssembly/ui

# Undo the temporary change to the dependency list
git restore package.json package-lock.json
```

`git restore` also discards any other uncommitted edits to those two files. A later
`npm install` or `npm ci` asks for the token again, so repeat these steps when
dependencies change.

### Common Commands

| Command | Description |
| ------- | ----------- |
| `npx tauri dev` | Launch the full app (Rust shell and in-process Rust storage backend) |
| `npm run dev` | Launch just the renderer's dev server (for quick UI iteration; no backend) |
| `npm run build` | Typecheck + build the renderer bundle (no packaging) |
| `npm run lint` | Run ESLint checks |
| `npm run typecheck` | Run TypeScript compiler without emitting |
| `npm test` | Run Node reference-service, storage, and compatibility regression scripts |
| `cargo test --manifest-path crates/driftleaf-core/Cargo.toml` | Test the Rust storage backend |
| `cargo test --manifest-path src-tauri/Cargo.toml` | Test the Tauri host and its Rust integration |
| `npm run test:rust-compat` | Run cross-language storage-format and behavior compatibility tests |
| `node scripts/tests/data-loss.js` | Run vault, database, and recovery integration tests |

### Running the UI in a browser

`npm run dev:web` starts the renderer against the Node reference backend with no Tauri
shell, and prints a URL to open in any browser. Native dialogs are replaced by fixed paths
inside a temporary directory that is deleted on exit, and extensions and updates are
stubbed. This harness is for browser-only UI work; it does not exercise the production Rust
backend. Never point it at a real branch. See the comment at the top of
[scripts/dev/web-harness.mjs](../scripts/dev/web-harness.mjs).

`npm run test:ui` drives that same setup in headless Firefox from "create a branch" through
writing, attaching, deleting, and restoring, then checks that the live preview formats
math inside bold text and folder-qualified links. It fails if any step misbehaves. It also
writes the product screenshots used by the README and website to `docs/screenshots/`
(pass another directory as an argument to leave those untouched). It needs Firefox on
`PATH`, or `FIREFOX=/path/to/firefox`. Because it renders with Firefox's engine rather
than the WebKit/WebView2 engine a release build uses, it complements a click-through of a
packaged build; it does not replace one.

### Debugging the Node Reference Search

```sh
node --experimental-strip-types --loader ./scripts/tests/typescript-loader.mjs scripts/perf/search-benchmark.mjs
```

This prints `[search]` timings from the Node reference implementation, using generated
branches of several sizes. It does not instrument the Rust backend used by the desktop
app, and setting `DEBUG_SEARCH` for `npx tauri dev` or `npm run dev:web` prints nothing.

---

## Building Packages

```sh
npm run package:tauri                        # this platform's native targets (deb+rpm on Linux)
npm run package:tauri -- --bundles appimage   # Linux: AppImage only
npm run package:tauri -- --bundles dmg        # macOS: dmg
npm run package:tauri -- --bundles nsis       # Windows: installer
```

Artifacts land under `src-tauri/target/release/bundle/<format>/`. The app's identity for
these release builds comes from `src-tauri/tauri.release.conf.json` (merged over the base
`src-tauri/tauri.conf.json`). The bundle contains the Tauri app and its Rust backend; it
does not contain a Node runtime or sidecar. Node is only needed on the build/test machine.

For a local-only unsigned package without that key, append
`--config '{"bundle":{"createUpdaterArtifacts":false}}'` to the build command.
See [docs/UPDATES.md](UPDATES.md) for updater status.

### Versioning during development

```sh
node scripts/tauri/version.mjs <version>   # any version above the current one, e.g. 0.9.3
```

Syncs `package.json`/`package-lock.json`/`src-tauri/tauri.conf.json`/`Cargo.toml`/
`Cargo.lock`/the RPM spec to one version number, without invoking `npm version` or
creating a commit or tag — useful for rolling development checkpoints between releases.
Add the checkpoint's changes to `[Unreleased]` in `CHANGELOG.md` and the RPM spec's own
changelog. The tag-triggered `release.yml` workflow uses the same script (with
`--allow-same`) to set the real release version before packaging.

The script does **not** touch the Arch packages in `docs/packaging/aur/`. Each has its own
folder holding a `PKGBUILD` and `.SRCINFO`:

| Folder | What it does | Update it |
| ------ | ------------ | --------- |
| `driftleaf-bin/` | Installs the published `.deb` | After the release's assets exist |
| `driftleaf/` | Compiles the release tag on the user's machine | After the tag is pushed |

In each folder, set `pkgver`, reset `pkgrel` to 1, then run `updpkgsums` (from
`pacman-contrib`) and `makepkg --printsrcinfo > .SRCINFO`. In `driftleaf/`, `_uiver` must
match the `@aetherAssembly/ui` version in `package-lock.json`; the build stops with a
message if it does not.
Name GCC's runtime library as `libgcc`, not `gcc-libs`, which
[Arch is removing](https://archlinux.org/news/gcc-libs-to-be-replaced-by-libgcc-libstdc-etc-by-next-gcc-release/).

### Updating dependencies

npm has one lockfile. Cargo has two, because `src-tauri` and `crates/driftleaf-core` are
separate projects, so update both:

```sh
npm update
cargo update --manifest-path src-tauri/Cargo.toml
cargo update --manifest-path crates/driftleaf-core/Cargo.toml
```

These stay within the version ranges in `package.json` and `Cargo.toml`. Add
`--dry-run --verbose` to a `cargo update` to preview it and list the crates it holds back.
For a breaking upgrade, change the version in the manifest yourself, one package at a time.
Avoid `npm audit fix --force`, which can downgrade a package to clear a warning.

Keep `tauri` and the `@tauri-apps/api` and `@tauri-apps/cli` packages on the same minor
version, and each Tauri plugin in step with its npm package. Afterwards, run
`npm run lint`, `npm test`, `npm run test:rust-compat`, and
`cargo test --manifest-path src-tauri/Cargo.toml`.

### Adding a backend command

A command the renderer calls must exist in three places: the Rust handler in
`crates/driftleaf-core/src/service.rs`, the bridge entry in
`src/tauri-bridge/index.ts`, and the method name in **both**
`src-tauri/public-methods.json` and `sidecar/public-methods.json` (the two lists
must be identical). Anything missing from the lists is rejected at runtime. The
Node reference service (`src/main/service.ts`) should gain the same method so the
web harness and interop tests keep working. `npm test` checks that every bridge
call is allowlisted, that the lists agree, and that each entry has a Rust handler.

### Continuous integration and releases

`ci.yml` runs lint, `npm test`, `npm run test:rust-compat`, and a build on every
supported platform, plus the desktop shell's Rust tests on Linux; it runs for pull
requests and for pushes to `main` and `development`, and a newer push cancels an
older run on the same branch. `security-audit.yml` runs `npm audit` and `cargo
audit` on a schedule and for pull requests. Dependabot proposes updates for npm,
both Cargo crates, and GitHub Actions. Workflow actions are pinned to commit SHAs
with the version in a trailing comment; Dependabot keeps the pins current.

`release.yml` runs lint, typecheck, `npm test`, and `npm run test:rust-compat`
first and creates nothing unless they pass. Each job has only the permissions it
needs, and the release is published only after every platform has built. To release,
push a `vX.Y.Z` (or `vX.Y.Z-beta.N`) tag, or start the workflow by hand and enter
the tag.

On Linux, if a built app's window opens but stays blank (GBM/DMA-BUF buffer allocation
failures in the terminal output — a known WebKitGTK compositing gap with some GPU drivers,
most documented with NVIDIA's proprietary driver), set these before launching:

```sh
WEBKIT_DISABLE_COMPOSITING_MODE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1 LIBGL_ALWAYS_SOFTWARE=1 npx tauri dev
```

These variables allowed native Wayland rendering on a tested CachyOS/NVIDIA system without
forcing X11. They are a workaround to test on affected hardware, not a default for every
Linux system.

---

## Android

The Android app is the same Tauri shell and Rust core, built as a library
(`src-tauri/src/lib.rs`; `main.rs` is only the desktop entry point). The Android
project is `src-tauri/gen/android`. Tauri generated it, but it holds Driftleaf's own
Kotlin code, so it is committed:

| File | What it does |
| ---- | ------------ |
| `MainActivity.kt` | Edge-to-edge insets, the back button, pause/resume, the screenshot guard, quick capture and shared text |
| `FilesPlugin.kt` | Copies picked files into the cache and finished exports out to where the user chose (Android pickers return `content://` URIs, not paths) |
| `ExtensionHost.kt` | Runs each extension on a screen of its own, in a WebView with no Tauri bridge and no network |

The renderer's side is `src/renderer/lib/android.ts`; the Rust side is
`src-tauri/src/android_files.rs` and the `cfg(mobile)` branches in `lib.rs` and
`extensions.rs`. Branches live under `branches/` in the app's private storage
(`crates/driftleaf-core/src/branch_archive.rs`).

### Requirements

- Android SDK with platform 37 and build-tools 36, an NDK, and JDK 17 or newer (21
  is tested). Android Studio installs all of these, or use the command-line tools.
- Rust targets: `rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android i686-linux-android`
- Environment: `ANDROID_HOME` (the SDK), `NDK_HOME` (the NDK inside it), and
  `JAVA_HOME` in the shell that runs the `npm run` commands. Android Studio does
  not need them: when its build runs the Rust step, the Gradle task
  (`buildSrc/.../BuildTask.kt`) finds the NDK from `NDK_HOME` or the SDK in
  `local.properties` and points Cargo at its compiler and linker.

### Running it

```sh
npm run android:dev              # builds, installs, and live-reloads on a running emulator or a USB-connected phone
npm run tauri android dev -- --open   # the same, opening the project in Android Studio
```

If the command finishes building but never installs on an emulator, the emulator was
started with `-no-boot-anim`: before installing, the Tauri CLI waits for the boot
animation to report that it stopped, which then never happens. Start emulators from
Android Studio's Device Manager, or without that flag. Phones are not affected.

When running from Android Studio, keep `npm run android:dev` running (Studio's build
asks it for the build options) and pick the build variant for the device:
`x86_64Debug` for an emulator, `arm64Debug` for a phone.

The web inspector in Chrome (`chrome://inspect`) attaches to debug builds. Debug
builds block screenshots like release builds do; turn on **Settings → Branch → Allow
screenshots** to capture the screen.

### Release builds

```sh
npm run android:build            # release APK for arm64, armv7 and x86_64
```

The APK is in `src-tauri/gen/android/app/build/outputs/apk/universal/release/`. It is
signed if a keystore is configured, by environment variables
(`DRIFTLEAF_KEYSTORE_FILE`, `DRIFTLEAF_KEYSTORE_PASSWORD`, `DRIFTLEAF_KEY_ALIAS`,
`DRIFTLEAF_KEY_PASSWORD`) or by a properties file outside the repository named by
`DRIFTLEAF_KEYSTORE_PROPERTIES` (keys `storeFile`, `storePassword`, `keyAlias`,
`keyPassword`). Never commit a keystore. The release workflow builds and uploads the
APK when the `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD` secrets exist.

`DRIFTLEAF_DISTRIBUTION=fdroid` or `=play` at build time turns off the app's own
release check, since those stores handle updates. The GitHub APK (`github`, the
default) tells the user about new releases with a link. The F-Droid listing text is in
`fastlane/metadata/android/en-US`.

---

## Platform-Specific Requirements

### Runtime Dependencies (Declared in Package Metadata)

The first three are added to the `.deb` and `.rpm` dependency lists automatically. The GCC
runtime is already present on almost every system, but the Arch package lists it:

| Component | Debian/Ubuntu | Fedora/RPM | Arch |
| --------- | ------------- | ---------- | ---- |
| WebKitGTK | `libwebkit2gtk-4.1-0` | `webkit2gtk4.1` | `webkit2gtk-4.1` |
| GTK3 | `libgtk-3-0` | `gtk3` | `gtk3` |
| App Indicators | `libappindicator3-1` | `libappindicator-gtk3` | `libappindicator-gtk3` |
| GCC runtime | `libgcc-s1` | `libgcc` | `libgcc` |

> **AppImage Exception:** Most dependencies are bundled inside the AppImage. However, FUSE3 may be required at runtime on some distributions (`sudo apt install libfuse2` for legacy support).

---

## Troubleshooting

### Common Issues

#### **"Permission denied" on AppImage**

```bash
chmod +x "Driftleaf_*.AppImage"
"./Driftleaf_<version>_amd64.AppImage"
```

#### **`failed to run linuxdeploy` while building an AppImage**

If the log reports that the release binary was built before this error, Rust
compilation succeeded but AppImage bundling failed. A verbose build may reveal
the cause, such as `Could not find dependency: libjxl.so.0.12` when WebKitGTK
expects that ABI but the system only has a newer `libjxl.so.0.13`. Point
`LD_LIBRARY_PATH` at a directory containing compatible libraries (including
`libjxl.so.0.12` and `libjxl_cms.so.0.12`):

```sh
LD_LIBRARY_PATH=/path/to/compatible-libraries npm run package:tauri -- --bundles appimage --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

The config override is only for local unsigned packages without the updater
signing key; omit it for release builds. Do not symlink a newer incompatible
SONAME to the missing version. If the error names a different dependency, use a
compatible build of that dependency instead.

You can download the proper binaries for libjxl from your Distro's Package Archive, or from the [libjxl repo](https://github.com/libjxl/libjxl)

#### **Window opens but stays blank on Linux**

See the WebKitGTK compositing workaround above.

---

## Contributing

1. Fork the repo
2. Create a feature branch (`git checkout -b feature/amazing`)
3. Commit your changes (`git commit -am 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing`)
5. Open a Pull Request

See [Contributing](../.github/CONTRIBUTING.md) for full guidelines.

---

## Resources

- [Tauri Docs](https://v2.tauri.app/)
- [React Docs](https://react.dev/)
- [Vite Docs](https://vitejs.dev/)
- [TypeScript Handbook](https://www.typescriptlang.org/docs/)
