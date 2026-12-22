import type { PointerEvent } from "react";
import type { Command, EditorView } from "@codemirror/view";
import { redo, undo } from "@codemirror/commands";
import { openSearchPanel } from "@codemirror/search";
import { insertPair, runInEditor, toggleLinePrefix, toggleWrap } from "../lib/markdown-format";

// The formatting row shown above the on-screen keyboard while a note is being written on
// a phone (the compact layout). Desktop users have the keyboard shortcuts and never see it.

interface ToolbarAction {
  label: string;
  text: string;
  command: Command;
  className?: string;
  /** False for commands that move focus on purpose, such as Find to its search box. */
  refocus?: boolean;
}

const ACTIONS: readonly ToolbarAction[] = [
  { label: "Undo", text: "↶", command: undo },
  { label: "Redo", text: "↷", command: redo },
  { label: "Bold", text: "B", command: toggleWrap("**"), className: "md-toolbar__bold" },
  { label: "Italic", text: "I", command: toggleWrap("_"), className: "md-toolbar__italic" },
  { label: "Strikethrough", text: "S", command: toggleWrap("~~"), className: "md-toolbar__strike" },
  { label: "Inline code", text: "</>", command: toggleWrap("`") },
  { label: "Heading", text: "H", command: toggleLinePrefix("## ") },
  { label: "Bulleted list", text: "•", command: toggleLinePrefix("- ") },
  { label: "Checklist", text: "☐", command: toggleLinePrefix("- [ ] ") },
  { label: "Quote", text: "❝", command: toggleLinePrefix("> ") },
  { label: "Link", text: "🔗", command: insertPair("[", "](url)", "url") },
  { label: "Link to a note", text: "[[ ]]", command: insertPair("[[", "]]") },
  { label: "Find and replace", text: "Find", command: openSearchPanel, refocus: false },
];

interface MarkdownToolbarProps {
  view: () => EditorView | null;
}

// Pressing a button must not take focus from the editor: that would close the keyboard
// and lose the selection the command acts on.
function keepEditorFocus(event: PointerEvent<HTMLElement>) {
  event.preventDefault();
}

export function MarkdownToolbar({ view }: MarkdownToolbarProps) {
  return (
    <div className="md-toolbar" role="toolbar" aria-label="Formatting" onPointerDown={keepEditorFocus}>
      {ACTIONS.map((action) => (
        <button
          key={action.label}
          type="button"
          className={`md-toolbar__button${action.className ? ` ${action.className}` : ""}`}
          aria-label={action.label}
          title={action.label}
          onClick={() => runInEditor(view(), action.command, action.refocus ?? true)}
        >
          {action.text}
        </button>
      ))}
      <button
        type="button"
        className="md-toolbar__button md-toolbar__done"
        onClick={() => view()?.contentDOM.blur()}
      >
        Done
      </button>
    </div>
  );
}
