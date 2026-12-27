# Driftleaf

**So your thoughts don't drift.**

[![CI](https://img.shields.io/github/actions/workflow/status/AetherAssembly/Driftleaf/ci.yml?label=CI)](https://github.com/AetherAssembly/Driftleaf/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/AetherAssembly/Driftleaf?label=stable)](https://github.com/AetherAssembly/Driftleaf/releases/latest)
[![OBS Build Status](https://build.opensuse.org/projects/home:aster1630/packages/Driftleaf/badge.svg?type=default)](https://build.opensuse.org/package/show/home:aster1630/Driftleaf)
[![Copr build status](https://copr.fedorainfracloud.org/coprs/aster1630/Driftleaf/package/driftleaf/status_image/last_build.png)](https://copr.fedorainfracloud.org/coprs/aster1630/Driftleaf/package/driftleaf/)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

A private, local-first notes app for your desktop. Your branch stays on your computer, encrypted, organized, and yours. No accounts or cloud sync. The only requests Driftleaf makes on its own are an optional check for new releases and announcements at startup, which one setting turns off. Just you and your thoughts.

![Driftleaf's editor showing a note with inline Markdown formatting](docs/screenshots/editor.png)

## Why Driftleaf?

- **Truly private** - All notes are encrypted on your disk. Driftleaf developers never see your data.
- **You own it** - No accounts to create, no cloud lock-in. Your branch is just a folder on your computer.
- **Fast & responsive** - Everything runs locally. No waiting for the cloud or dealing with sync conflicts.
- **Make it yours** - Add a display name and custom greetings to the empty workspace, then customize the global accent color and CSS.
- **Write anywhere** - Headings, bold, links, math, and more render inline as you type, with raw Markdown a toggle away in Source mode. Code blocks are syntax highlighted, and Mermaid fences render diagrams.
- **Connected notes** - Link notes with `[[Note title]]` or embed one inline with `![[Note title]]`. Focus mode hides the sidebar and dims other lines; typewriter scrolling is an Editor setting.
- **Images and files, encrypted too** - Paste or attach an image or file and it is encrypted into the branch with your notes. Driftleaf never loads images from the web.
- **Hard to lose things** - Encrypted note history lets you restore earlier saves, while configurable Trash retention keeps deleted items recoverable. Writes are atomic and checked on every unlock.
- **Easy to leave** - Export the whole branch as a `.zip` containing plain Markdown, CSV/JSON, and attachment files that need nothing from Driftleaf to read.
- **Keyboard first** - Power users can do everything with keyboard shortcuts. Tab through everything, search instantly, capture thoughts without reaching for the mouse.
- **Accessible** - Built for everyone, with screen reader support and clear keyboard navigation.

## Getting Started

### Download & Install

Get the latest release for your platform:

- **Linux**: [.AppImage, .deb, or .rpm](https://github.com/AetherAssembly/Driftleaf/releases), or `driftleaf-bin` on the AUR for Arch Linux
- **macOS**: [.dmg](https://github.com/AetherAssembly/Driftleaf/releases)
- **Windows**: [Installer](https://github.com/AetherAssembly/Driftleaf/releases)
- **Android** (testing): the `.apk` on the [releases page](https://github.com/AetherAssembly/Driftleaf/releases), once a release includes one

See [docs/INSTALLATION.md](docs/INSTALLATION.md) for package repository setup,
architecture-specific downloads, verification, and platform-specific installation notes.

### First Time Using Driftleaf

1. **Create a branch** - This is where all your notes live. Choose a starting template or a blank branch, then set a strong passphrase you'll remember (there's no password reset).
2. **Create folders** - Organize your notes however you like.
3. **Start writing** - Create notes in Markdown. Formatting renders inline as you type; switch to Source mode anytime to see the raw Markdown.
4. **Search** - Use **Ctrl+K** to jump to any note by title or content, or to run a command.

### Essential Keyboard Shortcuts

| Shortcut                              | What it does                                     |
| ------------------------------------- | ------------------------------------------------ |
| **Ctrl+K** (Cmd+K on Mac)             | Find a note by title or content, or run a command |
| **Ctrl+F** (Cmd+F on Mac)             | Find and replace in the open note                |
| **Ctrl+Shift+N** (Cmd+Shift+N on Mac) | Capture a quick note (works even when minimized) |
| **Arrow Keys**                        | Navigate your notes and folders                  |
| **Tab**                               | Move between sections (sidebar, notes, editor)   |
| **Escape**                            | Close search, close modals, back up              |

### Link Your Notes

Type `[[Note title]]` in a note to link to another note. Add an alias with
`[[Note title|display text]]`, or use a folder-qualified target such as
`[[Projects/Driftleaf]]` when titles aren't unique. Links are clickable in the editor;
open **Graph** in the sidebar to explore connections, and linked notes show
their backlinks above the editor. Link data is derived from decrypted note
content in memory while the branch is unlocked; graph data is not persisted.
The graph can show the whole branch or focus on the selected note, and the editor
also surfaces unlinked mentions that may be worth turning into links.

### Live Markdown Preview

The editor renders Markdown as you type. In addition to headings, links, and
formatting, it supports KaTeX math (`$...$` inline and `$$...$$` for display
math), Mermaid diagrams in `mermaid` fenced code blocks, and note transclusion
with `![[Note title]]`. Select **Focus** to hide the sidebar and dim all but the
current line. Enable **Typewriter scrolling** in **Settings → Editor** to keep
that line centered while Focus mode is active.
See [docs/EXAMPLES.md](docs/EXAMPLES.md#markdown-live-preview) for examples and
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#notes-links-and-search) for rendering
and privacy details.

### Accessibility

Driftleaf works great with screen readers and keyboard-only navigation:

- Navigate everything with Tab and arrow keys
- Clear focus indicators on every interactive element
- Full screen reader support
- Focus automatically moves to dialogs and returns when you close them

### Importing Notes and Databases

Use **+ Database** to create an editable database in the current folder, or use **Import** to bring in Markdown notes (`.md`), database files (`.csv` or `.json`), ZIP exports containing these files, Google Keep Takeout ZIPs, or Evernote exports (`.enex`). CSV and database JSON imports become encrypted Driftleaf databases with a table view; ZIP folder paths are preserved. ENEX imports preserve note HTML and import embedded resources as encrypted attachments. Google Keep imports preserve checklists and labels and encrypt available attachments. Imports have size limits (for example 20 MiB per Markdown, CSV, or JSON file, and 2 GiB of attachments per import); see [docs/DATABASES.md](docs/DATABASES.md#import-a-database). Notion exports commonly include CSV database files alongside Markdown pages.

Databases can have saved Table, Board, and Calendar views, with sorting,
grouping, text filters, and a selected date property. View settings are stored
encrypted with the database.

Open **Canvas** in the sidebar to arrange note cards and database-view
shortcuts into named spatial workspaces per branch. Create, rename, switch, or
delete canvases from the canvas toolbar. Card positions and references are
encrypted with the branch metadata.

Driftleaf can also run local JavaScript extensions from the **Extensions**
button. Extensions run in isolated windows with network access disabled; note
graph, and selected-database access are separate permissions, off by default.
The gallery includes small examples and browses stable community extension and
template releases inside the app. Extension code and grants are stored inside
the encrypted branch. See
[docs/EXTENSIONS.md](docs/EXTENSIONS.md) before installing third-party code.

Choose System, Light, Dark, Aquatic, Mossy, Sunset, or Space in Settings to change the app's appearance.
The Settings screen also shows the app version and update status. Windows
installer builds can download and install updates in-app; Linux and unsigned
macOS builds detect new releases and link to manual downloads. See
[docs/UPDATES.md](docs/UPDATES.md).

Imported CSVs preserve their current cell values, but CSV exports do not contain Notion formula definitions. Add formula properties in the database table after import. Formula properties support Notion-style `prop("Property")` references, arithmetic/comparison/logical operators, and common functions such as `if`, `empty`, `contains`, `round`, `dateAdd`, and `dateBetween`; this is not full Notion formula-language parity. Relations between separately imported Notion databases are not connected automatically and need to be recreated in Driftleaf.

See [docs/DATABASES.md](docs/DATABASES.md) for supported formats, editing tables, formulas, relations, and backup details.

## Protecting Your Data

### Your Passphrase is Your Security

Driftleaf encrypts everything with your passphrase. There's no way to reset a forgotten passphrase - if you lose it, your notes are gone forever. **Write your passphrase down somewhere safe when you create a branch.**

For more details on security and recovery, see [docs/RECOVERY.md](docs/RECOVERY.md).

You can change the passphrase from **Settings → Branch** while the branch is unlocked, and set the branch to lock itself after a period without input. Changing the passphrase is quick because it re-seals the existing key instead of re-encrypting your notes; [docs/RECOVERY.md](docs/RECOVERY.md#changing-your-passphrase) explains what that means for old backups.

### Deleted Something?

Deleted notes and databases go to **Trash** in the sidebar and remain recoverable for the retention period selected in **Settings → Data**.

### Sync and Mobile

Driftleaf has no built-in sync. An Android app is in testing; branches move between it and your computers as encrypted backups, as [docs/SYNC.md](docs/SYNC.md#is-there-a-mobile-app) explains. If you keep a branch in Syncthing, Dropbox, or similar, read [docs/SYNC.md](docs/SYNC.md) first: it works only with one device open at a time.

### Getting Your Notes Out

**Settings → Branch → Diagnostics & Branch Health → Export unencrypted copy** creates a dated `.zip` containing every note as Markdown, every database as CSV and JSON, and every attachment as an ordinary file. The archive can be opened with standard ZIP tools; it is not encrypted.

To export one open note, use **Export open note to PDF…** from the
Ctrl/Cmd+K command palette. The note's text and structure (headings, lists, tables, code,
links) are rendered and opened in the system print dialog, where you can save it
as a PDF. Images, embedded media, math, and diagrams are not included.

### Backing Up Your Branch

Your branch is just a folder on your computer. From **Settings → Diagnostics & Branch Health → Create backup**, choose a destination outside the branch. Driftleaf creates a dated copy (including the hidden `.driftleaf/` directory) without overwriting existing backups. For resilience against device failure, store it on an external drive or another computer. You can verify a copied backup from the same screen; verification asks for the passphrase when needed and does not modify the backup. To restore, copy the backup folder back.

---

## For Developers

### Building from Source

Want to help develop Driftleaf or build it yourself? Take a look at [DEVELOPMENT.md](docs/DEVELOPMENT.md) for a more indepth breakdown, including needed build dependencies.

**Setup:**

One dependency, `@aetherAssembly/ui`, is published to GitHub Packages, which requires a GitHub personal access token (classic, with only the `read:packages` scope) even for public packages. Every other dependency comes from the public npm registry. To build without a token, see [Building without a GitHub token](docs/DEVELOPMENT.md#building-without-a-github-token).

```sh
# ~/.npmrc (once, not per-project)
//npm.pkg.github.com/:_authToken=<your-token>
```

Then:

```sh
npm install
npx tauri dev      # launch the app in development mode
npm run build      # typecheck + build bundles (no packaging)
npm run lint       # run eslint
npm run typecheck  # run tsc --noEmit
```

**Debugging search performance:**

```sh
node --experimental-strip-types --loader ./scripts/tests/typescript-loader.mjs scripts/perf/search-benchmark.mjs
```

This times indexing and searching generated branches with the Node reference implementation. It does not measure the Rust backend the app uses. See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#debugging-the-node-reference-search) for details.

**Packaging for distribution:**

```sh
npm run package:tauri                       # this platform's native bundles (deb+rpm on Linux)
npm run package:tauri -- --bundles appimage # Linux: AppImage only
npm run package:tauri -- --bundles dmg      # macOS: dmg
npm run package:tauri -- --bundles nsis     # Windows: installer
```

### Technical Details

- **Stack**: Tauri 2 + an in-process Rust storage backend + React 19, Vite, and TypeScript.
  The desktop app does not bundle or run Node.js. Node remains a development and test
  dependency. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#desktop-shell-and-storage-backend).
- **Storage**: Encrypted markdown files (scrypt + AES-256-GCM) per folder-based branch
- **Search**: SQLite FTS5 index, rebuilt on unlock
- **Safety**: Atomic, fsynced writes + consistency checks on every unlock

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for an overview of branch storage, encryption, privacy, and the internal API terminology.

## License

AGPL-3.0-or-later - see [LICENSE](LICENSE).
