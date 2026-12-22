// The renderer's side of the Android activity (src-tauri/gen/android/.../MainActivity.kt).
// On desktop and in the browser harness none of this does anything: `isAndroid` is false
// and every function is a no-op.
//
// The activity draws edge to edge, so it reports the system bar, cutout and keyboard sizes,
// which become CSS variables (--dl-safe-top, --dl-safe-right, --dl-safe-bottom,
// --dl-safe-left, --dl-keyboard). It sends the back button here first: the newest handler
// registered with onBack() runs, then any open dialog or popup closes, and only if nothing
// was open does the app go to the background. It also reports when the app is paused and
// resumed.

interface AndroidBridge {
  insets(): string;
  setScreenshotsAllowed(allowed: boolean): void;
  takeCapture(): string;
}

interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
  keyboard: number;
}

declare global {
  interface Window {
    DriftleafAndroid?: AndroidBridge;
    __driftleafBack?: () => boolean;
  }
}

const bridge = typeof window !== "undefined" ? window.DriftleafAndroid : undefined;

export const isAndroid = bridge !== undefined;

function applyInsets(insets: Insets): void {
  const style = document.documentElement.style;
  style.setProperty("--dl-safe-top", `${insets.top}px`);
  style.setProperty("--dl-safe-right", `${insets.right}px`);
  style.setProperty("--dl-safe-bottom", `${insets.bottom}px`);
  style.setProperty("--dl-safe-left", `${insets.left}px`);
  style.setProperty("--dl-keyboard", `${insets.keyboard}px`);
  document.documentElement.classList.toggle("keyboard-open", insets.keyboard > 0);
}

const backHandlers: Array<() => void> = [];

// Registers what the back button should do while some view is showing, such as returning
// from a note to the note list. Returns the function that removes it again.
export function onBack(handler: () => void): () => void {
  backHandlers.push(handler);
  return () => {
    const index = backHandlers.lastIndexOf(handler);
    if (index >= 0) backHandlers.splice(index, 1);
  };
}

// Popups that close on Escape but are not <dialog> elements.
const ESCAPE_CLOSED = ".quick-capture__overlay, .command-palette__overlay, .context-menu";

function handleBack(): boolean {
  const dialogs = document.querySelectorAll<HTMLDialogElement>("dialog[open]");
  const dialog = dialogs[dialogs.length - 1];
  if (dialog) {
    const close = dialog.querySelector<HTMLButtonElement>(":scope .ae-modal__close");
    if (close) close.click();
    else dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    return true;
  }
  const popup = document.querySelector(ESCAPE_CLOSED);
  if (popup) {
    // Their Escape listeners sit on the panel itself, so the key has to start inside it.
    const active = document.activeElement;
    const target =
      active && popup.contains(active)
        ? active
        : (popup.querySelector(".quick-capture__panel, .command-palette__panel") ?? popup);
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }),
    );
    return true;
  }
  const handler = backHandlers[backHandlers.length - 1];
  if (handler) {
    handler();
    return true;
  }
  return false;
}

// A quick capture asked for from the app shortcut or by sharing text to Driftleaf: the text
// to start with ("" for the shortcut), or null if none is waiting. Taken once.
export function takeCaptureRequest(): string | null {
  const raw = bridge?.takeCapture() ?? "";
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { text?: unknown };
    return typeof parsed.text === "string" ? parsed.text : "";
  } catch {
    return null;
  }
}

// Called when a capture request arrives while the app is already open.
export function onCaptureRequest(listener: () => void): () => void {
  window.addEventListener("driftleaf:capture", listener);
  return () => window.removeEventListener("driftleaf:capture", listener);
}

export function onAppPause(listener: () => void): () => void {
  window.addEventListener("driftleaf:pause", listener);
  return () => window.removeEventListener("driftleaf:pause", listener);
}

export function onAppResume(listener: () => void): () => void {
  window.addEventListener("driftleaf:resume", listener);
  return () => window.removeEventListener("driftleaf:resume", listener);
}

// A per-device choice, so it is kept in this device's storage rather than in the branch.
// Off by default: notes stay out of screenshots, screen recordings, and the recent-apps view.
const SCREENSHOTS_KEY = "driftleaf:allow-screenshots";

export function screenshotsAllowed(): boolean {
  return window.localStorage.getItem(SCREENSHOTS_KEY) === "true";
}

export function setScreenshotsAllowed(allowed: boolean): void {
  window.localStorage.setItem(SCREENSHOTS_KEY, String(allowed));
  bridge?.setScreenshotsAllowed(allowed);
}

export function installAndroidBridge(): void {
  if (!bridge) return;
  document.documentElement.classList.add("platform-android");
  if (screenshotsAllowed()) bridge.setScreenshotsAllowed(true);
  try {
    applyInsets(JSON.parse(bridge.insets()) as Insets);
  } catch {
    // Insets arrive again with the next layout pass.
  }
  window.addEventListener("driftleaf:insets", (event) => {
    applyInsets((event as CustomEvent<Insets>).detail);
  });
  window.__driftleafBack = handleBack;
}
