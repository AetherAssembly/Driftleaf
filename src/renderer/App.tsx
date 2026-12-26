import { draftWrites } from "./lib/draft-writes";
import { isAndroid, onAppPause, onAppResume, onBack, onCaptureRequest, takeCaptureRequest } from "./lib/android";
import { COMPACT_LAYOUT_QUERY, useMediaQuery } from "./lib/useMediaQuery";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { UnlockScreen } from "./components/UnlockScreen";
import { Sidebar } from "./components/Sidebar";
import { Editor } from "./components/Editor";
import { SettingsModal } from "./components/SettingsModal";
import { MoveNoteModal } from "./components/MoveNoteModal";
import { WelcomeModal } from "./components/WelcomeModal";
import { QuickCapture } from "./components/QuickCapture";
import { VaultToolsModal } from "./components/VaultToolsModal";
import { GraphView } from "./components/GraphView";
import { CommandPalette, type Command } from "./components/CommandPalette";
import { ExtensionsModal } from "./components/ExtensionsModal";
import { UpdateBanner } from "./components/UpdateBanner";
import { AnnouncementBanner } from "./components/AnnouncementBanner";
import { CanvasView } from "./components/CanvasView";
import { TrashModal } from "./components/TrashModal";
import { AttachmentsModal } from "./components/AttachmentsModal";
import { releaseAttachments } from "./lib/attachments";
import { backlinksFor, unlinkedMentionsFor } from "../shared/note-links";
import type {
  AnnouncementItem,
  AppSettings,
  BranchPersonalization,
  CanvasState,
  CommunityReleaseItem,
  DatabaseMeta,
  ExtensionPermission,
  ExtensionSample,
  ExtensionSummary,
  NoteMeta,
  NoteGraph,
  SearchResult,
  UpdateStatus,
  VaultRecoveryReport,
} from "../shared/ipc";
import { DEFAULT_BRANCH_PERSONALIZATION } from "../shared/personalization";
import { validateCustomCss } from "../shared/theme-customization";

const DatabaseView = lazy(() =>
  import("./components/DatabaseView").then((module) => ({ default: module.DatabaseView })),
);

const WELCOMED_KEY = "driftleaf:welcomed";
const DAILY_FOLDER = "Daily";
const DEFAULT_GREETING_LINES = [
  "A fresh page is a small beginning.",
  "Take it one note at a time.",
  "Good ideas find their way here.",
  "Make room for what matters today.",
];

function mixAccent(hex: string, amount: number): string {
  const channels = [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
  return `#${channels
    .map((channel) => Math.round(channel * (1 - amount)).toString(16).padStart(2, "0"))
    .join("")}`;
}

function accentForeground(hex: string): string {
  const channels = [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
  const luminance = channels
    .map((channel, index) => {
      const value = channel / 255;
      const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      return linear * [0.2126, 0.7152, 0.0722][index];
    })
    .reduce((sum, channel) => sum + channel, 0);
  return (luminance + 0.05) / 0.05 > 1.05 / (luminance + 0.05) ? "#111111" : "#ffffff";
}

function applyTheme(
  theme: AppSettings["theme"],
  accentColor: string | null,
  customCss: string,
) {
  const prefersDark =
    theme === "dark" ||
    (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  const resolvedTheme =
    theme === "system" ? (prefersDark ? "dark" : "light") : theme;
  const root = document.documentElement;
  root.setAttribute("data-theme", resolvedTheme);
  root.style.colorScheme = resolvedTheme === "light" ? "light" : "dark";

  let accentStyle = document.getElementById("driftleaf-accent-css");
  if (accentColor) {
    if (!(accentStyle instanceof HTMLStyleElement)) {
      accentStyle = document.createElement("style");
      accentStyle.id = "driftleaf-accent-css";
      document.head.append(accentStyle);
    }
    accentStyle.textContent = `:root {
  --ae-color-primary: ${accentColor};
  --ae-color-primary-hover: ${mixAccent(accentColor, 0.1)};
  --ae-color-primary-active: ${mixAccent(accentColor, 0.2)};
  --ae-color-primary-fg: ${accentForeground(accentColor)};
  --ae-color-border-focus: ${accentColor};
}`;
  } else {
    accentStyle?.remove();
  }

  let safeCss = "";
  try {
    safeCss = validateCustomCss(customCss);
  } catch {
    // Persistence validation normally prevents this, but never let stale or malformed
    // settings stop theme application or crash the renderer.
  }
  let style = document.getElementById("driftleaf-custom-css");
  if (!safeCss) {
    style?.remove();
    return;
  }
  if (!(style instanceof HTMLStyleElement)) {
    style = document.createElement("style");
    style.id = "driftleaf-custom-css";
    document.head.append(style);
  }
  style.textContent = safeCss;
  style.remove();
  document.head.append(style);
}

function dailyGreeting(lines: string[]): string {
  const messages = [...DEFAULT_GREETING_LINES, ...lines];
  const today = new Date();
  const day = Math.floor(
    Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) / 86_400_000,
  );
  return messages[day % messages.length];
}

function todayNoteTitle(): string {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function describeRecovery(report: VaultRecoveryReport): string | null {
  const parts: string[] = [];
  if (report.recoveredOrphans.length > 0) {
    parts.push(`recovered ${report.recoveredOrphans.length} note(s) missing from the index`);
  }
  if (report.renamedLegacy.length > 0) {
    parts.push(`renamed ${report.renamedLegacy.length} note file(s) to match their title`);
  }
  if (report.removedDangling.length > 0) {
    parts.push(
      `removed ${report.removedDangling.length} stale entr${report.removedDangling.length === 1 ? "y" : "ies"}`,
    );
  }
  if (parts.length === 0) return null;
  return `Branch self-check: ${parts.join(", ")}.`;
}

const SEARCH_DEBOUNCE_MS = 200;

export default function App() {
  const [unlocked, setUnlocked] = useState(false);
  const [folders, setFolders] = useState<string[]>([""]);
  const [notes, setNotes] = useState<NoteMeta[]>([]);
  const [databases, setDatabases] = useState<DatabaseMeta[]>([]);
  const [noteGraph, setNoteGraph] = useState<NoteGraph>({
    nodes: [],
    edges: [],
    unlinkedMentions: [],
  });
  const [canvasState, setCanvasState] = useState<CanvasState>({
    canvases: [{ id: "", name: "Workspace", items: [] }],
    activeCanvasId: "",
  });
  const [pdfPrint, setPdfPrint] = useState<{ title: string; html: string } | null>(null);
  const [selectedFolder, setSelectedFolder] = useState("");
  const [selectedNote, setSelectedNote] = useState<NoteMeta | null>(null);
  const [selectedDatabaseId, setSelectedDatabaseId] = useState<string | null>(null);
  const [graphOpen, setGraphOpen] = useState(false);
  const [canvasOpen, setCanvasOpen] = useState(false);
  const [extensionsOpen, setExtensionsOpen] = useState(false);
  const [extensions, setExtensions] = useState<ExtensionSummary[]>([]);
  const [extensionSamples, setExtensionSamples] = useState<ExtensionSample[]>([]);
  const [communityItems, setCommunityItems] = useState<CommunityReleaseItem[]>([]);
  const [communityLoading, setCommunityLoading] = useState(false);
  const [communityError, setCommunityError] = useState<string | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>({
    state: "idle",
    currentVersion: "…",
    availableVersion: null,
    downloadUrl: null,
    checkedAt: null,
    message: "Checking update status…",
    automaticInstall: false,
  });
  const [announcement, setAnnouncement] = useState<AnnouncementItem | null>(null);
  const [content, setContent] = useState("");
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [settings, setSettings] = useState<AppSettings>({
    lastVaultPath: null,
    theme: "system",
    accentColor: null,
    customCss: "",
    editorFontSizePx: 15,
    autosaveIntervalMs: 500,
    typewriterScrolling: false,
    autoLockMinutes: 0,
    checkUpdatesAutomatically: true,
    noteHistoryLimit: 10,
    trashRetentionDays: 30,
  });
  const [personalization, setPersonalization] = useState<BranchPersonalization>(
    DEFAULT_BRANCH_PERSONALIZATION,
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [vaultToolsOpen, setVaultToolsOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [moveNoteId, setMoveNoteId] = useState<string | null>(null);
  const [showWelcome, setShowWelcome] = useState(false);
  const [quickCaptureOpen, setQuickCaptureOpen] = useState(false);
  const [quickCaptureText, setQuickCaptureText] = useState("");
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [attachmentsOpen, setAttachmentsOpen] = useState(false);
  const [trashCount, setTrashCount] = useState(0);
  const captureDraft = useRef<{ key: string; id: string | null } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Independent debounce timers share a durable-in-session draft queue. Failed
  // writes remain dirty, and flushing also waits for already-dispatched writes.
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const renameTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped on every dispatched search query; a response only gets applied if it's still the
  // most recent one in flight, so a slow early keystroke's results can't overwrite a faster
  // later keystroke's results if they resolve out of order.
  const searchRequestId = useRef(0);
  // Mirrors `selectedNote` for reading the *current* selection from inside an async
  // callback after an `await` — the `selectedNote` closure variable itself is only ever as
  // fresh as the render that created the callback.
  const selectedNoteRef = useRef<NoteMeta | null>(null);
  useEffect(() => {
    selectedNoteRef.current = selectedNote;
  }, [selectedNote]);
  // Bumped on every openNote() call; a read that resolves after a newer navigation has
  // already started is stale and must not overwrite what the user has since selected.
  const navigationId = useRef(0);

  // Bumped whenever the branch locks or unlocks. A refresh that was started under an earlier
  // value is dropped, so a slow response (or a "No branch is unlocked" rejection) arriving
  // after Lock cannot put the previous branch's names back on screen.
  const vaultEpoch = useRef(0);
  useEffect(() => {
    vaultEpoch.current += 1;
  }, [unlocked]);

  const refreshNoteGraph = useCallback(async () => {
    const epoch = vaultEpoch.current;
    try {
      const graph = await window.driftleaf.notes.graph();
      if (epoch === vaultEpoch.current) setNoteGraph(graph);
    } catch (err) {
      if (epoch !== vaultEpoch.current) return;
      showToast(err instanceof Error ? err.message : "Could not update note links");
    }
  }, []);

  const flushPendingWrites = useCallback(async (): Promise<boolean> => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (renameTimer.current) clearTimeout(renameTimer.current);
    try {
      await draftWrites.flush();
      setSaveStatus("saved");
      void refreshNoteGraph();
      return true;
    } catch (error) {
      setSaveStatus("idle");
      showToast(`Edits are still unsaved. Retry saving before leaving: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }, [refreshNoteGraph]);

  useEffect(() => window.driftleaf.events.onCloseCancelled(() => {
    document.body.inert = false;
  }), []);

  useEffect(() => window.driftleaf.events.onBeforeClose(async () => {
    document.body.inert = true;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (renameTimer.current) clearTimeout(renameTimer.current);
    try {
      await draftWrites.flush();
    } catch (error) {
      document.body.inert = false;
      throw error;
    }
  }), []);

  const refreshVaultState = useCallback(async () => {
    const epoch = vaultEpoch.current;
    let loaded;
    try {
      loaded = await Promise.all([
        window.driftleaf.notes.listFolders(),
        window.driftleaf.notes.list(),
        window.driftleaf.databases.list(),
        window.driftleaf.canvas.read(),
        window.driftleaf.trash.list(),
        window.driftleaf.personalization.read(),
      ]);
    } catch (error) {
      if (epoch !== vaultEpoch.current) return;
      throw error;
    }
    if (epoch !== vaultEpoch.current) return;
    const [folderList, noteList, databaseList, canvasList, trashList, branchPersonalization] = loaded;
    setFolders(folderList);
    setNotes(noteList);
    setDatabases(databaseList);
    setCanvasState(canvasList);
    setTrashCount(trashList.length);
    setPersonalization(branchPersonalization);
  }, []);

  useEffect(() => {
    if (unlocked) void refreshVaultState();
    void window.driftleaf.settings.read().then(setSettings);
  }, [unlocked, refreshVaultState]);

  useEffect(() => {
    let active = true;
    const unsubscribe = window.driftleaf.events.onUpdateStatus((next) => {
      if (active) setUpdateStatus(next);
    });
    void window.driftleaf.updates
      .status()
      .then((next) => {
        if (active) setUpdateStatus(next);
      })
      .catch((error: unknown) => {
        if (active) {
          setUpdateStatus((current) => ({
            ...current,
            state: "error",
            message: error instanceof Error ? error.message : String(error),
          }));
        }
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // Fetched once at startup alongside the update check (see main.rs); failures are silent
  // since a missed announcement isn't worth surfacing an error for.
  useEffect(() => {
    let active = true;
    const unsubscribe = window.driftleaf.events.onAnnouncementStatus((next) => {
      if (active) setAnnouncement(next);
    });
    void window.driftleaf.announcements
      .status()
      .then((next) => {
        if (active) setAnnouncement(next);
      })
      .catch(() => {});
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (unlocked) void refreshNoteGraph();
  }, [unlocked, refreshNoteGraph]);

  useEffect(() => {
    applyTheme(settings.theme, settings.accentColor, settings.customCss);
    if (settings.theme !== "system") return;

    const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
    const handleSystemThemeChange = () =>
      applyTheme("system", settings.accentColor, settings.customCss);
    systemTheme.addEventListener("change", handleSystemThemeChange);
    return () => systemTheme.removeEventListener("change", handleSystemThemeChange);
  }, [settings.theme, settings.accentColor, settings.customCss]);

  useEffect(() => {
    const head = document.head;
    const keepCustomCssLast = () => {
      const style = document.getElementById("driftleaf-custom-css");
      if (style && head.lastElementChild !== style) head.append(style);
    };
    const observer = new MutationObserver(keepCustomCssLast);
    observer.observe(head, { childList: true });
    return () => observer.disconnect();
  }, []);

  // Global hotkey (registered in main/index.ts) works even when the window wasn't focused.
  useEffect(() => {
    return window.driftleaf.events.onQuickCapture(() => {
      if (unlocked) setQuickCaptureOpen(true);
    });
  }, [unlocked]);

  // Android: the "Quick capture" app shortcut and text shared from other apps. A request
  // that arrives while the branch is locked waits in the activity until it is unlocked.
  useEffect(() => {
    if (!isAndroid || !unlocked) return;
    const take = () => {
      const text = takeCaptureRequest();
      if (text === null) return;
      setQuickCaptureText(text);
      setQuickCaptureOpen(true);
    };
    take();
    return onCaptureRequest(take);
  }, [unlocked]);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      // Exactly Ctrl/Cmd+K. With Shift or Alt held it is a different shortcut (Ctrl+Shift+K
      // deletes a line in the editor) and must not also toggle the palette.
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (!unlocked) return;
        // Don't stack the command palette on top of another already-open overlay — none of
        // these native/hand-rolled modals currently stop this window-level listener from
        // firing while they're focused.
        if (
          settingsOpen ||
          vaultToolsOpen ||
          moveNoteId ||
          quickCaptureOpen ||
          showWelcome ||
          extensionsOpen ||
          trashOpen ||
          attachmentsOpen
        )
          return;
        setCommandPaletteOpen((v) => !v);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [unlocked, settingsOpen, vaultToolsOpen, moveNoteId, quickCaptureOpen, showWelcome, extensionsOpen, trashOpen, attachmentsOpen]);

  // The shell hands dropped files to the page as ordinary HTML5 drops (see
  // disable_drag_drop_handler in src-tauri/src/main.rs). The editor turns those into
  // attachments; anywhere else, swallow the drop so the webview does not try to open the
  // file in place of the app.
  useEffect(() => {
    const swallowFileDrop = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      if (event.target instanceof Element && event.target.closest(".editor__codemirror")) return;
      event.preventDefault();
      if (event.type === "dragover") event.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", swallowFileDrop);
    window.addEventListener("drop", swallowFileDrop);
    return () => {
      window.removeEventListener("dragover", swallowFileDrop);
      window.removeEventListener("drop", swallowFileDrop);
    };
  }, []);

  // Auto-lock after a period with no input. handleLock is redefined every render (it closes
  // over the current draft/save state), so the timer calls it through a ref rather than
  // capturing one stale copy for the life of the effect.
  const handleLockRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    handleLockRef.current = handleLock;
  });
  useEffect(() => {
    if (!unlocked || settings.autoLockMinutes <= 0) return;
    const timeoutMs = settings.autoLockMinutes * 60_000;
    let timer: ReturnType<typeof setTimeout>;
    let lastReset = 0;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        // If unsaved edits cannot be written, handleLock leaves the branch open and says
        // so; re-arm so it tries again after another idle period instead of never.
        void handleLockRef.current().finally(arm);
      }, timeoutMs);
    };
    const onActivity = () => {
      // pointermove fires constantly; once a second is plenty for a timer in minutes.
      const now = Date.now();
      if (now - lastReset < 1000) return;
      lastReset = now;
      arm();
    };
    const events = ["keydown", "pointerdown", "pointermove", "wheel"] as const;
    for (const name of events) window.addEventListener(name, onActivity, { passive: true });
    arm();
    return () => {
      clearTimeout(timer);
      for (const name of events) window.removeEventListener(name, onActivity);
    };
  }, [unlocked, settings.autoLockMinutes]);

  // Android: save drafts the moment the app leaves the screen, since the system may end the
  // process at any point after that. Timers are throttled while it is in the background, so
  // auto-lock is also checked against the clock on return.
  useEffect(() => {
    if (!isAndroid || !unlocked) return;
    let pausedAt: number | null = null;
    const stopPause = onAppPause(() => {
      pausedAt = Date.now();
      void flushPendingWrites();
    });
    const stopResume = onAppResume(() => {
      const away = pausedAt === null ? 0 : Date.now() - pausedAt;
      pausedAt = null;
      if (settings.autoLockMinutes > 0 && away >= settings.autoLockMinutes * 60_000) {
        void handleLockRef.current();
      }
    });
    return () => {
      stopPause();
      stopResume();
    };
  }, [unlocked, settings.autoLockMinutes, flushPendingWrites]);

  // Narrow screens (a phone, or a folded foldable) show one pane at a time: the sidebar's
  // note list, or the open note, canvas, database or graph. Opening something shows it; the
  // "Notes" button or Android's back button returns to the list.
  const compact = useMediaQuery(COMPACT_LAYOUT_QUERY);
  const [showList, setShowList] = useState(true);
  const mainViewKey = graphOpen
    ? "graph"
    : canvasOpen
      ? "canvas"
      : selectedDatabaseId
        ? `database:${selectedDatabaseId}`
        : selectedNote
          ? `note:${selectedNote.id}`
          : null;
  useEffect(() => {
    setShowList(mainViewKey === null);
  }, [mainViewKey]);
  useEffect(() => {
    if (!compact || showList) return;
    return onBack(() => setShowList(true));
  }, [compact, showList]);
  const showMain = () => setShowList(false);

  useEffect(() => {
    const retrySave = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && unlocked) {
        event.preventDefault();
        void flushPendingWrites();
      }
    };
    window.addEventListener("keydown", retrySave);
    return () => window.removeEventListener("keydown", retrySave);
  }, [unlocked, flushPendingWrites]);

  async function handlePatchSettings(update: Partial<AppSettings>) {
    const next = await window.driftleaf.settings.patch(update);
    setSettings(next);
  }

  async function handleSavePersonalization(value: BranchPersonalization) {
    setPersonalization(await window.driftleaf.personalization.update(value));
  }

  async function openNote(id: string) {
    const requestId = ++navigationId.current;
    if (!(await flushPendingWrites())) return;
    const note = notes.find((n) => n.id === id) ?? (await findNoteAnywhere(id));
    if (!note) return;
    if (requestId !== navigationId.current) return; // superseded while resolving the note itself
    // Block edits to the outgoing note while its replacement loads — otherwise typing during
    // this await produces a draft that's silently reassociated with whichever note wins the race.
    document.body.inert = true;
    try {
      const text = await window.driftleaf.notes.read(id);
      if (requestId !== navigationId.current) return; // a newer navigation already won
      setGraphOpen(false);
      setCanvasOpen(false);
      setSelectedNote(note);
      setSelectedDatabaseId(null);
      setSelectedFolder(note.folderPath);
      setContent(text);
      setSaveStatus("idle");
      setShowList(false);
    } catch (err) {
      if (requestId === navigationId.current) {
        showToast(err instanceof Error ? err.message : "Failed to open note");
      }
    } finally {
      if (requestId === navigationId.current) document.body.inert = false;
    }
  }

  async function openGraph() {
    if (!(await flushPendingWrites())) return;
    await refreshNoteGraph();
    setGraphOpen(true);
    setCanvasOpen(false);
    setSelectedDatabaseId(null);
  }

  async function openDatabase(id: string) {
    if (!(await flushPendingWrites())) return;
    setGraphOpen(false);
    setCanvasOpen(false);
    setSelectedNote(null);
    setSelectedDatabaseId(id);
  }

  async function openCanvas() {
    if (!(await flushPendingWrites())) return;
    setGraphOpen(false);
    setCanvasOpen(true);
    setSelectedNote(null);
    setSelectedDatabaseId(null);
  }

  async function exportSelectedNotePdf() {
    if (!selectedNote) {
      showToast("Open a note before exporting to PDF");
      return;
    }
    try {
      await draftWrites.flush();
      const content = await window.driftleaf.notes.read(selectedNote.id);
      const rendered = marked.parse(content, { async: false });
      // Only text structure is printed. Anything that could fetch a resource when the page is
      // laid out (images, media, frames, inline styles with url(), SVG) is removed.
      const html = DOMPurify.sanitize(rendered, {
        USE_PROFILES: { html: true },
        FORBID_TAGS: ["img", "video", "audio", "iframe", "object", "embed", "script", "style", "svg", "link"],
        FORBID_ATTR: ["style", "srcset", "background", "poster"],
      });
      setPdfPrint({ title: selectedNote.title || "Untitled", html });
      // The printout is removed when printing finishes (or is cancelled), not on a timer:
      // a long print preview would otherwise lose the content mid-way.
      const finish = () => {
        window.removeEventListener("afterprint", finish);
        setPdfPrint(null);
      };
      window.addEventListener("afterprint", finish);
      window.setTimeout(() => {
        try {
          window.print();
        } catch (error) {
          finish();
          throw error;
        }
      }, 100);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Could not export the note");
    }
  }

  async function updateCanvas(state: CanvasState) {
    setCanvasState(state);
    draftWrites.set("canvas", () => window.driftleaf.canvas.update(state), { discardOnFailure: true });
    try {
      await draftWrites.flush();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Could not save canvas");
      // The rejected layout is dropped (see DraftWrites), so show what is actually saved.
      try {
        setCanvasState(await window.driftleaf.canvas.read());
      } catch {
        // Keep the layout on screen; the next canvas change saves a fresh snapshot.
      }
    }
  }

  async function findNoteAnywhere(id: string): Promise<NoteMeta | undefined> {
    const all = await window.driftleaf.notes.list();
    return all.find((n) => n.id === id);
  }

  function scheduleSave(id: string, nextContent: string) {
    draftWrites.set(`note:${id}`, () => window.driftleaf.notes.write(id, nextContent));
    if (saveTimer.current) clearTimeout(saveTimer.current);
    setSaveStatus("saving");
    saveTimer.current = setTimeout(() => { void flushPendingWrites(); }, settings.autosaveIntervalMs);
  }

  function handleContentChange(next: string) {
    setContent(next);
    if (selectedNote) scheduleSave(selectedNote.id, next);
  }

  async function handleRestoreNoteVersion(versionId: string) {
    if (!selectedNote || !(await flushPendingWrites())) {
      throw new Error("Save the current changes before restoring a version.");
    }
    await window.driftleaf.notes.restoreVersion(selectedNote.id, versionId);
    setContent(await window.driftleaf.notes.read(selectedNote.id));
    setSaveStatus("saved");
  }

  function handleRenameTitle(title: string) {
    if (!selectedNote) return;
    const updated = { ...selectedNote, title };
    setSelectedNote(updated);
    setNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
    draftWrites.set(`title:${updated.id}`, () => window.driftleaf.notes.rename(updated.id, title));
    if (renameTimer.current) clearTimeout(renameTimer.current);
    renameTimer.current = setTimeout(() => { void flushPendingWrites(); }, settings.autosaveIntervalMs);
  }

  async function handleCreateNote() {
    if (!(await flushPendingWrites())) return;
    try {
      const meta = await window.driftleaf.notes.create(selectedFolder, "Untitled");
      setNotes((prev) => [...prev, meta]);
      await refreshNoteGraph();
      setGraphOpen(false);
      setCanvasOpen(false);
      setSelectedNote(meta);
      setSelectedDatabaseId(null);
      setContent("");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to create note");
    }
  }

  async function handleCreateDatabase(title: string) {
    if (!(await flushPendingWrites())) return;
    try {
      const database = await window.driftleaf.databases.create(title, selectedFolder);
      setDatabases((previous) => [...previous, database]);
      setGraphOpen(false);
      setCanvasOpen(false);
      setSelectedNote(null);
      setSelectedDatabaseId(database.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to create database");
    }
  }

  async function handleCreateFolder(folderPath: string) {
    try {
      await window.driftleaf.folders.create(folderPath);
      await refreshVaultState();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to create folder");
    }
  }

  async function handleDeleteNote() {
    if (!selectedNote) return;
    // Cancel (don't flush) any pending debounced write for this note — it's about to be
    // deleted, so a stale write landing afterward would either fail with a confusing
    // "note not found" error or resurrect a file the user just asked to remove.
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (renameTimer.current) clearTimeout(renameTimer.current);
    // Nothing may be typed into the note from here until it is off the screen: an edit to a
    // note in Trash could never be saved, and would then block locking and closing.
    document.body.inert = true;
    try {
      await window.driftleaf.notes.remove(selectedNote.id);
      draftWrites.remove(`note:${selectedNote.id}`);
      draftWrites.remove(`title:${selectedNote.id}`);
      setSelectedNote(null);
      setContent("");
      setNotes((prev) => prev.filter((n) => n.id !== selectedNote.id));
      // The backend drops a trashed note's canvas cards; mirror that here so the next
      // canvas edit does not send a card for a note that no longer exists.
      setCanvasState((prev) => ({
        ...prev,
        canvases: prev.canvases.map((canvas) => ({
          ...canvas,
          items: canvas.items.filter(
            (item) => !(item.kind === "note" && item.targetId === selectedNote.id),
          ),
        })),
      }));
      setTrashCount((count) => count + 1);
      void refreshNoteGraph();
      showToast(`Moved "${selectedNote.title || "Untitled"}" to Trash.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to delete note");
    } finally {
      document.body.inert = false;
    }
  }

  // Staged in the durable draft queue (same one note content/title writes use) rather than
  // fired-and-forgotten: a failed create/write stays queued for retry on the next flush
  // instead of silently discarding the only copy of what the user typed.
  async function handleQuickCapture(text: string): Promise<boolean> {
    const firstLine = text.split("\n")[0].trim();
    const title = firstLine ? firstLine.slice(0, 60) : "Untitled";
    // One draft per time the panel is opened: submitting again after a failure replaces that
    // draft, while a later capture cannot overwrite one still waiting to be saved. The note
    // is created once, however many attempts its text takes.
    const capture = (captureDraft.current ??= { key: `quick-capture:${crypto.randomUUID()}`, id: null });
    draftWrites.set(capture.key, async () => {
      if (capture.id === null) {
        const meta = await window.driftleaf.notes.create("", title);
        capture.id = meta.id;
        setNotes((prev) => [...prev, meta]);
      } else {
        await window.driftleaf.notes.rename(capture.id, title);
        setNotes((prev) => prev.map((note) => (note.id === capture.id ? { ...note, title } : note)));
      }
      await window.driftleaf.notes.write(capture.id, text);
      void refreshNoteGraph();
    });
    try {
      await draftWrites.flush();
      showToast(`Saved "${title}"`);
      return true;
    } catch (err) {
      showToast(
        `Could not save capture; it will retry on the next save: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  async function handleOpenDailyNote() {
    const title = todayNoteTitle();
    const existing = notes.find((n) => n.folderPath === DAILY_FOLDER && n.title === title);
    if (existing) {
      await openNote(existing.id);
      return;
    }
    if (!(await flushPendingWrites())) return;
    try {
      await window.driftleaf.folders.create(DAILY_FOLDER);
      const meta = await window.driftleaf.notes.create(DAILY_FOLDER, title);
      setNotes((prev) => [...prev, meta]);
      await refreshNoteGraph();
      setFolders((prev) => (prev.includes(DAILY_FOLDER) ? prev : [...prev, DAILY_FOLDER].sort()));
      setGraphOpen(false);
      setCanvasOpen(false);
      setSelectedFolder(DAILY_FOLDER);
      setSelectedNote(meta);
      setSelectedDatabaseId(null);
      setContent("");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to open daily note");
    }
  }

  async function handleImport() {
    try {
      const paths = await window.driftleaf.vault.pickImportFiles();
      if (!paths || paths.length === 0) return;
      await draftWrites.flush();
      const result = await window.driftleaf.notes.import(paths, selectedFolder);
      await refreshVaultState();
      await refreshNoteGraph();
      const importedParts: string[] = [];
      if (result.imported > 0) {
        importedParts.push(`${result.imported} ${result.imported === 1 ? "note" : "notes"}`);
      }
      if (result.importedDatabases > 0) {
        importedParts.push(
          `${result.importedDatabases} ${result.importedDatabases === 1 ? "database" : "databases"}`,
        );
      }
      const summary =
        importedParts.length > 0
          ? `Imported ${importedParts.join(" and ")}.`
          : "Nothing was imported.";
      if (result.skipped.length > 0) {
        showToast(`${summary} Skipped: ${result.skipped.join("; ")}`);
      } else {
        showToast(summary);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Import failed");
    }
  }

  function showToast(message: string) {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 5000);
  }

  async function checkForUpdates() {
    try {
      setUpdateStatus(await window.driftleaf.updates.check());
    } catch (error) {
      showToast(`Update check failed: ${String(error)}`);
    }
  }

  async function downloadUpdate() {
    try {
      setUpdateStatus(await window.driftleaf.updates.download());
    } catch (error) {
      showToast(`Update download failed: ${String(error)}`);
    }
  }

  async function installUpdate() {
    try {
      await window.driftleaf.updates.install();
    } catch (error) {
      showToast(`Could not install update: ${String(error)}`);
    }
  }

  async function openUpdateDownload() {
    try {
      await window.driftleaf.updates.openDownload();
    } catch (error) {
      showToast(`Could not open update download: ${String(error)}`);
    }
  }

  async function openExtensions() {
    try {
      const [installed, samples] = await Promise.all([
        window.driftleaf.extensions.list(),
        window.driftleaf.extensions.samples(),
      ]);
      setExtensions(installed);
      setExtensionSamples(samples);
      setExtensionsOpen(true);
      void refreshCommunityCatalog();
    } catch (error) {
      showToast(`Couldn't load extensions: ${String(error)}`);
    }
  }

  async function refreshCommunityCatalog() {
    setCommunityLoading(true);
    setCommunityError(null);
    try {
      const catalog = await window.driftleaf.extensions.community();
      setCommunityItems(catalog.items);
      setCommunityError(catalog.errors.length > 0 ? catalog.errors.join("\n") : null);
    } catch (error) {
      setCommunityError(error instanceof Error ? error.message : String(error));
    } finally {
      setCommunityLoading(false);
    }
  }

  async function installCommunityExtension(assetId: number) {
    try {
      const extension = await window.driftleaf.extensions.installCommunityExtension(assetId);
      setExtensions((current) => [...current, extension]);
      showToast(`Installed ${extension.name}. Review its permissions before running it.`);
    } catch (error) {
      showToast(`Couldn't install community extension: ${String(error)}`);
    }
  }

  async function installCommunityTemplate(assetId: number) {
    try {
      const result = await window.driftleaf.extensions.installCommunityTemplate(assetId);
      await refreshVaultState();
      await refreshNoteGraph();
      showToast(
        `Template imported: ${result.imported} notes, ${result.importedDatabases} databases${
          result.skipped.length ? `; ${result.skipped.length} items skipped` : ""
        }.`,
      );
    } catch (error) {
      showToast(`Couldn't install community template: ${String(error)}`);
    }
  }

  async function installExtensionSample(sampleId: string) {
    try {
      const extension = await window.driftleaf.extensions.installSample(sampleId);
      setExtensions((current) => [...current, extension]);
      showToast(`Added ${extension.name}. Review its permissions before running it.`);
    } catch (error) {
      showToast(`Couldn't add sample extension: ${String(error)}`);
    }
  }

  async function installExtension() {
    try {
      const extension = await window.driftleaf.extensions.install();
      if (!extension) return;
      setExtensions((current) => [...current, extension]);
      showToast(`Installed ${extension.name}. Review its permissions before running it.`);
    } catch (error) {
      showToast(`Couldn't install extension: ${String(error)}`);
    }
  }

  async function changeExtensionPermissions(
    id: string,
    permissions: ExtensionPermission[],
    databaseIds: string[],
  ) {
    try {
      await window.driftleaf.extensions.setPermissions(id, permissions, databaseIds);
      setExtensions((current) =>
        current.map((extension) =>
          extension.id === id ? { ...extension, permissions, databaseIds } : extension,
        ),
      );
    } catch (error) {
      showToast(`Couldn't update extension permissions: ${String(error)}`);
    }
  }

  async function runExtension(id: string) {
    try {
      await window.driftleaf.extensions.run(id);
    } catch (error) {
      showToast(`Couldn't run extension: ${String(error)}`);
    }
  }

  async function removeExtension(id: string) {
    try {
      await window.driftleaf.extensions.remove(id);
      setExtensions((current) => current.filter((extension) => extension.id !== id));
    } catch (error) {
      showToast(`Couldn't remove extension: ${String(error)}`);
    }
  }

  async function handleMoveNote(id: string, targetFolder: string) {
    // The reply carries the saved title, so a rename still waiting to be saved goes first.
    if (!(await flushPendingWrites())) return;
    try {
      const meta = await window.driftleaf.notes.move(id, targetFolder);
      setNotes((prev) => prev.map((n) => (n.id === id ? meta : n)));
      await refreshNoteGraph();
      // Read the *current* selection via the ref, not the `selectedNote` closure captured
      // when this function was called — if the user switched to a different note while the
      // move was in flight, that stale closure would still match `id` and yank the editor
      // back to a note the user already navigated away from.
      if (selectedNoteRef.current?.id === id) {
        setSelectedNote(meta);
        setSelectedFolder(targetFolder);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to move note");
    }
  }

  async function handleRenameFolder(oldPath: string, newPath: string) {
    try {
      await window.driftleaf.folders.rename(oldPath, newPath);
      await refreshVaultState();
      await refreshNoteGraph();
      // Mirror the backend's exact-or-descendant prefix remap (vault.ts renameFolder) here too
      // — otherwise a note/selection nested under the renamed folder (not the folder itself)
      // keeps pointing at the old, now-nonexistent path.
      const remap = (folderPath: string) =>
        folderPath === oldPath || folderPath.startsWith(oldPath + "/")
          ? newPath + folderPath.slice(oldPath.length)
          : folderPath;
      // Functional updaters read the latest state at update time regardless of how stale
      // this closure is, so these two don't need the selectedNoteRef workaround above.
      setSelectedFolder((prev) => remap(prev));
      setSelectedNote((prev) => (prev ? { ...prev, folderPath: remap(prev.folderPath) } : prev));
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to rename folder");
    }
  }

  async function handleDeleteFolder(folderPath: string) {
    if (!(await flushPendingWrites())) return;
    // As in handleDeleteNote: no edits to something that is on its way to Trash.
    document.body.inert = true;
    try {
      const deletingSelectedDatabase = databases.some(
        (database) =>
          database.id === selectedDatabaseId &&
          (database.folderPath === folderPath || database.folderPath.startsWith(folderPath + "/")),
      );
      const deletedIds = await window.driftleaf.folders.delete(folderPath);
      if (deletingSelectedDatabase) setSelectedDatabaseId(null);
      if (deletedIds.includes(selectedNote?.id ?? "")) {
        setSelectedNote(null);
        setContent("");
      }
      if (selectedFolder === folderPath || selectedFolder.startsWith(folderPath + "/")) {
        setSelectedFolder("");
      }
      await refreshVaultState();
      void refreshNoteGraph();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to delete folder");
    } finally {
      document.body.inert = false;
    }
  }

  function handleSearchChange(text: string) {
    setSearchQuery(text);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    // Invalidate at input time, not dispatch time — a request already in flight for an older
    // query must lose even during the debounce window before the next query actually
    // dispatches, so a stale result can never overwrite results for text already changed.
    const requestId = ++searchRequestId.current;
    if (!text.trim()) {
      setSearchResults([]);
      return;
    }
    searchTimer.current = setTimeout(() => {
      window.driftleaf.search.query(text).then(
        (results) => {
          // A faster, later query can resolve before this one — only apply the response if
          // it's still the most recent request, so a slow stale result can't overwrite fresher
          // results already on screen.
          if (requestId === searchRequestId.current) setSearchResults(results);
        },
        (error: unknown) => {
          if (requestId === searchRequestId.current) {
            showToast(error instanceof Error ? error.message : "Search failed");
          }
        },
      );
    }, SEARCH_DEBOUNCE_MS);
  }

  async function handleLock() {
    // Prevent new input after the final flush and before the backend lock.
    document.body.inert = true;
    try {
      if (!(await flushPendingWrites())) return;
      await window.driftleaf.vault.lock();
      // Invalidate every session-bound async request in flight — a navigation, search, or
      // extension-catalog response delivered after this point belongs to the locked branch
      // and must never repopulate state once unlocked, possibly on a different branch.
      ++navigationId.current;
      if (searchTimer.current) clearTimeout(searchTimer.current);
      searchRequestId.current += 1;
      setUnlocked(false);
      setFolders([""]);
      setNotes([]);
      setDatabases([]);
      setSelectedFolder("");
      setSelectedNote(null);
      setSelectedDatabaseId(null);
      setContent("");
      setNoteGraph({ nodes: [], edges: [], unlinkedMentions: [] });
      setCanvasState({ canvases: [{ id: "", name: "Workspace", items: [] }], activeCanvasId: "" });
      setPersonalization(DEFAULT_BRANCH_PERSONALIZATION);
      setGraphOpen(false);
      setCanvasOpen(false);
      setSearchQuery("");
      setSearchResults([]);
      setExtensionsOpen(false);
      setExtensions([]);
      setExtensionSamples([]);
      setCommunityItems([]);
      setCommunityError(null);
      releaseAttachments();
      // Nothing branch-scoped may still be on screen when the next unlock happens.
      setTrashOpen(false);
      setAttachmentsOpen(false);
      setTrashCount(0);
      setSettingsOpen(false);
      setVaultToolsOpen(false);
      setCommandPaletteOpen(false);
      setQuickCaptureOpen(false);
      setQuickCaptureText("");
      captureDraft.current = null;
      setPdfPrint(null);
      setMoveNoteId(null);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Could not lock branch");
    } finally {
      document.body.inert = false;
    }
  }

  if (!unlocked) {
    return (
      <>
        <div className="app-banner-stack">
          <UpdateBanner
            status={updateStatus}
            onDownload={() => void downloadUpdate()}
            onInstall={() => void installUpdate()}
            onOpenDownload={() => void openUpdateDownload()}
          />
        </div>
        <UnlockScreen
          version={updateStatus.currentVersion}
          onUnlocked={(recovery) => {
            setUnlocked(true);
            if (recovery) {
              const message = describeRecovery(recovery);
              if (message) showToast(message);
            }
            if (!localStorage.getItem(WELCOMED_KEY)) {
              setShowWelcome(true);
              localStorage.setItem(WELCOMED_KEY, "1");
            }
          }}
        />
      </>
    );
  }

  const commands: Command[] = [
    { id: "new-note", label: "New note", run: () => void handleCreateNote() },
    {
      id: "import",
      label: "Import notes or databases (including Google Keep Takeout ZIP)…",
      run: () => void handleImport(),
    },
    { id: "daily-note", label: "Daily note (today)", run: () => void handleOpenDailyNote() },
    {
      id: "export-note-pdf",
      label: "Export open note to PDF…",
      run: () => void exportSelectedNotePdf(),
    },
    { id: "note-graph", label: "Open note graph", run: () => { showMain(); void openGraph(); } },
    {
      id: "workspace-canvas",
      label: "Open workspace canvas",
      run: () => { showMain(); void openCanvas(); },
    },
    { id: "extensions", label: "Open extensions", run: () => void openExtensions() },
    { id: "open-trash", label: "Open Trash", run: () => setTrashOpen(true) },
    {
      id: "branch-tools",
      label: "Back up, export, or check this branch…",
      run: () => setVaultToolsOpen(true),
    },
    { id: "open-settings", label: "Open settings", run: () => setSettingsOpen(true) },
    { id: "lock-vault", label: "Lock branch", run: () => void handleLock() },
    ...folders.map((f): Command => ({
      id: `goto-${f || "root"}`,
      label: `Go to folder: ${f || "All notes"}`,
      run: () => setSelectedFolder(f),
    })),
  ];
  const backlinkIds = new Set(selectedNote ? backlinksFor(noteGraph, selectedNote.id) : []);
  const mentionIds = new Set(selectedNote ? unlinkedMentionsFor(noteGraph, selectedNote.id) : []);

  return (
    <div
      className={`app${compact ? ` app--compact ${showList ? "app--show-list" : "app--show-main"}` : ""}`}
    >
      <div className="app-banner-stack">
        <UpdateBanner
          status={updateStatus}
          onDownload={() => void downloadUpdate()}
          onInstall={() => void installUpdate()}
          onOpenDownload={() => void openUpdateDownload()}
        />
        <AnnouncementBanner item={announcement} />
      </div>
      <Sidebar
        compact={compact}
        folders={folders}
        notes={notes}
        databases={databases}
        selectedFolder={selectedFolder}
        onSelectFolder={(folder) => {
          void flushPendingWrites().then((saved) => {
            if (!saved) return;
            setGraphOpen(false);
            setCanvasOpen(false);
            setSelectedFolder(folder);
            setSelectedDatabaseId(null);
          });
        }}
        selectedNoteId={selectedNote?.id ?? null}
        selectedDatabaseId={selectedDatabaseId}
        onSelectNote={(id) => {
          showMain();
          void openNote(id);
        }}
        onSelectDatabase={(id) => {
          showMain();
          void openDatabase(id);
        }}
        onCreateNote={() => {
          showMain();
          void handleCreateNote();
        }}
        onCreateDatabase={(title) => void handleCreateDatabase(title)}
        onCreateFolder={(path) => void handleCreateFolder(path)}
        onImport={() => void handleImport()}
        searchQuery={searchQuery}
        onSearchChange={handleSearchChange}
        searchResults={searchResults}
        onSelectSearchResult={(id) => {
          showMain();
          void openNote(id);
        }}
        onLock={() => void handleLock()}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenExtensions={() => void openExtensions()}
        onOpenTrash={() => {
          void flushPendingWrites().then((saved) => {
            if (saved) setTrashOpen(true);
          });
        }}
        trashCount={trashCount}
        graphOpen={graphOpen}
        canvasOpen={canvasOpen}
        onOpenGraph={() => {
          if (graphOpen && !(compact && showList)) setGraphOpen(false);
          else {
            showMain();
            if (!graphOpen) void openGraph();
          }
        }}
        onOpenCanvas={() => {
          if (canvasOpen && !(compact && showList)) setCanvasOpen(false);
          else {
            showMain();
            if (!canvasOpen) void openCanvas();
          }
        }}
        onMoveNote={(id) => setMoveNoteId(id)}
        onRenameFolder={(old, next) => void handleRenameFolder(old, next)}
        onDeleteFolder={(fp) => void handleDeleteFolder(fp)}
      />
      <main className="main">
        {compact && (
          <div className="main__mobile-bar">
            <button type="button" className="main__back" onClick={() => setShowList(true)}>
              ‹ Notes
            </button>
            <button
              type="button"
              className="main__commands"
              aria-label="Open the command palette"
              onClick={() => setCommandPaletteOpen(true)}
            >
              ⌘ Commands
            </button>
          </div>
        )}
        {graphOpen ? (
          <GraphView
            graph={noteGraph}
            focusedNoteId={selectedNote?.id ?? null}
            onOpenNote={(id) => void openNote(id)}
          />
        ) : canvasOpen ? (
          <CanvasView
            canvas={canvasState}
            notes={notes}
            databases={databases}
            onUpdate={(state) => void updateCanvas(state)}
            onOpenNote={(id) => void openNote(id)}
            onOpenDatabase={openDatabase}
          />
        ) : selectedDatabaseId ? (
          <Suspense fallback={<div className="main__empty">Loading database...</div>}>
            <DatabaseView
              key={selectedDatabaseId}
              databaseId={selectedDatabaseId}
              onRenamed={(meta) =>
                setDatabases((current) => current.map((database) => database.id === meta.id ? meta : database))
              }
              onDeleted={() => {
                setSelectedDatabaseId(null);
                void refreshVaultState();
              }}
            />
          </Suspense>
        ) : selectedNote ? (
          <Editor
            note={selectedNote}
            notes={notes}
            backlinks={notes.filter((note) => backlinkIds.has(note.id))}
            mentions={notes.filter((note) => mentionIds.has(note.id))}
            onNavigate={(id) => void openNote(id)}
            content={content}
            saveStatus={saveStatus}
            fontSizePx={settings.editorFontSizePx}
            typewriterMode={settings.typewriterScrolling}
            onChange={handleContentChange}
            onRestoreVersion={handleRestoreNoteVersion}
            onRenameTitle={handleRenameTitle}
            onDelete={() => void handleDeleteNote()}
            onNotify={showToast}
          />
        ) : (
          <div className="main__empty main__welcome">
            <h1>
              {personalization.displayName
                ? `Welcome back, ${personalization.displayName}.`
                : "Welcome back."}
            </h1>
            <p>{dailyGreeting(personalization.greetingLines)}</p>
            <p>Select or create a note to start writing.</p>
          </div>
        )}
      </main>
      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onOpenTools={() => {
          setSettingsOpen(false);
          setVaultToolsOpen(true);
        }}
        settings={settings}
        updateStatus={updateStatus}
        onCheckUpdates={() => void checkForUpdates()}
        onDownloadUpdate={() => void downloadUpdate()}
        onInstallUpdate={() => void installUpdate()}
        onOpenUpdateDownload={() => void openUpdateDownload()}
        onPatch={handlePatchSettings}
        personalization={personalization}
        onSavePersonalization={handleSavePersonalization}
      />
      <VaultToolsModal
        open={vaultToolsOpen}
        onClose={() => setVaultToolsOpen(false)}
        theme={settings.theme}
        noteCount={notes.length}
        onOpenAttachments={() => {
          setVaultToolsOpen(false);
          setAttachmentsOpen(true);
        }}
      />
      <AttachmentsModal
        open={attachmentsOpen}
        onClose={() => setAttachmentsOpen(false)}
        onOpenNote={(id) => void openNote(id)}
      />
      <ExtensionsModal
        open={extensionsOpen}
        extensions={extensions}
        samples={extensionSamples}
        communityItems={communityItems}
        communityLoading={communityLoading}
        communityError={communityError}
        databases={databases}
        onClose={() => setExtensionsOpen(false)}
        onInstall={() => void installExtension()}
        onInstallSample={(sampleId) => void installExtensionSample(sampleId)}
        onRefreshCommunity={() => void refreshCommunityCatalog()}
        onInstallCommunityExtension={(assetId) => void installCommunityExtension(assetId)}
        onInstallCommunityTemplate={(assetId) => void installCommunityTemplate(assetId)}
        onRun={(id) => void runExtension(id)}
        onRemove={(id) => void removeExtension(id)}
        onPermissionsChange={(id, permissions, databaseIds) =>
          void changeExtensionPermissions(id, permissions, databaseIds)
        }
      />
      {moveNoteId && (
        <MoveNoteModal
          noteTitle={notes.find((n) => n.id === moveNoteId)?.title ?? ""}
          currentFolder={notes.find((n) => n.id === moveNoteId)?.folderPath ?? ""}
          folders={folders}
          onMove={(targetFolder) => void handleMoveNote(moveNoteId, targetFolder)}
          onClose={() => setMoveNoteId(null)}
        />
      )}
      <TrashModal
        open={trashOpen}
        onClose={() => setTrashOpen(false)}
        onCountChange={setTrashCount}
        onRestored={() => {
          void refreshVaultState();
          void refreshNoteGraph();
        }}
      />
      {toast && <div className="toast">{toast}</div>}
      <WelcomeModal open={showWelcome} onClose={() => setShowWelcome(false)} />
      <QuickCapture
        open={quickCaptureOpen}
        onCapture={(text) => handleQuickCapture(text)}
        onClose={() => {
          setQuickCaptureOpen(false);
          setQuickCaptureText("");
          captureDraft.current = null;
        }}
        initialText={quickCaptureText}
      />
      <CommandPalette
        open={commandPaletteOpen}
        commands={commands}
        notes={notes}
        onOpenNote={(id) => void openNote(id)}
        onSearchNotes={(text) => window.driftleaf.search.query(text)}
        onClose={() => setCommandPaletteOpen(false)}
      />
      {pdfPrint && (
        <article className="note-pdf-print" aria-hidden="true">
          <h1>{pdfPrint.title}</h1>
          <div dangerouslySetInnerHTML={{ __html: pdfPrint.html }} />
        </article>
      )}
    </div>
  );
}
