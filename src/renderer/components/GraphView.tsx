import { useRef, useState } from "react";
import type { NoteGraph } from "../../shared/ipc";

interface GraphViewProps {
  graph: NoteGraph;
  focusedNoteId: string | null;
  onOpenNote: (id: string) => void;
}

// How far the pointer moves, in screen pixels, before a press becomes a pan. Without it the
// slightest movement while clicking a note started a pan and the note did not open.
const PAN_THRESHOLD_PX = 4;

export function GraphView({ graph, focusedNoteId, onOpenNote }: GraphViewProps) {
  const [localOnly, setLocalOnly] = useState(false);
  const [search, setSearch] = useState("");
  // Pan and zoom, as the part of the drawing in view: scale 1 shows all of it.
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const svgRef = useRef<SVGSVGElement | null>(null);
  const visibleGraph = (() => {
    let nodeIds = new Set(graph.nodes.map((node) => node.id));
    if (localOnly && focusedNoteId) {
      nodeIds = new Set(
        graph.edges
          .filter((edge) => edge.sourceId === focusedNoteId || edge.targetId === focusedNoteId)
          .flatMap((edge) => [edge.sourceId, edge.targetId]),
      );
      nodeIds.add(focusedNoteId);
    }
    const term = search.trim().toLocaleLowerCase();
    if (term) {
      nodeIds = new Set(
        graph.nodes
          .filter(
            (node) =>
              nodeIds.has(node.id) &&
              `${node.title} ${node.folderPath}`.toLocaleLowerCase().includes(term),
          )
          .map((node) => node.id),
      );
    }
    return {
      nodes: graph.nodes.filter((node) => nodeIds.has(node.id)),
      edges: graph.edges.filter(
        (edge) => nodeIds.has(edge.sourceId) && nodeIds.has(edge.targetId),
      ),
      unlinkedMentions: [],
    };
  })();
  const width = 1000;
  const height = 700;
  const radius = Math.min(width, height) * 0.38;
  const positioned = visibleGraph.nodes.map((note, index) => {
    const angle = (2 * Math.PI * index) / Math.max(visibleGraph.nodes.length, 1) - Math.PI / 2;
    return {
      ...note,
      x: width / 2 + Math.cos(angle) * (graph.nodes.length === 1 ? 0 : radius),
      y: height / 2 + Math.sin(angle) * (graph.nodes.length === 1 ? 0 : radius),
    };
  });
  const positions = new Map(positioned.map((node) => [node.id, node]));

  // Converts a distance on screen into drawing units at the current zoom.
  function drawingUnitsPerPixel() {
    const bounds = svgRef.current?.getBoundingClientRect();
    if (!bounds || bounds.width === 0) return 1;
    return Math.max(width / bounds.width, height / bounds.height) / view.scale;
  }

  function zoomBy(factor: number) {
    setView((current) => {
      const scale = Math.min(6, Math.max(0.5, current.scale * factor));
      return scale === 1 && factor < 1 ? { scale: 1, x: 0, y: 0 } : { ...current, scale };
    });
  }

  function handlePointerDown(event: React.PointerEvent<SVGSVGElement>) {
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
  }

  function handlePointerMove(event: React.PointerEvent<SVGSVGElement>) {
    const previous = pointers.current.get(event.pointerId);
    if (!previous) return;
    const others = [...pointers.current.entries()].filter(([id]) => id !== event.pointerId);
    const unit = drawingUnitsPerPixel();
    if (others.length === 1) {
      // Two fingers: zoom by how much the distance between them changed.
      const [, other] = others[0];
      const before = Math.hypot(previous.x - other.x, previous.y - other.y);
      const after = Math.hypot(event.clientX - other.x, event.clientY - other.y);
      if (before > 0) zoomBy(after / before);
    } else if (others.length === 0 && (event.buttons & 1 || event.pointerType !== "mouse")) {
      const dx = (event.clientX - previous.x) * unit;
      const dy = (event.clientY - previous.y) * unit;
      if (Math.abs(dx) + Math.abs(dy) > 0) {
        if (!svgRef.current?.hasPointerCapture(event.pointerId)) {
          const moved = Math.hypot(event.clientX - previous.x, event.clientY - previous.y);
          // `previous` is left where the press began, so the pan starts from there.
          if (moved < PAN_THRESHOLD_PX) return;
          svgRef.current?.setPointerCapture(event.pointerId);
        }
        setView((current) => ({ ...current, x: current.x - dx, y: current.y - dy }));
      }
    }
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
  }

  function handlePointerEnd(event: React.PointerEvent<SVGSVGElement>) {
    pointers.current.delete(event.pointerId);
  }

  const viewWidth = width / view.scale;
  const viewHeight = height / view.scale;
  const viewBox = `${(width - viewWidth) / 2 + view.x} ${(height - viewHeight) / 2 + view.y} ${viewWidth} ${viewHeight}`;

  return (
    <section className="graph-view" aria-label="Note graph">
      <header className="graph-view__header">
        <div>
          <h1>Note graph</h1>
          <p>
            {visibleGraph.nodes.length} {visibleGraph.nodes.length === 1 ? "note" : "notes"} ·{" "}
            {visibleGraph.edges.length} {visibleGraph.edges.length === 1 ? "link" : "links"}
          </p>
        </div>
        <div className="graph-view__scope" role="group" aria-label="Graph scope">
          <button
            type="button"
            aria-pressed={!localOnly}
            onClick={() => setLocalOnly(false)}
          >
            All notes
          </button>
          <button
            type="button"
            disabled={!focusedNoteId}
            aria-pressed={localOnly}
            onClick={() => setLocalOnly(true)}
          >
            Current note
          </button>
        </div>
        <input
          aria-label="Filter graph notes"
          placeholder="Filter notes…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </header>
      {visibleGraph.nodes.length === 0 ? (
        <p className="graph-view__empty">
          {search.trim()
            ? "No notes match this filter."
            : "Create a note and link it with [[Note title]]."}
        </p>
      ) : (
        <svg
          ref={svgRef}
          className="graph-view__canvas"
          viewBox={viewBox}
          role="group"
          aria-label="Graph of linked notes. Drag to pan; pinch, or scroll with Ctrl held, to zoom."
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          onWheel={(event) => {
            if (event.ctrlKey) zoomBy(event.deltaY < 0 ? 1.1 : 1 / 1.1);
          }}
          onDoubleClick={() => setView({ scale: 1, x: 0, y: 0 })}
        >
          {visibleGraph.edges.map((edge) => {
            const source = positions.get(edge.sourceId);
            const target = positions.get(edge.targetId);
            if (!source || !target) return null;
            return (
              <line
                key={`${edge.sourceId}:${edge.targetId}`}
                className="graph-view__edge"
                x1={source.x}
                y1={source.y}
                x2={target.x}
                y2={target.y}
              />
            );
          })}
          {positioned.map((node) => (
            <g
              key={node.id}
              className="graph-view__node"
              transform={`translate(${node.x}, ${node.y})`}
              role="button"
              tabIndex={0}
              aria-label={`Open ${node.title || "Untitled"}`}
              onClick={() => onOpenNote(node.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onOpenNote(node.id);
                }
              }}
            >
              <title>{`${node.title || "Untitled"}${node.folderPath ? ` — ${node.folderPath}` : ""}`}</title>
              <circle r="9" />
              <text y="25" textAnchor="middle">
                {(node.title || "Untitled").slice(0, 24)}
                {(node.title || "Untitled").length > 24 ? "…" : ""}
              </text>
            </g>
          ))}
        </svg>
      )}
    </section>
  );
}
