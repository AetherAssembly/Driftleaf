# This spec repackages prebuilt release binaries without their build sources.
# Automatic debuginfo/debugsource generation would produce an empty source list.
%global debug_package %{nil}

Name:           driftleaf
Version:        0.9.4
Release:        1%{?dist}
Summary:        A local-first encrypted notes, graph, and database app
License:        AGPL-3.0-or-later
URL:            https://github.com/AetherAssembly/Driftleaf

ExclusiveArch:  x86_64 aarch64
BuildRequires:  cpio
BuildRequires:  rpm
Requires:       hicolor-icon-theme

# Driftleaf's own release RPM (built by `tauri build`, not this spec) contains the
# self-contained Tauri application. This spec repackages it for OBS/Copr's distro-native
# expectations.
Source0:        https://github.com/AetherAssembly/Driftleaf/releases/download/v%{version}/Driftleaf-%{version}-1.x86_64.rpm
Source1:        https://github.com/AetherAssembly/Driftleaf/releases/download/v%{version}/Driftleaf-%{version}-1.aarch64.rpm
Source2:        https://raw.githubusercontent.com/AetherAssembly/Driftleaf/v%{version}/LICENSE

%description
Driftleaf is a local-first desktop workspace for encrypted Markdown notes,
linked-note graphs, a spatial canvas, JavaScript extensions, and editable
databases. Vault metadata, notes, database contents, canvas layouts, and
extension permissions are encrypted at rest. Database table, board, and
calendar views support formulas, while the Markdown editor renders LaTeX math,
Mermaid diagrams, and inline note embeds. Focus mode supports distraction-free
writing with optional typewriter scrolling configured in Settings. CSV and JSON
import/export help move data between tools. Note history can be restored from
the editor; its retention and Trash retention are configurable in Settings.
Database headers support index recovery. Evernote, Google Keep, and Markdown
imports bring external notes into encrypted branches; attachments support
chunked encrypted storage up to 512 MB. One open note can be rendered to PDF,
and canvases can be named and maintained as separate layouts. Driftleaf works offline; update and
community catalogs use optional public GitHub release requests.

%prep
%setup -c -T
mkdir extracted
cd extracted
%ifarch x86_64
rpm2cpio %{SOURCE0} | cpio -idm --quiet
%else
rpm2cpio %{SOURCE1} | cpio -idm --quiet
%endif
cp %{SOURCE2} %{_builddir}/LICENSE

%install
rm -rf %{buildroot}
mkdir -p %{buildroot}%{_bindir}
mkdir -p %{buildroot}%{_datadir}/applications
mkdir -p %{buildroot}%{_datadir}/icons/hicolor/32x32/apps
mkdir -p %{buildroot}%{_datadir}/icons/hicolor/128x128/apps
mkdir -p %{buildroot}%{_datadir}/icons/hicolor/256x256@2/apps
mkdir -p %{buildroot}%{_datadir}/licenses/%{name}

cp -a extracted/usr/bin/driftleaf %{buildroot}%{_bindir}/
cp -a extracted/usr/share/applications/Driftleaf.desktop %{buildroot}%{_datadir}/applications/
cp -a extracted/usr/share/icons/hicolor/32x32/apps/driftleaf.png \
    %{buildroot}%{_datadir}/icons/hicolor/32x32/apps/
cp -a extracted/usr/share/icons/hicolor/128x128/apps/driftleaf.png \
    %{buildroot}%{_datadir}/icons/hicolor/128x128/apps/
cp -a extracted/usr/share/icons/hicolor/256x256@2/apps/driftleaf.png \
    %{buildroot}%{_datadir}/icons/hicolor/256x256@2/apps/
install -Dm644 %{_builddir}/LICENSE %{buildroot}%{_datadir}/licenses/%{name}/LICENSE

%files
%dir %{_datadir}/licenses/%{name}
%license %{_datadir}/licenses/%{name}/LICENSE
%{_bindir}/driftleaf
%{_datadir}/applications/Driftleaf.desktop
%dir %{_datadir}/icons/hicolor
%dir %{_datadir}/icons/hicolor/32x32
%dir %{_datadir}/icons/hicolor/32x32/apps
%{_datadir}/icons/hicolor/32x32/apps/driftleaf.png
%dir %{_datadir}/icons/hicolor/128x128
%dir %{_datadir}/icons/hicolor/128x128/apps
%{_datadir}/icons/hicolor/128x128/apps/driftleaf.png
%dir %{_datadir}/icons/hicolor/256x256@2
%dir %{_datadir}/icons/hicolor/256x256@2/apps
%{_datadir}/icons/hicolor/256x256@2/apps/driftleaf.png

%changelog
* Wed Dec 30 2026 AetherAssembly <support@aetherassembly.org> - 0.9.4-1
- Fit the Diagnostics and Branch Health window to narrow screens instead of
  cutting it off partway down.
- Update bundled libraries.

* Sat Dec 26 2026 AetherAssembly <support@aetherassembly.org> - 0.9.3-1
- Fix CSV and JSON table imports failing on non-English text, and show import
  errors instead of dropping them.
- Fix notes losing their live formatting when bold text surrounds inline math
  or an image, cut-off folder links, and long notes formatted only partway.
- Fix edits made while a note was being deleted blocking locking and closing,
  and failed quick captures creating a second note when retried.
- Clean up after a branch that fails partway through creation, and open
  branches even when app settings cannot be saved.
- Fix canvas card dropping, graph node clicks, off-screen right-click menus,
  and the Italic button changing bold text.
- Stop update checks hanging on a stalled connection, and stop slow update
  downloads being cut off after a minute.
- Allow extensions with long non-English names, and keep the extension on
  exported files with long names.
- Speed up linking note titles for the graph in large branches.

* Mon Dec 21 2026 AetherAssembly <support@aetherassembly.org> - 0.9.2-1
- Add a Move to picker on database board cards, so a card can change columns
  without switching to the Table view.
- Fix unlocking after the app's page reloads while a branch is open.
- Update Mermaid to 13; labels with brackets or parentheses must now be quoted.
- Update Tauri to 2.13.1, rusqlite to 0.44, and other dependencies.

* Fri Dec 11 2026 AetherAssembly <support@aetherassembly.org> - 0.9.1-1
- Update serde_json to fix three upstream security advisories, including a
  stack overflow when parsing untrusted JSON.
- Update the AES-GCM and scrypt encryption libraries; the branch format is
  unchanged and existing branches open as before.
- Make Mermaid diagrams follow the light or dark theme, so lines and arrows are
  visible on dark backgrounds.
- Use rustls's default aws-lc-rs provider for HTTPS, with post-quantum key
  exchange where the server supports it.
- Reduce the size of the bundled interface files by about 1 MB.
- Update rustls, zip, DOMPurify, and other dependencies.

* Fri Dec 04 2026 AetherAssembly <support@aetherassembly.org> - 0.9.0-1
- Fix note version history in the desktop app, and keep at most one version
  per minute so autosaves no longer use up the retained versions.
- Authenticate attachment chunks, stream large attachments in pieces instead
  of holding them in memory, and add a Diagnostics tool to review and delete
  orphaned attachment data.
- Limit import size, store shared Google Keep attachments once, and stop
  failed or interrupted writes from leaving partial files behind.
- Fix canvas drafts that blocked opening notes and locking after a note was
  deleted, and repair damaged canvas entries.
- Harden custom CSS validation and open only http, https, and mailto links.
- Replace native prompt and confirm dialogs with in-app dialogs, speed up
  database views, and fix Mermaid labels, PDF export, and focus handling.

* Wed Dec 02 2026 AetherAssembly <support@aetherassembly.org> - 0.8.5-1
- Add Evernote ENEX and Google Keep Takeout note imports.
- Add encrypted chunked attachments up to 512 MB and PDF export for the open
  note.
- Add multiple named canvases per branch, with separate card layouts.
- Update backup, health-check, plaintext export, and compatibility handling for
  legacy and chunked attachments.

* Mon Nov 30 2026 AetherAssembly <support@aetherassembly.org> - 0.8.3-1
- Add encrypted note version history with restore and configurable history
  retention, plus a Settings control for Trash retention.
- Add encrypted database metadata headers so database index entries can be
  rebuilt when the branch manifest is missing or unreadable.
- Refine Settings spacing and panels for a more compact, less blocky layout.
- Refresh the app icon and use the existing license and getting-started assets
  in the Windows installer.

* Tue Nov 24 2026 AetherAssembly <support@aetherassembly.org> - 0.8.2-1
- Add KaTeX math, Mermaid diagram, and inline note-embed rendering to the
  live Markdown preview.
- Add focus mode with typewriter scrolling configurable in Settings, and make
  custom CSS reliably override theme variables and dynamically loaded editor
  styles.

* Fri Nov 20 2026 AetherAssembly <support@aetherassembly.org> - 0.8.1-1
- Stop the blank console window that opened alongside every launch on Windows
  since 0.8.0; release builds now use the Windows GUI subsystem.
- Align development builds with the release app identifier, and fix stale
  contributor and security-policy references.

* Sat Nov 14 2026 AetherAssembly <support@aetherassembly.org> - 0.8.0-1
- Move storage operations into the in-process Rust backend; release packages no
  longer bundle Node.js or a Node sidecar.
- Add Trash and restore, passphrase changes, idle auto-lock, encrypted
  attachments, and an attachment manager with image previews.
- Add dated ZIP export, find and replace, syntax highlighting, and note
  title/content search in the command palette.
- Add an Intel (x64) macOS release build and make startup announcement requests
  follow the update-check setting.

* Fri Nov 06 2026 AetherAssembly <support@aetherassembly.org> - 0.7.2-1
- Added an announcement banner that checks Driftleaf's own site RSS feed once per
  launch, showing only its single most recent item; dismissal persists across restarts.
- Fixed a missing rustls crypto provider that panicked on first network release/
  announcement check in debug and other unsigned builds.

* Mon Oct 26 2026 AetherAssembly <support@aetherassembly.org> - 0.7.1-1
- Added a "View license" button to Settings -> About.
- Release builds now produce signed auto-update manifests, merged into one latest.json
  for the updater to verify.
- Updated dependencies: React 19.3.1, ESLint 10.13, typescript-eslint 8.72, Vite 8.3.5,
  and others; held TypeScript at 6.x since typescript-eslint does not yet support 7.0.

* Sun Oct 25 2026 AetherAssembly <support@aetherassembly.org> - 0.7.0-1
- Rebuilt for the Tauri release RPM layout: binary at /usr/bin/driftleaf, backend
  resources under /usr/lib/Driftleaf/, desktop file and icons unchanged. No longer
  bundles Electron or better-sqlite3. Unverified on a real OBS/Copr build.

* Thu Oct 15 2026 AetherAssembly <support@aetherassembly.org> - 0.6.4-1
- Protect existing branches, drain writes before locking or closing, and retain
  failed edits for retry.
- Fix duplicate search entries and run data-loss regression tests in CI.
- Announce the planned desktop upgrade, with a Windows migration notice.

* Mon Oct 12 2026 AetherAssembly <support@aetherassembly.org> - 0.6.3-1
- Show only the newest release for duplicate community catalog assets.
- Replace the collapsed sidebar's Extensions text abbreviation with an icon.
- Use "branch" in user-facing workspace terminology; internal vault API and
  storage names remain unchanged.

* Sun Oct 11 2026 AetherAssembly <support@aetherassembly.org> - 0.6.2-1
- Added Cherry, Arctic, and Amber color themes.
- Fixed Windows update checks by including channel-specific updater metadata
  in release assets.

* Sun Oct 11 2026 AetherAssembly <support@aetherassembly.org> - 0.6.1-1
- Added saved Gallery, List, and Timeline database views, improved Calendar
  with week and month modes, and added view-independent property management.
- Improved database view creation, property option editing, and sidebar actions.

* Sun Oct 11 2026 AetherAssembly <support@aetherassembly.org> - 0.6.0-1
- Updated package version and description for the 0.6.0 feature set, including
  encrypted vault metadata, linked-note graphs, canvas workspaces, isolated
  extensions, richer database views and formulas, and community catalogs.

* Thu Oct 08 2026 AetherAssembly <support@aetherassembly.org> - 0.5.0-1
- Added direct creation of encrypted editable databases, with a default title
  property, alongside fixes for note selection, external links, and Wayland
  application icon association.

* Wed Oct 07 2026 AetherAssembly <support@aetherassembly.org> - 0.4.1-1
- Updated package version and description for the 0.4.1 feature set, including
  encrypted editable databases imported from CSV and JSON.

* Tue Oct 06 2026 AetherAssembly <support@aetherassembly.org> - 0.3.1-1
- Resolved npm audit findings by updating the affected brace-expansion
  dependency and overriding the vulnerable transitive @electron/get
  dependency to avoid its vulnerable dependency chain.

* Mon Aug 31 2026 AetherAssembly <support@aetherassembly.org> - 0.3.0-2
- Disabled the automatic post-install strip pass (%%__os_install_post). The
  packaged app bundles better-sqlite3's prebuilt native binaries for every
  OS/arch it supports; brp-strip tried to strip all of them regardless of the
  target architecture and treated a foreign-architecture binary it couldn't
  parse as a fatal error on some build systems, aborting the build (seen on
  Mageia 9 x86_64 in COPR while the same package's aarch64 build succeeded).

* Mon Aug 31 2026 AetherAssembly <support@aetherassembly.org> - 0.3.0-1
- Security and data-integrity fixes from a project-wide audit: path-traversal
  guards were missing on several vault operations (folder delete, note
  create/move, folder rename), a folder named `.driftleaf` could permanently
  and silently drop notes filed under it, case-insensitive filename
  collisions could overwrite an existing note's content, and the vault
  encryption key was not zeroed from memory on lock.
- Data-loss fixes: concurrent vault operations are now serialized to prevent
  manifest corruption, several operations that mutated in-memory state before
  the matching disk operation now do the reverse with rollback on failure,
  and the editor's autosave no longer silently drops an edit when switching
  notes, renaming, or locking the vault in quick succession.
- Search no longer breaks for the whole vault when a single note fails to
  decrypt.
- UI styling: bumped the `@aetherAssembly/ui` dependency, which previously
  shipped design tokens only and no actual component styling — buttons,
  cards, modals, inputs, and badges were rendering unstyled.
- Packaging: excluded `better-sqlite3`'s build-only source files (the SQLite
  amalgamation and C++ addon source) from the bundled application, which had
  been tripping rpmlint's badness threshold and aborting every openSUSE OBS
  build while passing on Fedora's more permissive profile.

* Fri Aug 28 2026 AetherAssembly <support@aetherassembly.org> - 0.2.1-1
- Native SQLite packaging: Electron Builder now unpacks the
  `better-sqlite3` native module for stable and beta builds on Linux, macOS, and Windows.
- Search database loading: the main-process search index now loads
  `better-sqlite3` through Node's `createRequire`, while Vite externalizes all
  `better-sqlite3` subpaths for reliable Electron native-module resolution.
- Release channels: stable Linux, macOS, and Windows configurations now
  explicitly publish on the stable channel.
- Package metadata: Debian and RPM configurations now include the Driftleaf
  synopsis and description, and macOS DMG builds include the project EULA.
- Beta packaging: beta Linux, macOS, and Windows configurations now unpack
  the native SQLite module and include the relevant package metadata.
