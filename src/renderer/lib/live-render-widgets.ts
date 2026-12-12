import DOMPurify from "dompurify";
import { marked } from "marked";
import { WidgetType, type EditorView } from "@codemirror/view";
import type { NoteLinkTarget } from "../../shared/note-links";

export class MathWidget extends WidgetType {
  constructor(
    private readonly formula: string,
    private readonly displayMode: boolean,
  ) {
    super();
  }

  eq(other: MathWidget): boolean {
    return other.formula === this.formula && other.displayMode === this.displayMode;
  }

  toDOM(view: EditorView): HTMLElement {
    const element = document.createElement(this.displayMode ? "div" : "span");
    element.className = this.displayMode ? "cm-math cm-math--display" : "cm-math";
    void import("katex")
      .then(({ default: katex }) => {
        katex.render(this.formula, element, {
          displayMode: this.displayMode,
          throwOnError: false,
          trust: false,
        });
        view.requestMeasure();
      })
      .catch((error: unknown) => {
        element.classList.add("cm-math--error");
        element.textContent = `Math could not be rendered: ${error instanceof Error ? error.message : String(error)}`;
        view.requestMeasure();
      });
    return element;
  }
}

export class MermaidWidget extends WidgetType {
  private readonly stopWatching = new WeakMap<HTMLElement, () => void>();

  constructor(private readonly source: string) {
    super();
  }

  eq(other: MermaidWidget): boolean {
    return other.source === this.source;
  }

  toDOM(view: EditorView): HTMLElement {
    const element = document.createElement("div");
    element.className = "cm-mermaid cm-mermaid--pending";
    element.textContent = "Rendering diagram…";
    let latestDraw = 0;
    const draw = () => {
      const current = ++latestDraw;
      void loadMermaid()
        .then(async (mermaid) => {
          applyDiagramTheme(mermaid);
          const id = `driftleaf-mermaid-${++mermaidRenderId}`;
          const { svg } = await mermaid.render(id, this.source);
          if (current !== latestDraw) return; // the theme changed again while this was drawing
          element.classList.remove("cm-mermaid--pending", "cm-mermaid--error");
          element.innerHTML = sanitizeDiagramSvg(svg);
          view.requestMeasure();
        })
        .catch((error: unknown) => {
          if (current === latestDraw) showDiagramError(element, error);
        });
    };
    draw();
    this.stopWatching.set(element, onDiagramThemeChange(draw));
    return element;
  }

  destroy(element: HTMLElement): void {
    this.stopWatching.get(element)?.();
    this.stopWatching.delete(element);
  }
}

// Mermaid bakes its colours into each SVG, so a diagram has to be redrawn to follow the app's
// theme. applyTheme() in App.tsx sets the root's color-scheme for every theme, named ones too.
type DiagramTheme = "default" | "dark";

function diagramTheme(): DiagramTheme {
  return document.documentElement.style.colorScheme === "dark" ? "dark" : "default";
}

const diagramRedraws = new Set<() => void>();
let themeObserver: MutationObserver | null = null;

/** Calls `redraw` when the app switches between light and dark; returns a function to stop. */
function onDiagramThemeChange(redraw: () => void): () => void {
  diagramRedraws.add(redraw);
  if (!themeObserver) {
    let lastTheme = diagramTheme();
    themeObserver = new MutationObserver(() => {
      const theme = diagramTheme();
      if (theme === lastTheme) return;
      lastTheme = theme;
      for (const run of [...diagramRedraws]) run();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
  }
  return () => {
    diagramRedraws.delete(redraw);
    if (diagramRedraws.size > 0) return;
    themeObserver?.disconnect();
    themeObserver = null;
  };
}

// Mermaid draws most node labels as HTML inside <foreignObject>, which DOMPurify's SVG profile
// removes (leaving boxes with no text). Allow that one element and its text-level HTML, but
// nothing that can load a resource or run: no media, frames, scripts, or styles pointing at a
// URL. (Mermaid's own "strict" security level has already sanitized the diagram source.)
const DIAGRAM_FORBIDDEN_TAGS = ["img", "picture", "video", "audio", "source", "iframe", "object", "embed", "script", "link", "form", "input", "button"];

function sanitizeDiagramSvg(svg: string): string {
  const stripUrlStyles = (_node: Element, data: { attrName: string; attrValue: string; keepAttr: boolean }) => {
    if (data.attrName === "style" && /url\s*\(|@import|expression\s*\(/i.test(data.attrValue)) {
      data.keepAttr = false;
    }
  };
  DOMPurify.addHook("uponSanitizeAttribute", stripUrlStyles);
  try {
    return DOMPurify.sanitize(svg, {
      USE_PROFILES: { svg: true, svgFilters: true, html: true },
      ADD_TAGS: ["foreignObject"],
      HTML_INTEGRATION_POINTS: { foreignobject: true },
      FORBID_TAGS: DIAGRAM_FORBIDDEN_TAGS,
      FORBID_ATTR: ["srcset", "poster", "background"],
    });
  } finally {
    DOMPurify.removeHook("uponSanitizeAttribute", stripUrlStyles);
  }
}

let mermaidRenderId = 0;
type Mermaid = typeof import("mermaid").default;
let mermaidModulePromise: Promise<Mermaid> | null = null;
let mermaidTheme: DiagramTheme | null = null;

function loadMermaid(): Promise<Mermaid> {
  mermaidModulePromise ??= import("mermaid").then(({ default: mermaid }) => mermaid);
  return mermaidModulePromise;
}

/** (Re)configures Mermaid when the theme differs from the one it was last set up with. */
function applyDiagramTheme(mermaid: Mermaid): void {
  const theme = diagramTheme();
  if (theme === mermaidTheme) return;
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, theme });
  mermaidTheme = theme;
}

function showDiagramError(element: HTMLElement, error: unknown): void {
  element.classList.remove("cm-mermaid--pending");
  element.classList.add("cm-mermaid--error");
  const message = error instanceof Error ? error.message : String(error);
  element.textContent = `Diagram could not be rendered: ${message}`;
}

export interface EmbedWidgetRefs {
  notesRef: { current: NoteLinkTarget[] };
  loadNoteRef: { current: (id: string) => Promise<string> };
}

export class NoteEmbedWidget extends WidgetType {
  constructor(
    private readonly noteId: string,
    private readonly title: string,
    private readonly refs: EmbedWidgetRefs,
  ) {
    super();
  }

  eq(other: NoteEmbedWidget): boolean {
    return other.noteId === this.noteId && other.title === this.title;
  }

  toDOM(view: EditorView): HTMLElement {
    const element = document.createElement("section");
    element.className = "cm-note-embed cm-note-embed--pending";
    const heading = document.createElement("div");
    heading.className = "cm-note-embed__title";
    heading.textContent = this.title || "Untitled";
    const body = document.createElement("div");
    body.className = "cm-note-embed__body";
    body.textContent = "Loading embedded note…";
    element.append(heading, body);

    void this.refs.loadNoteRef.current(this.noteId)
      .then((content) => {
        const html = marked.parse(content, { async: false });
        body.innerHTML = DOMPurify.sanitize(html, {
          FORBID_TAGS: [
            "img",
            "iframe",
            "video",
            "audio",
            "source",
            "style",
            "svg",
            "math",
            "object",
            "embed",
            "link",
            "base",
            "meta",
          ],
          FORBID_ATTR: ["style"],
        });
        element.classList.remove("cm-note-embed--pending");
        view.requestMeasure();
      })
      .catch((error: unknown) => {
        body.textContent = `Embedded note could not be loaded: ${error instanceof Error ? error.message : String(error)}`;
        element.classList.remove("cm-note-embed--pending");
        element.classList.add("cm-note-embed--error");
        view.requestMeasure();
      });
    return element;
  }
}
