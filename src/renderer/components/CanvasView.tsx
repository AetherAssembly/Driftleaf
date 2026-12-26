import { useRef, useState } from "react";
import { Button } from "@aetherAssembly/ui";
import type { CanvasState, CanvasItem, DatabaseMeta, NoteMeta } from "../../shared/ipc";
import { useDialogs } from "./useDialogs";

interface CanvasViewProps {
  canvas: CanvasState;
  notes: NoteMeta[];
  databases: DatabaseMeta[];
  onUpdate: (canvas: CanvasState) => void;
  onOpenNote: (id: string) => void;
  onOpenDatabase: (id: string) => void;
}

// Visually hidden but still reachable by screen readers — there's no shared "sr-only"
// utility class in this codebase yet, so this stays self-contained to the component.
const visuallyHiddenStyle: React.CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
};

const KEYBOARD_MOVE_STEP = 24;
// The branch refuses more than this (see validate_canvas_state), so say so here instead of
// letting the save fail after the fact.
const MAX_CANVASES = 100;
const MAX_CANVAS_ITEMS = 500;
const MAX_CANVAS_NAME_LENGTH = 80;

export function CanvasView({
  canvas,
  notes,
  databases,
  onUpdate,
  onOpenNote,
  onOpenDatabase,
}: CanvasViewProps) {
  const [selectedNoteId, setSelectedNoteId] = useState("");
  const [selectedDatabaseId, setSelectedDatabaseId] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const { dialogs, confirm, prompt } = useDialogs();
  // A card being dragged by touch or pen, which HTML drag and drop does not cover: its id,
  // where the pointer grabbed it relative to the card, and where it is now.
  const touchDrag = useRef<{ id: string; pointerId: number; offsetX: number; offsetY: number } | null>(null);
  // Where the mouse grabbed the card being dragged, relative to its corner.
  const mouseGrab = useRef({ x: 0, y: 0 });
  const [dragPosition, setDragPosition] = useState<{ id: string; x: number; y: number } | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const active =
    canvas.canvases.find((entry) => entry.id === canvas.activeCanvasId) ?? canvas.canvases[0];
  const items = active?.items ?? [];

  function updateActiveItems(nextItems: CanvasItem[]) {
    if (!active) return;
    onUpdate({
      ...canvas,
      canvases: canvas.canvases.map((entry) =>
        entry.id === active.id ? { ...entry, items: nextItems } : entry,
      ),
    });
  }

  function add(kind: CanvasItem["kind"], targetId: string) {
    if (!targetId || items.some((item) => item.kind === kind && item.targetId === targetId)) return;
    if (items.length >= MAX_CANVAS_ITEMS) {
      setAnnouncement(`A canvas can hold at most ${MAX_CANVAS_ITEMS} cards`);
      return;
    }
    const column = items.length % 3;
    const row = Math.floor(items.length / 3);
    const item: CanvasItem = {
      id: crypto.randomUUID(),
      kind,
      targetId,
      x: 48 + column * 310,
      y: 48 + row * 225,
    };
    updateActiveItems([...items, item]);
    if (kind === "note") setSelectedNoteId("");
    else setSelectedDatabaseId("");
  }

  function moveItem(id: string, event: React.DragEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(10_000, event.clientX - bounds.left + event.currentTarget.scrollLeft - mouseGrab.current.x));
    const y = Math.max(0, Math.min(10_000, event.clientY - bounds.top + event.currentTarget.scrollTop - mouseGrab.current.y));
    updateActiveItems(items.map((item) => (item.id === id ? { ...item, x, y } : item)));
  }

  // Keyboard-only alternative to the drag handlers above — arrow keys nudge the card,
  // Shift+arrow moves it further. The handle button stays mounted at the same position in
  // the DOM across a move, so focus naturally stays on it without any extra bookkeeping.
  function moveItemByKeyboard(id: string, label: string, dx: number, dy: number) {
    const item = items.find((entry) => entry.id === id);
    if (!item) return;
    const x = Math.max(0, Math.min(10_000, item.x + dx));
    const y = Math.max(0, Math.min(10_000, item.y + dy));
    updateActiveItems(items.map((entry) => (entry.id === id ? { ...entry, x, y } : entry)));
    setAnnouncement(`${label} moved to ${x}, ${y}`);
  }

  function handleHandleKeyDown(
    event: React.KeyboardEvent<HTMLButtonElement>,
    id: string,
    label: string,
  ) {
    const step = event.shiftKey ? KEYBOARD_MOVE_STEP * 4 : KEYBOARD_MOVE_STEP;
    switch (event.key) {
      case "ArrowUp":
        event.preventDefault();
        moveItemByKeyboard(id, label, 0, -step);
        break;
      case "ArrowDown":
        event.preventDefault();
        moveItemByKeyboard(id, label, 0, step);
        break;
      case "ArrowLeft":
        event.preventDefault();
        moveItemByKeyboard(id, label, -step, 0);
        break;
      case "ArrowRight":
        event.preventDefault();
        moveItemByKeyboard(id, label, step, 0);
        break;
      default:
        break;
    }
  }

  function stagePoint(clientX: number, clientY: number) {
    const scroller = scrollerRef.current;
    if (!scroller) return null;
    const bounds = scroller.getBoundingClientRect();
    return {
      x: clientX - bounds.left + scroller.scrollLeft,
      y: clientY - bounds.top + scroller.scrollTop,
    };
  }

  function handlePointerDown(event: React.PointerEvent<HTMLButtonElement>, item: CanvasItem) {
    // The mouse keeps using HTML drag and drop on the whole card.
    if (event.pointerType === "mouse") return;
    const point = stagePoint(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    touchDrag.current = {
      id: item.id,
      pointerId: event.pointerId,
      offsetX: point.x - item.x,
      offsetY: point.y - item.y,
    };
    setDragPosition({ id: item.id, x: item.x, y: item.y });
  }

  function handlePointerMove(event: React.PointerEvent<HTMLButtonElement>) {
    const drag = touchDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const point = stagePoint(event.clientX, event.clientY);
    if (!point) return;
    setDragPosition({
      id: drag.id,
      x: Math.max(0, Math.min(10_000, Math.round(point.x - drag.offsetX))),
      y: Math.max(0, Math.min(10_000, Math.round(point.y - drag.offsetY))),
    });
  }

  function handlePointerUp(event: React.PointerEvent<HTMLButtonElement>) {
    const drag = touchDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    touchDrag.current = null;
    if (dragPosition && event.type === "pointerup") {
      const { id, x, y } = dragPosition;
      updateActiveItems(items.map((item) => (item.id === id ? { ...item, x, y } : item)));
    }
    setDragPosition(null);
  }

  const draggedItem = (event: React.DragEvent<HTMLDivElement>) =>
    event.dataTransfer.getData("application/driftleaf-canvas-item");
  const stageWidth = Math.max(1400, ...items.map((item) => item.x + 350));
  const stageHeight = Math.max(900, ...items.map((item) => item.y + 300));

  // Why a canvas name is not acceptable, or null. `exceptId` is the canvas being renamed.
  function canvasNameProblem(raw: string, exceptId?: string): string | null {
    const name = raw.trim();
    if (!name) return "Enter a name for the canvas";
    if (name.length > MAX_CANVAS_NAME_LENGTH) {
      return `Canvas names can be at most ${MAX_CANVAS_NAME_LENGTH} characters`;
    }
    const taken = canvas.canvases.some(
      (entry) => entry.id !== exceptId && entry.name.toLocaleLowerCase() === name.toLocaleLowerCase(),
    );
    return taken ? "A canvas with that name already exists" : null;
  }

  async function createCanvas() {
    if (canvas.canvases.length >= MAX_CANVASES) {
      setAnnouncement(`A branch can have at most ${MAX_CANVASES} canvases`);
      return;
    }
    const answer = await prompt({
      title: "New canvas",
      label: "Canvas name",
      initialValue: "Untitled canvas",
      confirmLabel: "Create",
      validate: (value) => canvasNameProblem(value),
    });
    if (answer === null) return;
    const id = crypto.randomUUID();
    onUpdate({
      canvases: [...canvas.canvases, { id, name: answer.trim(), items: [] }],
      activeCanvasId: id,
    });
  }

  async function renameCanvas() {
    if (!active) return;
    const answer = await prompt({
      title: "Rename canvas",
      label: "Canvas name",
      initialValue: active.name,
      confirmLabel: "Rename",
      validate: (value) => canvasNameProblem(value, active.id),
    });
    if (answer === null) return;
    const name = answer.trim();
    onUpdate({
      ...canvas,
      canvases: canvas.canvases.map((entry) =>
        entry.id === active.id ? { ...entry, name } : entry,
      ),
    });
  }

  async function deleteCanvas() {
    if (!active || canvas.canvases.length === 1) return;
    const confirmed = await confirm({
      title: "Delete canvas",
      message: `Delete the canvas "${active.name}"? Its cards will be removed. The notes and databases on it are not affected.`,
      confirmLabel: "Delete canvas",
      danger: true,
    });
    if (!confirmed) return;
    const remaining = canvas.canvases.filter((entry) => entry.id !== active.id);
    onUpdate({
      canvases: remaining,
      activeCanvasId: remaining[0].id,
    });
  }

  return (
    <section className="canvas-view" aria-label="Workspace canvas">
      <div role="status" aria-live="polite" style={visuallyHiddenStyle}>
        {announcement}
      </div>
      <header className="canvas-view__header">
        <div>
          <span className="settings__eyebrow">YOUR WORKSPACE</span>
          <h1>Canvas</h1>
          <p>Arrange notes and database views into a visual workspace. Drag cards to move them.</p>
          <div className="canvas-view__canvases">
            {canvas.canvases.map((entry) => (
              <Button
                key={entry.id}
                variant={entry.id === canvas.activeCanvasId ? "primary" : "secondary"}
                size="sm"
                onClick={() => onUpdate({ ...canvas, activeCanvasId: entry.id })}
              >
                {entry.name}
              </Button>
            ))}
            <Button variant="secondary" size="sm" onClick={createCanvas}>New canvas</Button>
            {active && (
              <>
                <Button variant="secondary" size="sm" onClick={renameCanvas}>Rename</Button>
                {canvas.canvases.length > 1 && (
                  <Button variant="secondary" size="sm" onClick={deleteCanvas}>Delete</Button>
                )}
              </>
            )}
          </div>
        </div>
        <div className="canvas-view__add">
          <label>
            <span>Add a note</span>
            <select
              value={selectedNoteId}
              onChange={(event) => setSelectedNoteId(event.target.value)}
              aria-label="Choose a note to add"
            >
              <option value="">Choose note…</option>
              {notes
                .filter(
                  (note) => !items.some((item) => item.kind === "note" && item.targetId === note.id),
                )
                .map((note) => (
                  <option key={note.id} value={note.id}>
                    {note.title || "Untitled"}
                  </option>
                ))}
            </select>
          </label>
          <Button
            variant="secondary"
            size="sm"
            disabled={!selectedNoteId}
            onClick={() => add("note", selectedNoteId)}
          >
            Add note
          </Button>
          <label>
            <span>Add a database</span>
            <select
              value={selectedDatabaseId}
              onChange={(event) => setSelectedDatabaseId(event.target.value)}
              aria-label="Choose a database to add"
            >
              <option value="">Choose database…</option>
              {databases
                .filter(
                  (database) =>
                    !items.some(
                      (item) => item.kind === "database" && item.targetId === database.id,
                    ),
                )
                .map((database) => (
                  <option key={database.id} value={database.id}>
                    {database.title}
                  </option>
                ))}
            </select>
          </label>
          <Button
            variant="secondary"
            size="sm"
            disabled={!selectedDatabaseId}
            onClick={() => add("database", selectedDatabaseId)}
          >
            Add database
          </Button>
        </div>
      </header>
      <div
        className="canvas-view__scroller"
        ref={scrollerRef}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          const id = draggedItem(event);
          if (id) moveItem(id, event);
        }}
      >
        <div className="canvas-view__stage" style={{ width: stageWidth, minHeight: stageHeight }}>
          {items.map((item) => {
            const note = item.kind === "note" ? notes.find((entry) => entry.id === item.targetId) : null;
            const database =
              item.kind === "database"
                ? databases.find((entry) => entry.id === item.targetId)
                : null;
            if (!note && !database) return null;
            const label = note?.title || database?.title || "Untitled";
            return (
              <article
                key={item.id}
                className={`canvas-card${item.kind === "database" ? " canvas-card--database" : ""}`}
                style={
                  dragPosition?.id === item.id
                    ? { left: dragPosition.x, top: dragPosition.y }
                    : { left: item.x, top: item.y }
                }
                draggable
                onDragStart={(event) => {
                  const card = event.currentTarget.getBoundingClientRect();
                  mouseGrab.current = { x: event.clientX - card.left, y: event.clientY - card.top };
                  event.dataTransfer.setData("application/driftleaf-canvas-item", item.id);
                }}
              >
                <button
                  type="button"
                  className="canvas-card__handle"
                  aria-label={`Reposition ${label}. Use arrow keys to move, Shift+arrow to move further.`}
                  onKeyDown={(event) => handleHandleKeyDown(event, item.id, label)}
                  onPointerDown={(event) => handlePointerDown(event, item)}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                >
                  <span aria-hidden="true">⠿</span>
                  {item.kind === "note" ? "NOTE" : "DATABASE VIEW"}
                </button>
                <div className="canvas-card__body">
                  <strong>{note?.title ?? database?.title}</strong>
                  <small>{note ? note.folderPath || "All notes" : "Saved database view"}</small>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      note ? onOpenNote(note.id) : database && onOpenDatabase(database.id)
                    }
                  >
                    Open
                  </Button>
                </div>
                <button
                  className="canvas-card__remove"
                  type="button"
                  aria-label={`Remove ${note?.title ?? database?.title} from canvas`}
                  onClick={() => updateActiveItems(items.filter((entry) => entry.id !== item.id))}
                >
                  ×
                </button>
              </article>
            );
          })}
          {items.length === 0 && (
            <div className="canvas-view__empty">
              <span aria-hidden="true">✦</span>
              <strong>Give your ideas some room</strong>
              <p>Add notes and databases above, then arrange them into a visual workspace.</p>
            </div>
          )}
        </div>
      </div>
      {dialogs}
    </section>
  );
}
