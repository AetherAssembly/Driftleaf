# Changelog

All notable changes to this project will be documented in this file.

The format is based on Keep a Changelog and this project uses semantic versioning.

## [0.9.4] - 2026-12-30

### Fixed

- On a phone, the Diagnostics & Branch Health page fills the screen instead of being cut
  off partway down.
- Diagnostics shows the Android version, and leaves out the display server and desktop
  details that only apply to Linux and macOS.

### Changed

- Updated bundled libraries, including KaTeX 0.19.6, DOMPurify 3.5.2, Marked 18.4.5, and
  quick-xml 0.43.

## [0.9.3] - 2026-12-26

### Fixed

- Importing a CSV or JSON table with non-English text could fail outright and leave later
  changes to the branch index unsaved until the app was restarted.
- A note with bold text around inline math or an image lost all of its live formatting,
  and links written as `[[Folder/Note]]` showed cut-off text. Long notes are now formatted
  all the way down as soon as they finish loading.
- Typing in a note while it was being deleted could leave an edit that never saved and
  then blocked locking and closing.
- A quick capture that failed to save no longer creates a second note when retried, and is
  not replaced by the next capture.
- Creating a branch that fails partway no longer leaves a folder that can be neither
  opened nor created over. A branch also opens when app settings cannot be saved.
- The start screen shows an error when a folder cannot be opened, and import errors are
  shown instead of being dropped.
- The canvas button returns to an open canvas on a phone instead of closing it. Canvas
  cards stay under the pointer when dropped, clicking a graph node works if the mouse
  moves slightly, and right-click menus stay on screen.
- The Italic button no longer turns `__bold__` into italic.
- Extensions with long names in non-English text can be installed, and locking a branch
  on Android also closes an extension that was still opening.
- Exported files with long names keep their extension.
- Update checks no longer hang on a stalled connection, and slow update downloads are not
  cut off after a minute.
- On Android, importing several files with the same name keeps all of them, shared text is
  not captured again when the app is reopened, and changing the display size no longer
  restarts the app.

### Changed

- Linking note titles for the graph is faster in large branches.
- The development guide explains how to build Driftleaf without a GitHub token.
- Arch Linux has a second package, `driftleaf`, that compiles the release on your machine
  instead of installing the prebuilt one. Both list `libgcc`, which replaces `gcc-libs`.

## [0.9.2] - 2026-12-21

### Added

- An Android app, in testing. It has the desktop app's features, laid out for a
  phone: the note list and the open note take turns on screen, dialogs fill the
  screen, buttons are sized for touch, and the back button closes what is open.
  Canvas cards drag by their handle, and the graph pans and pinch-zooms.
- On Android, branches live in the app's private storage and the app lists them at
  startup. Backups save as one encrypted `.zip`, and **Import a branch (.zip)** adds a
  branch from a backup made on a computer or another phone. See
  [docs/SYNC.md](docs/SYNC.md#is-there-a-mobile-app).
- Android screenshots and the recent-apps preview are blocked unless **Settings →
  Branch → Allow screenshots** is on, and auto-lock also applies while Driftleaf is
  in the background.
- Android quick capture: long-press the app icon, or share text to Driftleaf from
  another app.
- Extensions on Android run on a screen of their own with no network access and only
  the read access you grant, as on the desktop.
- Database board cards have a **Move to** picker that moves the card to another
  column, on the desktop and on Android. Before, a card's column could only be
  changed from the Table view.
- A formatting row above the Android keyboard while you write: undo, redo, bold,
  italic, strikethrough, code, heading, list, checklist, quote, link, note link, and
  Find. A **Commands** button opens the command palette on a phone.

### Fixed

- If the app's page reloaded while a branch was open (on Android, after the WebView
  recovers or the screen is recreated), unlocking failed with "Lock the current
  branch before opening another one". The page now closes the leftover branch first.
- Release and announcement banners no longer cover a phone's whole screen: they show
  two lines and no icon on small screens.

### Changed

- Updated Mermaid to 13, a rewrite of the diagram library. Diagram labels are now
  drawn as plain SVG text, and its parser is stricter: a label containing brackets
  or parentheses must be quoted, as in `A["a (b)"]`.
- Updated Tauri to 2.13.1 (CLI 2.13.1, `tauri-build` 2.8.1), `rusqlite` 0.44,
  `tokio` 1.54.2, `rustls` 0.23.49, `zip` 9.10.0, `chrono` 0.4.46,
  `@codemirror/view` 6.44.3, `marked` 18.4.2, Vite 8.4.4, ESLint 10.17.0,
  `typescript-eslint` 8.76.0, Prettier 3.10.3, `@types/node` 26.6.12, and
  `@types/react` 19.3.4.

## [0.9.1] - 2026-12-11

### Fixed

- Mermaid diagrams follow the app's light or dark theme, so lines and arrows are
  visible on dark backgrounds. Open diagrams redraw when the theme changes.
- The UI smoke test (`npm run test:ui`) works again; it still sent canvases in the
  format used before 0.9.0.

### Security

- Updated `serde_json` from 1.0.154 to 1.0.157, which fixes three upstream
  advisories: a stack overflow when parsing untrusted JSON (RUSTSEC-2026-0650),
  skipped validation of raw JSON values (RUSTSEC-2026-0649), and error messages
  that were not valid UTF-8 (RUSTSEC-2026-0659).
- Updated `minimatch` to 11.0.12, which fixes a matcher-cache poisoning advisory.
  Only the lint tooling uses it; it is not part of the app.

### Changed

- Updated the encryption libraries: `aes-gcm` 0.11, `aes` 0.9, and `scrypt` 0.12.
  The branch format and key-derivation settings are unchanged, so existing
  branches open as before and stay readable by 0.9.0.
- HTTPS connections (update checks, announcements, and community downloads) now
  use `rustls`'s default `aws-lc-rs` provider instead of the deprecated `ring`
  one, and prefer post-quantum key exchange when the server supports it.
- The bundled interface files are about 1 MB smaller and roughly half as many:
  math fonts ship only as WOFF2, and diagrams share the app's copy of KaTeX
  instead of bundling an older second one.
- Updated other dependencies: `rustls` 0.23.48, `zip` 9.9.0, `base64` 0.23,
  `md-5` 0.11, `DOMPurify 3.5.1`, `Vite` 8.4.2, `@vitejs/plugin-react` 6.3.1,`Prettier` 3.10.2, `typescript-eslint/eslint-plugin` 8.75.0, `typescript-eslint/parser` 8.75.0, and `marked` 18.4.1.

## [0.9.0] - 2026-12-04

### Fixed

- Note version history works in the desktop app again (`notes.listVersions` and
  `notes.restoreVersion` were missing from the command allowlist).
- Deleting a note that sits on a canvas no longer leaves a stale canvas draft
  that blocked opening notes, locking, and closing. Failed canvas saves are
  dropped and the canvas is reloaded from the branch.
- Damaged canvas entries in a branch are repaired when the branch is read, and
  the migrated default canvas keeps the same id on every read.
- Unlocking no longer fails on a read-only or full drive just because the
  manifest could not be rewritten.
- Mermaid diagram labels are no longer stripped from rendered flowcharts.
- PDF export keeps the printout until printing finishes instead of removing it
  after two seconds, and strips inline styles and other resource-loading markup.
- Closing a dialog no longer clears `aria-hidden` that other parts of the page
  set; the focus trap restores only what it hid.
- Adding a row from a database calendar saves its date immediately.
- A refresh that finishes after the branch is locked no longer repopulates the
  previous branch's notes, and settings changes that fail now show an error.
- Ctrl/Cmd+K no longer opens the command palette over the attachments window.

### Added

- **Orphaned attachment data** in Settings → Branch → Diagnostics & Branch
  Health: shows how many encrypted attachment files the branch no longer lists
  (older than a day, not part of an upload in progress), and deletes them only
  after you review the count and confirm. Nothing is removed automatically.

### Security

- Custom CSS validation now rejects raw line breaks inside strings, which could
  hide an external `url()` from the check.
- Links open only with `http`, `https`, or `mailto`, including update download
  and announcement links.
- Attachment chunks are authenticated with their position, count, and size
  (`chunkFormat: 2`), so chunks can no longer be swapped or replayed. Existing
  attachments are still read as before; branches written with this version store
  new large attachments in a format older versions report as "saved by a newer
  version of Driftleaf".

### Changed

- Large attachments are streamed: files over 4 MB are uploaded in pieces, saved
  and exported chunk by chunk, and never held whole in memory. Images over 20 MB
  show as attached files instead of inline previews, and attachments over 64 MB
  are saved rather than opened in the app.
- Failed chunked writes remove their partial files, and unlocking sweeps up
  temporary attachment files older than 24 hours.
- "Remove unused attachments" keeps attachments that only a saved note version
  refers to.
- Autosaves within 60 seconds share one history version, so a burst of saves
  no longer uses up the retained versions.
- Imports have limits: a total attachment budget per import, one stored copy of
  an attachment that several notes share, no attachments from template archives,
  a size cap on Markdown files, and a single manifest write per import.
- Canvas, database, and template prompts and confirmations use in-app dialogs
  instead of the system's `prompt`/`confirm`, with inline messages for empty,
  too-long, or duplicate canvas names and the 100-canvas and 500-card limits.
- Database views compute formula and rollup values once per change and cache
  the filtered, sorted, grouped, and per-day row lists, so typing or changing
  the calendar month no longer re-runs every formula.
- The announcement check gives up after 15 seconds and ignores a feed larger
  than 512 KB.
- The folder list is an accessible tree with arrow-key, Home, and End navigation.
- Canvas names are checked the same way (trimmed, UTF-16 length) everywhere, and
  updating a canvas always requires the full canvas state.

## [0.8.5] - 2026-12-02

### Added

- Evernote `.enex` import, including note content, checklist states, and
  encrypted embedded resources.
- Google Keep Takeout import for individual JSON notes and Takeout ZIP archives,
  preserving text, checklists, labels, archived/pinned status, and available
  attachments.
- PDF export for the open note through the command palette and the system print
  dialog.
- Multiple named canvases per branch, with canvas creation, renaming, switching,
  deletion, and separate card layouts.

### Changed

- Attachments may now be up to 512 MB. Larger attachments are encrypted and
  stored in 4 MB chunks while remaining compatible with existing attachments.
- Attachment health checks, backups, cleanup, and plaintext export recognize
  both legacy single-file attachments and chunked attachments.
- The Canvas documentation and branch metadata format now describe named
  canvases and preserve the existing workspace as the default migrated canvas.

## [0.8.4] - 2026-11-30

### Changed

- Updated Cross-spawn to v7.1.2

## [0.8.3] - 2026-11-30

### Added

- Encrypted note version history with configurable retention and restore from
  the editor.
- Encrypted metadata headers in database files, allowing database index entries
  to be rebuilt when the branch manifest is missing or unreadable.
- Configurable Trash retention in Settings → Data.

### Changed

- Refine the Settings layout to reduce unused space and soften the visual weight
  of its panels while keeping the compact layout responsive.
- Refresh the app icon and restore the Windows installer's license and
  getting-started materials from the existing installer assets.

### Fixed

- Generate the Rust import test fixture's salt through the existing OS-random-backed
  helper, avoiding a CodeQL false positive on the zero-initialized buffer. Production
  cryptographic handling is unchanged.

## [0.8.2] - 2026-11-24

### Added

- Optional display names and custom greeting lines, stored in the encrypted branch
  manifest and shown in the empty workspace.
- Global accent-color and custom CSS settings. CSS that loads external resources
  is rejected to keep branch contents private.
- Live-preview KaTeX math, Mermaid fenced diagrams, and inline note embeds using
  `![[Note title]]`.
- Focus mode, which hides the sidebar and dims other lines, plus a Settings →
  Editor toggle for optional typewriter scrolling.

### Changed

- Custom CSS now reliably overrides theme variables and styles loaded with the
  editor; examples and selector guidance are in
  [docs/EXAMPLES.md](docs/EXAMPLES.md#custom-css).
- Windows diagnostics now include the OS version and omit display-server fields
  that only apply to Linux.
- The diagnostics card has a roomier layout.

## [0.8.1] - 2026-11-20

## Fixed

- Launching Driftleaf on Windows no longer opens a blank console window alongside
  the app. Release builds of the Tauri shell now declare the Windows GUI subsystem;
  a console appears only when the binary is deliberately run from a terminal.
- Ctrl/Cmd+Shift+K no longer also toggles the command palette.

### Changed

- Development builds use the same app identifier (`org.aetherassembly.driftleaf`)
  as release builds instead of a `.dev` suffixed one, so dev sessions match
  installed-release behavior for settings paths and update identity. Shipped
  packages are unaffected; no settings or branches migrate.

### Development

- CONTRIBUTING.md now points contributors at the `development` branch instead of
  the nonexistent `dev`.

## [0.8.0] - 2026-11-14

### Added

- **Trash.** Deleting a note, database, or folder now moves the notes and databases to
  Trash instead of removing them. Restore them from the sidebar for 30 days; **Delete
  forever** and **Empty Trash** remove them immediately. Deleting no longer removes any
  file from disk, so there is no longer a window in which a crash mid-delete can matter.
- **Change passphrase** (Settings → Branch). The encryption key is re-sealed under the
  new passphrase in one atomic write; no note is rewritten. See
  [docs/RECOVERY.md](docs/RECOVERY.md#changing-your-passphrase) for what this does and
  does not protect against.
- **Auto-lock** (Settings → Branch): lock the branch after 1, 5, 15, 30, or 60 minutes
  without input. Off by default.
- **Encrypted attachments.** Paste or attach an image or file to a note. It is encrypted
  into the branch (up to 25 MB each); images render inline. The editor still never loads
  an image from a web address.
- **Export unencrypted copy** (Diagnostics & Branch Health): the whole branch as a dated
  `.zip` containing Markdown, CSV/JSON, and attachment files that need nothing from
  Driftleaf to read.
- **Find and replace** in a note with Ctrl/Cmd+F.
- **Syntax highlighting** in fenced code blocks.
- The Ctrl/Cmd+K palette now finds notes by title and by content, not only commands.
- **Remove unused attachments** (Diagnostics & Branch Health), and health-check coverage
  for attachments and Trash.
- **Manage attachments** (Diagnostics & Branch Health): browse attachments separately,
  preview images, and choose which items to remove.
- [docs/SYNC.md](docs/SYNC.md): what is and is not safe when syncing a branch folder
  yourself.

### Changed

- The Tauri desktop app now uses the in-process Rust storage backend. Release packages no
  longer bundle Node.js or a Node sidecar; React/TypeScript and Node-based test tooling remain.
- The announcement feed is now fetched only when "Check for updates and announcements
  when Driftleaf starts" is on. With it off, Driftleaf makes no network request on its
  own. Previously the feed was fetched on every launch regardless of that setting.
- The license identifier is AGPL-3.0-or-later everywhere, and the Terms no longer
  describe restrictions the license does not contain.
- The welcome note, sample extensions, health-check labels, and error messages say
  "branch" throughout instead of "vault".

### Fixed

- Error messages from the storage layer were being replaced by generic fallbacks ("Failed
  to open branch") or prefixed with a stray "Error: ". A wrong passphrase now says
  "Incorrect passphrase", and disk-full, permission, and missing-file errors show their
  explanations.
- Opening a note no longer shows its first line as raw Markdown. Source is revealed only
  on the line the cursor is on, and only while the note body has focus.
- Dragging Canvas cards did not work on Windows, where the shell's native drag-and-drop
  handler intercepted the drag. The handler is now off; dropped files reach the editor as
  attachments and are ignored everywhere else.
- Ctrl/Cmd+Shift+K in the editor no longer also toggles the command palette.
- The folder name beside "+ Note" and "+ Database" in the sidebar no longer wraps the
  buttons onto two lines.

### Development

- `npm run dev:web` runs the renderer in an ordinary browser against the real backend, and
  `npm run test:ui` drives it in headless Firefox as a UI smoke test that also regenerates
  the screenshots. See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).
- macOS release builds now include an Intel (x64) DMG alongside Apple Silicon.

### Compatibility

- A branch whose passphrase has been changed uses a new `vault.json` format (version 2)
  and cannot be opened by 0.7.2 or earlier, which reports "Incorrect passphrase".
  Branches whose passphrase has never been changed are unaffected.
- If a branch with items in Trash is opened by 0.7.2 or earlier, the older version
  brings those items back as "Recovered note". No content is lost.

## [0.7.2] - 2026-11-06

### Added

- An announcement banner that checks Driftleaf's own site RSS feed once per launch and
  shows the latest post; dismissible, and stays dismissed across restarts.
- Live-preview Markdown editing: headings, bold/italic/strikethrough, inline code, links,
  `[[wikilinks]]`, blockquotes, task checkboxes, and horizontal rules now render inline as
  you type, with a Source-mode toggle for raw Markdown. Built on CodeMirror 6.
- Canvas cards can be repositioned with arrow keys (Shift+arrow for bigger steps),
  announced for screen readers.

### Fixed

- A missing rustls crypto provider crashed the first network request in unsigned/debug
  builds.
- Quick capture no longer discards its draft if the save fails.
- A stale navigation response could overwrite newer edits or selection; navigation is now
  generation-tracked.
- Failed folder creation and note renames could desync the in-memory manifest from disk;
  both now roll back on failure.
- Creating a note, database, or the daily note from Graph/Canvas view now switches back
  to the editor instead of leaving it hidden.
- Renaming an ancestor folder no longer leaves a nested selection pointing at the old
  path.
- Locking the branch now invalidates in-flight search/navigation and resets branch state.
- Ctrl/Cmd+K no longer stacks the command palette on the Extensions dialog.
- Search failures now show a toast instead of an unhandled rejection, and stale results
  can no longer overwrite newer ones.
- Linux and unsigned-macOS builds now check real release metadata and can open the
  release page, instead of always reporting updates as unsupported.
- The note title and quick-capture fields have explicit accessible labels.
- Writes are now fsynced for real crash durability, and a failed atomic write cleans up
  its temp file instead of leaving it behind.
- The in-window navigation guard now uses an explicit origin allowlist instead of an
  overly broad scheme check and a spoofable string-prefix match on the dev server URL.
- A Calendar-view row add could silently revert a concurrent database edit; it now always
  merges onto the latest state.

### Security

- Updated the `zip` crate (archive/template import) from 2.6.1 to 9.0.5, which carries
  fixes for several upstream advisories, including a critical parser-differential issue
  (dual-header "zip cloaking") and a high-severity unbounded symlink-target handling bug
  during extraction.

## [0.7.1] - 2026-10-26

### Added

- Settings → About: a "View license" button linking to the project's AGPLv3 license.
- Signed auto-update manifests: each release build now produces a per-platform manifest
  fragment, merged into one `latest.json` that `tauri-plugin-updater` can verify. See
  [docs/UPDATES.md](docs/UPDATES.md).
- A search/indexing performance benchmark script
  ([scripts/perf/search-benchmark.mjs](scripts/perf/search-benchmark.mjs)).

### Changed

- Removed the Electron-to-Tauri migration notice; the migration completed in 0.7.0.
- Updated dependencies: React 19.3.1, `@tauri-apps/cli` 2.12.4, ESLint 10.13,
  `@typescript-eslint` 8.72, `globals` 17.13, Vite 8.3.5, `@types/adm-zip` 0.6.0.
  TypeScript was held at 6.x: `typescript-eslint` does not yet support TypeScript 7.0.

### Fixed

- `crates/driftleaf-core`: replaced two hardcoded test-only cryptographic salts with
  values generated via `OsRng`, resolving two CodeQL `hard-coded-cryptographic-value`
  findings. Both were false positives in test fixtures, not reachable from production
  code (which already derives every real salt/nonce from `OsRng`).

## [0.7.0]

### Added

- Global quick-capture shortcut and external-link handling, now implemented natively
  (`tauri-plugin-global-shortcut`, `tauri-plugin-opener`).
- `crates/driftleaf-core`: a Rust port of the storage engine — encryption, every branch
  mutation, backup/import/export, formulas, and search — proven against the Node
  implementation. Not wired in as the active backend yet; the sidecar stays in place
  for this release.

### Changed

- Replaced Electron with Tauri 2. Branch storage still runs through a bundled Node
  sidecar process; the window, dialogs, shortcuts, and updater are now native Rust.
- Rebuilt packaging and the release workflow around Tauri's own bundler
  (deb/rpm/AppImage/dmg/nsis) in place of electron-builder.
- Diagnostics now report a single backend-runtime string instead of separate
  Electron/Chromium versions.

### Fixed

- Windows: the Node sidecar failed to start at all, since Node's `--loader` flag parses
  its argument as a URL and mistook an absolute Windows path's drive letter for a URL
  scheme. The app would not have worked on Windows before this fix.

### Removed

- Electron, electron-builder, electron-updater, and better-sqlite3.

## [0.6.4] - 2026-10-15

### Fixed

- Refuse branch creation in folders with existing branch metadata, including
  concurrent creation attempts, to protect encryption keys and existing notes.
- Serialize complete branch operations and locking so active writes finish
  before the encryption key is cleared.
- Retain failed note, title, and database edits for retry. Block navigation and
  locking when drafts cannot be saved; Ctrl/Cmd+S retries pending saves.
- Wait for pending and active saves before closing, quitting, or restarting to
  install an update. Keep the app open if saving fails.
- Replace a note's search entry when saving, renaming, or moving it, preventing
  duplicate results, obsolete search matches, and stale graph links.
- Run storage and lifecycle regression tests explicitly in CI.

### Added

- Added a dismissible notice announcing the planned move from Electron to
  Tauri while retaining the familiar interface. Windows users also see a
  warning that the migration will require a one-time manual installation;
  current Electron updates remain unchanged.

## [0.6.3] - 2026-10-12

### Changed

- Community gallery now shows only the newest release of each extension or
  template asset, preventing duplicate entries across releases.
- Replaced the collapsed sidebar's “Ex” label with an Extensions icon.
- Renamed the user-facing private workspace from “vault” to “branch”; internal
  API and storage terminology remains unchanged.

### Documentation

- Updated user guides and repository policy copies to use “branch” for the
  private workspace, clarifying where “vault” remains the internal term.

## [0.6.2] - 2026-10-11

### Added

- Added Cherry, Arctic, and Amber color themes.

### Fixed

- Fixed Windows update checks by including channel-specific updater metadata in release assets.

## [0.6.1] - 2026-10-11

### Added

- Added saved Gallery and List database views.
- Added a saved Timeline view with month navigation and configurable start and
  end date properties.
- Improved Calendar view with a Today shortcut, editable event details, and
  per-day row creation that pre-fills the selected date.
- Added Week and Month modes to Calendar view, with mode-aware navigation.
- Added configurable options directly in the property editor for Select,
  Status, and Multi-select properties.
- Added a view-independent property manager so properties can be deleted from
  any database view.

### Changed

- Replaced separate database view-creation buttons with an Add view dropdown.
- Moved sidebar actions below Search and separated them from the Folders heading.
- Added accessible icons to sidebar actions and saved database views.
- Made row title/name fields editable in Gallery and List views.

## [0.6.0] - 2026-10-11

### Added

- Added named table, board, and calendar views for databases, with saved
  sorting, grouping, text filters, and date-property selection.
- Added `[[note]]` links, aliases, backlinks, unlinked mentions, and an
  interactive graph that can focus on a selected note.
- Encrypted vault metadata and moved notes to opaque-ID filenames; existing
  vaults migrate automatically the next time they are unlocked.
- Added local JavaScript extensions in isolated windows, with encrypted
  extension storage, disabled network access, and per-extension read permissions.
- Added scoped read-only database access for extensions, a starter gallery, and
  an extension API guide.
- Added a spatial canvas for arranging note and database-view cards, stored in
  encrypted vault metadata.
- Added update status and version information to Settings, with opt-out
  automatic checks, Windows installer updates, and manual release detection on
  Linux and unsigned macOS builds.
- Reworked Settings into themed Appearance, Editor, Updates, Vault, and About
  sections.
- Improved database property management with repeatable column creation,
  calculated formula fields with inline editing and previews, and safe
  property/database renaming and deletion.
- Added CSV value exports and lossless Driftleaf JSON database exports that
  preserve property definitions, formula expressions, rows, and saved views.
- Strengthened recovery and interoperability checks for encrypted databases,
  backup restoration, formula evaluation, and import/export round trips.
- Added searchable note-graph filtering and canvas sizing that keeps moved
  cards reachable when the workspace grows.
- Added a community gallery to browse stable extension and template releases
  inside Driftleaf, preview extension source, and install templates directly
  into the encrypted vault.
- Added a portable `community/Driftleaf-Extensions` folder with five starter
  extensions intended to move into its own repository.

## [0.5.0] - 2026-10-08

### Added

- Added vault backup creation to Diagnostics & Vault Health, saving a dated
  copy without overwriting existing backups.
- Added the ability to create a new editable database directly in the current
  vault folder.
- Added Aquatic, Mossy, Sunset, and Space color themes.
- Added vault starter templates: Blank, General, Productivity, Journal, and Study.
- Added a diagnostics and vault-tools screen with copyable app/platform details,
  vault health checks, and read-only backup verification.
- Added CSV and JSON database import, both as standalone files and inside ZIP
  archives. Imported databases are encrypted in the vault and support an
  editable table, rows, properties, formulas, relations, and basic rollups.
- Added JSON property normalization and common formula functions.

### Changed

- ZIP imports now include CSV and JSON database files alongside Markdown notes,
  preserving archive folder paths.
- System theme follows the operating system's light/dark preference, including
  preference changes while Driftleaf is open.
- Theme selection now includes the four new color themes in addition to System,
  Light, and Dark.
- Added a link on the vault-creation screen to the community
  [Driftleaf-Templates repository](https://github.com/AetherAssembly/Driftleaf-Templates).

### Documentation

- Added a database guide covering database creation, CSV/JSON imports, editable
  tables, formulas, relations, limitations, and backup considerations.
- Updated architecture and recovery documentation for encrypted database
  storage, vault health checks, and database recovery limitations.
- Added standalone Markdown copies and additional template ideas under
  `vault-templates/`; these are not bundled in or registered by the app.

### Fixed

- Selected notes and databases now have a visible sidebar highlight.
- Vault-template repository links open in the system browser instead of a
  secondary Electron window.
- Set the Linux desktop-file identity explicitly so Wayland can associate
  Driftleaf windows with the installed application icon.
- Added dark-theme styling so manually selected Dark mode and System mode on a
  dark OS preference render with the dark color palette.

## [0.3.1] - 2026-10-06

### Security

- Resolved npm audit findings by updating the affected `brace-expansion`
  dependency and overriding the vulnerable transitive `@electron/get`
  dependency, avoiding its vulnerable `global-agent`, `roarr`, and `sprintf-js`
  dependency chain. The fixes address:
  - [`brace-expansion` quadratic-time expansion (GHSA-q2hr-2g5m-vwhr)](https://github.com/advisories/GHSA-q2hr-2g5m-vwhr)
  - [`brace-expansion` nested-group recursion (GHSA-qhr7-859c-m2p7)](https://github.com/advisories/GHSA-qhr7-859c-m2p7)
  - [`brace-expansion` comma-part recursion (GHSA-6j4f-fj2g-mc7p)](https://github.com/advisories/GHSA-6j4f-fj2g-mc7p)
  - [`sprintf-js` unbounded precision denial of service (GHSA-hp3w-g68c-fv3c)](https://github.com/advisories/GHSA-hp3w-g68c-fv3c)

## [0.3.0] - 2026-08-31

Project-wide bug audit covering the vault/crypto/search data layer, IPC and app
lifecycle, and the React renderer. Every finding below was verified against the
actual fixed code (typecheck, lint, full build, and a targeted smoke test
exercising the vault module directly), not just reviewed.

### Security

- **Path traversal on `folders.delete`:** the handler never validated
  `folderPath`, so a renderer-supplied `..`-laden path could trigger a
  recursive, forced delete of arbitrary directories outside the vault.
  Fixed in `src/main/vault.ts`.
- **Path traversal on `createNote`/`moveNote`/`renameFolder`:** these skipped
  the same `validateFolderPath()` guard every other folder mutator already
  used, allowing a crafted `folderPath` to write or move encrypted files
  outside the vault sandbox. `renameFolder` now validates both the old and
  new path.
- **`.driftleaf` as a folder name:** nothing stopped a user from creating a
  folder named `.driftleaf` (the vault's own config directory name) via the
  normal UI; the reconcile pass silently and permanently dropped every note
  filed under it on the next unlock. Now rejected as a reserved name.
- **Import path allowlist:** `notes.import` accepted any renderer-supplied
  file path, not just ones returned by the native file picker. It now only
  imports paths from that session's most recent `vault:pickImportFiles`
  result (single-use).
- **Vault key not wiped on lock:** `vault:lock` dropped the reference to the
  AES-256 key without zeroing the buffer first, leaving raw key material in
  memory after "locking" the vault. The buffer is now explicitly zeroed.

### Fixed

- **Case-insensitive filename collisions destroyed notes:** `uniqueFileName`
  compared candidate filenames case-sensitively, but Windows and default
  macOS filesystems are case-insensitive — creating or renaming a note to a
  title differing only in case from an existing one silently overwrote it.
  Comparison is now case-insensitive.
- **`renameFolder`/`moveNote` could desync manifest from disk:** both mutated
  in-memory state *before* the physical disk operation, so a failure (a
  name collision, a permissions error) left the manifest pointing at a
  folder/file that was never actually moved. Both now do the disk operation
  first, with rollback (including a best-effort move-back) on a subsequent
  manifest-write failure. `renameFolder` also now rejects renaming onto an
  already-existing folder name instead of leaving `fs.rename` to fail midway.
- **`createNote` didn't roll back on manifest-write failure:** unlike
  `deleteNote`/`deleteFolder`, a failed `writeManifest` after a successful
  file write left the note visible in-memory for the rest of the session
  with no manifest record, so a later crash caused `reconcileVault()` to
  "recover" it under a brand-new id, discarding the original.
- **No locking around manifest writes:** concurrent vault-mutating IPC calls
  (e.g. an in-flight autosave racing a delete) could interleave their
  read-modify-write of the manifest and lose or resurrect a change. All
  mutating operations are now serialized through a per-session queue in
  `src/main/ipc.ts`.
- **`.md` import silently mangled non-UTF-8 files:** `readFile(path,
  "utf-8")` replaces invalid byte sequences instead of throwing, so a
  non-UTF-8 `.md` file (e.g. UTF-16 from Notepad) "imported successfully"
  as garbled content. Import now decodes strictly and reports the file as
  skipped instead.
- **Zip import had no size/entry-count guard:** a crafted or corrupted
  `.zip` could claim a huge decompressed size or entry count with a small
  compressed footprint. Added a 20,000-entry cap and a 20MB per-entry cap,
  checked from the archive's own uncompressed-size header before any data
  is actually decompressed.
- **One corrupted note broke search for the entire vault:** `buildIndex`
  used `Promise.all` over per-note decryption, so a single dangling or
  corrupted note rejected the whole batch. Now uses `Promise.allSettled` so
  search stays available for every other note, matching the app's existing
  per-note corruption guarantee for reads.
- **A failed unlock could leave a "live" vault session internally:**
  `openSession` assigned `session.vault`/`session.index` before indexing
  had actually succeeded, so a `buildIndex` failure left the main process
  holding a valid, unlocked vault + key even though the renderer was told
  the unlock failed and returned to the lock screen.
- **`ipcMain.handle` crashed the app on macOS window recreation:** closing
  the only window on macOS doesn't quit the app; reopening it via the dock
  icon called `registerIpcHandlers()` again, and `ipcMain.handle` throws on
  a duplicate channel registration. Registration is now idempotent; dialogs
  repoint to the newly created window instead.
- **Global shortcut called methods on a destroyed window:** the quick-capture
  hotkey (`Ctrl/Cmd+Shift+N`) closed over the `BrowserWindow` that existed
  when it was registered; closing that window on macOS and then pressing
  the shortcut threw. It's now registered once at startup and looks up the
  live window at call time. Its registration result is also checked and
  logged on failure (e.g. the shortcut already being claimed by another app).
- **Inconsistent error translation:** `vaultHasPassphrase`, `notesRead`, and
  `settingsPatch` bypassed the `friendlyError()` translation every other fs-
  touching handler gets, leaking raw Node error messages (and absolute
  paths) to the renderer on the same failure modes (missing vault folder,
  permissions) that are handled gracefully everywhere else.
- **`settings.json` had a lost-update race and a non-atomic write:**
  concurrent `settings.patch()` calls could silently discard one another's
  changes, and a process kill mid-write could leave the file truncated,
  silently resetting all settings to defaults on next read. Patches are now
  serialized and written via the same atomic temp-file+rename pattern the
  vault already uses. `autosaveIntervalMs`/`editorFontSizePx` are also now
  clamped to the same bounds the Settings UI enforces.
- **A shared autosave timer silently dropped edits:** content-save and
  title-rename-save shared one debounce timer, so editing the title and
  then quickly editing the body (or vice versa) cancelled whichever hadn't
  fired yet — with no error and no indication the edit was lost. Each now
  has its own timer, and switching notes, creating a note, opening the
  daily note, and locking the vault all flush any pending write first
  instead of dropping it. Deleting a note now cancels (rather than
  flushes) its own pending writes.
- **Stale closures in `handleMoveNote`/`handleRenameFolder`:** both read
  `selectedNote`/`selectedFolder` from the closure captured at call time;
  if the user navigated to a different note while a move/rename was still
  in flight, the response could snap the editor back to the note they'd
  already left. Fixed with a ref for the current selection and functional
  state updaters.
- **Search results could render out of order:** a slower, earlier query
  could resolve after a faster, later one and overwrite fresher results
  on screen. Responses now carry a request id and are only applied if still
  current.
- **Ctrl+K could stack the command palette on other open modals:** the
  shortcut only checked that the vault was unlocked, not that Settings,
  Quick Capture, the move-note modal, or the welcome modal weren't already
  open.
- **No-recovery-passphrase warning bypassable on retry:** the
  acknowledgment from confirming "I understand, create vault" wasn't reset
  when the passphrase field was edited afterward (e.g. after a failed
  create attempt), so a differently-typed passphrase could be submitted
  without ever showing the warning for it.
- **`focusTrap.ts` was unused and had a bug:** `deactivate()` checked for an
  explicit `returnFocus` target but then always focused
  `previousActiveElement` instead, ignoring it. The hook also re-activated
  (re-capturing focus, re-running its initial-focus logic) on every render
  while active rather than only when it opened. Fixed and wired into
  CommandPalette, QuickCapture, and ContextMenu, which previously had no
  focus trapping at all — Tab could move focus into the sidebar/editor
  hidden behind them.
- **`scripts/tests/data-loss-integration.mjs` had a broken import path**
  pointing at a per-file compiled module that doesn't exist under this
  project's Vite build (which bundles into a single `dist-electron/main/
  index.js`); corrected the relative path.

### Changed

- **`@aetherAssembly/ui` bumped to `^1.0.3`:** the previous version shipped
  a `styles.css` containing only design-token declarations and no actual
  component rules, so every `Button`, `Card`, `Modal`, `Input`, and `Badge`
  rendered unstyled. 1.0.3 adds the missing component CSS.
- **openSUSE/OBS RPM builds:** electron-builder was bundling the full
  `better-sqlite3` source tree (the SQLite amalgamation, C++ addon source,
  and a shell script with a bad shebang) into every packaged build, not
  just the prebuilt binary it actually needs at runtime. This tripped
  rpmlint's badness threshold and aborted every openSUSE OBS build (15.6,
  16.0, Tumbleweed) while passing on Fedora's more permissive profile.
  Excluded `node_modules/better-sqlite3/deps/**` and `.../src/**` from all
  six `electron-builder/*.yml` configs, shrinking every platform's bundle.
- **Removed dead links to `PLAN.md`/`docs/PUBLISHING.md`:** both moved out
  of the repo. `.github/CONTRIBUTING.md`'s roadmap references now point to
  open issues/discussions; `docs/ARCHITECTURE.md`'s two milestone citations
  were reworded to stand on their own.

## [0.2.1] - 2026-08-28

### Added

- **Native SQLite packaging:** Electron Builder now unpacks the
  `better-sqlite3` native module for stable and beta builds on Linux, macOS, and Windows.
- **License metadata:** package and lockfile metadata now identify the project as
  `AGPL-3.0-or-later`.
- **Installation documentation:** new `docs/INSTALLATION.md` documents package
  installation, architecture-specific downloads, repository setup, and download
  verification for Linux, macOS, and Windows.
- **RPM packaging:** added an architecture-aware RPM spec for x86_64 and aarch64,
  including the Electron application bundle, desktop launcher, icon, executable
  symlink, and license files. Added RPM lint filters and an OBS download service
  configuration for Driftleaf release artifacts.

### Changed

- **Search database loading:** the main-process search index now loads
  `better-sqlite3` through Node's `createRequire`, while Vite externalizes all
  `better-sqlite3` subpaths for reliable Electron native-module resolution.
- **Release channels:** stable Linux, macOS, and Windows configurations now
  explicitly publish on the stable channel.
- **Package metadata:** Debian and RPM configurations now include the Driftleaf
  synopsis and description, and macOS DMG builds include the project EULA.
- **Beta packaging:** beta Linux, macOS, and Windows configurations now unpack
  the native SQLite module and include the relevant package metadata.

### Fixed

- **Native module resolution:** corrected bundling and runtime loading so the
  `better-sqlite3` dependency remains available to packaged Electron builds.

## [0.2.0] - 2026-08-26

### Added

- **Search performance instrumentation:** detailed timing metrics for search index build
  (decrypt phase, insert phase, per-note average) and query latency. Enable with
  `DEBUG_SEARCH=1` environment variable for console logging. Metrics tracked in
  `src/main/search.ts` and `src/main/ipc.ts`.
- **Test vault generator:** new CLI tool (`scripts/generateTestVault.ts`) to create
  reproducible test vaults with N notes (100, 500, 1000, 5000+) for performance
  benchmarking. Usage: `npx ts-node scripts/generateTestVault.ts 1000 /tmp/test-vault`.
- **Performance benchmarking guide:** comprehensive documentation at `docs/PERFORMANCE.md`
  with methodology, baseline metrics, expected improvements, and troubleshooting steps.
- **Data loss safeguard testing:** new test suite in `scripts/tests/` (data-loss.js and
  data-loss-integration.mjs) for verifying atomic writes, crash safety, reconciliation,
  encryption, and corruption detection. Comprehensive testing documentation at
  `docs/DATA_LOSS_TESTING.md` verifying all safeguards (atomic writes, crash-safe
  operation ordering, vault reconciliation, AES-GCM auth tags, canary file checks).
  PLAN.md milestone 16 completed.
- **GitHub community configuration:** complete `.github/` folder with issue templates
  (bug reports, feature requests), pull request template, contributor guidelines
  (CONTRIBUTING.md), code of conduct (CODE_OF_CONDUCT.md), security policy
  (SECURITY.md), funding configuration (FUNDING.yml), automated PR checks workflow
  (pr-checks.yml), and Dependabot configuration for weekly dependency updates.
- **Keyboard navigation in sidebar:** arrow keys (Up/Down) to navigate notes list, Enter to
  open, Escape to clear search. Visual focus indicator (subtle background + left border)
  distinguishes keyboard focus from selection. Works in both folder notes and search results.
- **Accessibility improvements:** ARIA labels on all interactive elements (buttons, folders,
  notes, context menus). Context menu role set to `role="menu"` with `role="menuitem"` on
  items. Folder buttons use `role="treeitem"` with `aria-expanded`. All elements properly
  labeled for screen reader navigation.
- **Visible keyboard focus indicators:** global `:focus-visible` styles (2px primary color
  outline with 2px offset) applied to all buttons, inputs, textareas, and ARIA roles. Tab
  navigation now visually clear throughout the entire UI.
- **Focus trap utility:** new `src/renderer/lib/focusTrap.ts` for managing modal focus —
  ensures focus stays within modal, cycles with Tab, closes on Escape, and returns focus to
  the triggering element on dismiss. Ready for use in modal components.

### Changed

- **Search index build optimized for speed:** decryption of notes now runs in parallel via
  `Promise.all()` instead of sequential loop, reducing I/O blocking. Expected improvement:
  2–3× faster on large vaults (1000+ notes). Inserts remain serial (SQLite single-threaded)
  but wrapped in a single transaction for ~10–20% additional speedup.
- **Incremental search reindex faster:** `reindexNote()` now uses atomic `REPLACE INTO`
  instead of DELETE + INSERT pair, cutting per-note update overhead by ~50%.
- **Save status visibility:** font size increased from 0.8em to 1em, opacity from 0.5 to
  0.8. Layout updated to flex with gap for visual icons (checkmark for "Saved", hourglass
  for "Saving…").
- **Disabled element visual feedback:** `cursor: not-allowed` applied to all disabled
  buttons and folder items in modals. Move modal's current-folder state now uses
  `cursor: not-allowed` instead of `default` for clarity.

### Fixed

- **Keyboard focus management in notes list:** sidebar now properly tracks keyboard focus
  separately from selected note, allowing arrow-key navigation without changing selection.
  Focused note rendered with distinct visual state.

### Documentation

- **README rewritten for end-users:** new README focuses on benefits, getting started,
  keyboard shortcuts, and data protection rather than technical implementation. Developer
  setup moved to a separate "For Developers" section. Includes direct download links for
  each platform and clear explanations of private, encrypted-by-default model.
- **CONTRIBUTING guide:** comprehensive contributor documentation covering setup,
  development workflow, code style, critical areas (vault, search, IPC), testing
  requirements, and PR process. Includes emphasis on data loss prevention for vault changes.
- **Data loss testing documentation:** `docs/DATA_LOSS_TESTING.md` provides detailed
  verification of all crash-safety mechanisms: atomic writes, operation ordering, vault
  reconciliation, AES-GCM auth tags, canary file checks, and path validation.

## [0.1.0-beta.1] - 2026-07-20

### Added

- **Vault resilience:** atomic writes (temp file + `rename()`) for every note and manifest
  write, so a crash or power loss mid-write can't leave a half-written file. Multi-step
  operations (write-then-record, rename-then-record, drop-then-delete) are ordered so a
  crash between the two steps only ever produces a safe, self-healable mismatch.
  `reconcileVault()` runs automatically on every unlock, cross-checks the manifest against
  what's actually on disk, and repairs dangling entries and orphaned files. AES-GCM's auth
  tag gives corruption detection on read for free — a damaged note is reported as corrupted
  rather than silently returning garbage or crashing.
- **Encrypted filenames retain their title:** notes are now stored on disk as
  `<Title>.md.enc` instead of an opaque `<uuid>.enc`, like any other encrypted file keeping
  its name with the extension changed. Filenames stay in sync with the title on rename/move,
  with automatic collision suffixing (`" (2)"`) and filesystem-safe sanitization. Vaults
  created before this feature existed are migrated to the new scheme automatically on next
  unlock.
- **Import from `.md` and `.zip`:** a new "Import" button (sidebar + command palette) opens
  a native file picker. `.md` files import as a note titled from the filename; `.zip`
  archives are walked at any depth, recreating the archive's internal folder structure as
  vault folders and importing every `.md` file found. Zip-slip protected; one bad file or
  entry doesn't abort the rest of the batch.
- **Passphrase recovery decision:** vault creation with a passphrase is gated behind an
  explicit confirmation modal stating there is no password reset, plus a full recovery
  writeup in `docs/RECOVERY.md`.
- **In-app documentation:** a first-run welcome modal, and a "Welcome to Driftleaf" note
  auto-created in every new vault covering shortcuts, markdown syntax, and the encryption
  model.
- **Stretch features:** a global quick-capture hotkey (`Ctrl+Shift+N`, works even when the
  window isn't focused), a keyboard-first command palette (`Ctrl+K`), and daily notes
  (dated notes in a `Daily` folder).
- **Error handling:** empty vault/folder messaging, friendly disk-full/permission-denied
  errors surfaced from the main process, and a React error boundary so an unexpected crash
  shows a recoverable dialog instead of a blank window.
- **Packaging:** per-platform electron-builder configs (`electron-builder/linux.yml`,
  `macos.yml`, `windows.yml`, each with a `:beta` variant building under a distinct app id
  so a beta build can install side-by-side with stable) and matching `package:*`/`publish:*`
  npm scripts, mirroring Before-Its-Gone's build process. A full custom Windows NSIS
  installer flow (EULA, AGPL license page, welcome/finish pages) and a proper app icon.
  `.github/workflows/build.yml` builds unsigned artifacts for Linux/macOS/Windows on tagged
  releases (`vX.Y.Z`, `-alpha-N`, `-beta-N`) cut from `main`/`dev`.
