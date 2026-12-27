# Installing Driftleaf

Driftleaf releases are published on the [GitHub Releases page](https://github.com/AetherAssembly/Driftleaf/releases).
Stable releases are recommended for everyday use. Beta releases are available from the
same page for testing.

## Linux

### Debian, Ubuntu, and Raspberry Pi OS

#### Stable APT repository (recommended)

The signing-key fingerprint must be `32B72F22E77E21F510B31849A7B44812A39EEB9C`. Every AetherAssembly APT repository is signed with this same key. The repository supports **amd64** and **arm64**, including 64-bit Raspberry Pi OS; 32-bit armhf is not supported.

Only stable releases are published to APT. New stable releases may take up to 12 hours to appear. Beta releases are available directly from GitHub; there is no beta APT channel.

```sh
sudo apt update
sudo apt install ca-certificates curl gnupg
sudo install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://apt.aetherassembly.org/driftleaf/apt-repo-public.asc -o /tmp/aetherassembly-apt-public.asc
gpg --show-keys --with-fingerprint /tmp/aetherassembly-apt-public.asc

# Confirm the fingerprint below before continuing.
sudo install -m 0644 /tmp/aetherassembly-apt-public.asc /etc/apt/keyrings/aetherassembly.asc
echo "deb [arch=amd64,arm64 signed-by=/etc/apt/keyrings/aetherassembly.asc] https://apt.aetherassembly.org/driftleaf stable main" \
  | sudo tee /etc/apt/sources.list.d/driftleaf.list >/dev/null
rm /tmp/aetherassembly-apt-public.asc
sudo apt update
sudo apt install driftleaf
```

To update later:

```sh
sudo apt update
sudo apt install --only-upgrade driftleaf
```

#### Manual Debian package

Download the matching stable `.deb` from GitHub Releases, then install it with:

```sh
sudo apt install ./Driftleaf_<version>_amd64.deb
# For ARM64, use the asset ending in arm64.deb instead.
```

### Fedora, RHEL, CentOS Stream, Rocky Linux, and AlmaLinux

Enable the Driftleaf COPR repository:

```sh

sudo dnf copr enable aster1630/Driftleaf

# then install
sudo dnf install driftleaf

```

You can alternatively download the matching `.rpm` from the release page and install it:

```sh
sudo dnf install ./Driftleaf-<version>-1.x86_64.rpm
```

For ARM64 systems, use the asset ending in `aarch64.rpm`.

### openSUSE

With the Driftleaf OBS repository configured:

```sh

sudo zypper addrepo https://download.opensuse.org/repositories/home:aster1630/openSUSE_Tumbleweed/home:aster1630.repo

sudo zypper refresh

sudo zypper install driftleaf

```

### AppImage

Download the AppImage for your architecture from the release page. For x64, use the
asset ending in `amd64.AppImage`; for ARM64, use the one ending in your architecture's
AppImage suffix.

Make it executable and launch it:

```sh
chmod +x Driftleaf_<version>_amd64.AppImage
./Driftleaf_<version>_amd64.AppImage
```

### Arch Linux and derivatives

The installer script detects Arch Linux and installs `driftleaf-bin` with `yay` or `paru` when available:

```sh
curl -fsSL https://aetherassembly.org/install.sh | bash
```

You can also install `driftleaf-bin` directly from the AUR with either helper:

```sh
paru -S driftleaf-bin
# or: yay -S driftleaf-bin
```

`driftleaf-bin` installs the prebuilt release. To compile the same version on your own
machine instead, use the source package in this repository. It needs no GitHub token:

```sh
git clone --depth 1 https://github.com/AetherAssembly/Driftleaf
cd Driftleaf/docs/packaging/aur/driftleaf
makepkg -si
```

The two packages install the same files and replace each other. Compiling takes several
minutes and needs a few gigabytes of disk space. Both `PKGBUILD`s are maintained in
`docs/packaging/aur/`. The AppImage also works on Arch Linux if you'd rather not use
either.

### Verify a download

Release notes include a SHA256 checksum for each uploaded artifact. Verify a downloaded
file from its containing directory with:

```sh
sha256sum Driftleaf_<version>_amd64.AppImage
```

Compare the result with the checksum shown in the release notes.

## macOS

Download the DMG for your Mac from the release page, open it, and drag Driftleaf to
Applications. Use the asset ending in `aarch64.dmg` on Apple Silicon (M1 and later) and
the one ending in `x64.dmg` on Intel Macs; releases up to 0.7.2 have an Apple Silicon
build only. The app is unsigned and not notarized,
so macOS may block it from opening. In that case, removing its quarantine flag
allows it to open:

```sh
xattr -d com.apple.quarantine "/Applications/Driftleaf.app"
```

## Windows

Download the `-setup.exe` installer asset from the release page and run it.

Windows SmartScreen may warn because the application is not code-signed. If you trust the
download, select **More info**, then **Run anyway**.

## Android

The Android app is in testing, starting with release 0.9.2. The release asset ending in
`_android.apk` runs on Android 7.0 and newer, on ARM phones and tablets and on
x86_64 emulators.

1. Download the `.apk` on the phone, or copy it there.
2. Open it. Android asks you to allow installing apps from the browser or file
   manager you opened it with; allow it for that app only.
3. Some phones block apps from outside an app store. On Samsung phones, turn off
   **Settings → Security and privacy → Auto Blocker** while installing, then turn
   it back on.

The APK from GitHub tells you when a newer release exists, with a link; it does
not update itself. F-Droid and Google Play versions are planned; those stores
keep their versions up to date. To move branches to and from the phone, see
[SYNC.md](SYNC.md#is-there-a-mobile-app).

## Beta releases

Beta releases are marked as prereleases on GitHub. They contain in-progress changes and
are intended for evaluation before a stable release. Stable releases remain available at
the [latest release](https://github.com/AetherAssembly/Driftleaf/releases/latest).
