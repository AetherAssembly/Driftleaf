import { EditorSelection, type ChangeSpec } from "@codemirror/state";
import type { Command, EditorView } from "@codemirror/view";

// Formatting commands for the touch toolbar (components/MarkdownToolbar.tsx). They only
// type Markdown, the same text a keyboard user writes by hand, so a note formatted on a
// phone reads the same everywhere.

/**
 * Wraps each selection in `mark` (as in `**bold**`), or removes the marks when the
 * selection is already wrapped. With nothing selected it inserts a pair and puts the
 * cursor between them, ready to type.
 */
export function toggleWrap(mark: string): Command {
  return (view) => {
    const { state } = view;
    const transaction = state.changeByRange((range) => {
      const before = state.sliceDoc(range.from - mark.length, range.from);
      const after = state.sliceDoc(range.to, range.to + mark.length);
      if (before === mark && after === mark) {
        return {
          changes: [
            { from: range.from - mark.length, to: range.from },
            { from: range.to, to: range.to + mark.length },
          ],
          range: EditorSelection.range(range.from - mark.length, range.to - mark.length),
        };
      }
      const selected = state.sliceDoc(range.from, range.to);
      if (selected.length >= mark.length * 2 && selected.startsWith(mark) && selected.endsWith(mark)) {
        return {
          changes: { from: range.from, to: range.to, insert: selected.slice(mark.length, -mark.length) },
          range: EditorSelection.range(range.from, range.to - mark.length * 2),
        };
      }
      return {
        changes: [
          { from: range.from, insert: mark },
          { from: range.to, insert: mark },
        ],
        range: EditorSelection.range(range.from + mark.length, range.to + mark.length),
      };
    });
    view.dispatch(state.update(transaction, { scrollIntoView: true, userEvent: "input" }));
    return true;
  };
}

// Line starts the toolbar switches between. A line has at most one of them, so choosing
// a bullet on a heading replaces the heading marker rather than stacking both.
const LINE_PREFIX = /^(\s*)(#{1,6} |[-*+] \[[ xX]\] |[-*+] |\d+[.)] |> )?/;

/**
 * Starts every selected line with `prefix` (as in `- ` or `# `), or removes it when all
 * of them already start with it. Indentation is kept.
 */
export function toggleLinePrefix(prefix: string): Command {
  return (view) => {
    const { state } = view;
    const lines = new Map<number, { from: number; indent: string; marker: string }>();
    for (const range of state.selection.ranges) {
      for (let pos = range.from; pos <= range.to; ) {
        const line = state.doc.lineAt(pos);
        const match = LINE_PREFIX.exec(line.text)!;
        lines.set(line.from, { from: line.from, indent: match[1], marker: match[2] ?? "" });
        pos = line.to + 1;
      }
    }
    const all = [...lines.values()];
    const remove = all.every((line) => line.marker === prefix);
    const changes: ChangeSpec[] = all.map((line) => ({
      from: line.from + line.indent.length,
      to: line.from + line.indent.length + line.marker.length,
      insert: remove ? "" : prefix,
    }));
    view.dispatch({ changes, scrollIntoView: true, userEvent: "input" });
    return true;
  };
}

/**
 * Inserts `open` and `close` around the selection, leaving the cursor where the user
 * types next: inside an empty pair, or at the `url` slot of a link made from selected text.
 */
export function insertPair(open: string, close: string, cursorSlot?: string): Command {
  return (view) => {
    const { state } = view;
    const transaction = state.changeByRange((range) => {
      const selected = state.sliceDoc(range.from, range.to);
      const insert = `${open}${selected}${close}`;
      const slot = cursorSlot && selected ? insert.lastIndexOf(cursorSlot) : -1;
      const anchor =
        slot >= 0 ? range.from + slot : range.from + open.length + selected.length;
      const head = slot >= 0 ? anchor + cursorSlot!.length : anchor;
      return {
        changes: { from: range.from, to: range.to, insert },
        range: EditorSelection.range(anchor, head),
      };
    });
    view.dispatch(state.update(transaction, { scrollIntoView: true, userEvent: "input" }));
    return true;
  };
}

export function runInEditor(view: EditorView | null, command: Command, refocus = true): void {
  if (!view) return;
  command(view);
  if (refocus) view.focus();
}
