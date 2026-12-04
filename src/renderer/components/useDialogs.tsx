// Promise-based replacements for window.confirm and window.prompt, drawn with the design
// system's Modal. The native dialogs are unreliable inside a desktop webview (some platforms
// do not implement prompt at all), cannot be styled, and cannot say why an answer is refused.
//
//   const { dialogs, confirm, prompt } = useDialogs();
//   if (!(await confirm({ message: "Delete it?", confirmLabel: "Delete", danger: true }))) return;
//   const name = await prompt({ title: "Rename", initialValue: old, validate: checkName });
//   return <>{...}{dialogs}</>;
//
// Render `dialogs` once in the component that calls the hook.
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button, Input, Modal } from "@aetherAssembly/ui";

export interface ConfirmOptions {
  title?: string;
  message: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  // Styles the confirm button as destructive.
  danger?: boolean;
}

export interface PromptOptions {
  title: string;
  label: string;
  initialValue?: string;
  confirmLabel?: string;
  // Returns a message to show and keep the dialog open, or null when the value is acceptable.
  // Receives the value as typed; trim inside if whitespace should not count.
  validate?: (value: string) => string | null;
}

type Request =
  | { kind: "confirm"; options: ConfirmOptions; resolve: (value: boolean) => void }
  | { kind: "prompt"; options: PromptOptions; resolve: (value: string | null) => void };

export function useDialogs(): {
  dialogs: ReactNode;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  prompt: (options: PromptOptions) => Promise<string | null>;
} {
  const [request, setRequest] = useState<Request | null>(null);
  // A request that is replaced or abandoned (the component unmounts) resolves as cancelled,
  // so an awaiting handler never hangs.
  const current = useRef<Request | null>(null);
  const cancelPending = useCallback(() => {
    const pending = current.current;
    if (pending?.kind === "confirm") pending.resolve(false);
    else pending?.resolve(null);
  }, []);
  useEffect(() => cancelPending, [cancelPending]);

  const confirm = useCallback(
    (options: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        cancelPending();
        const next: Request = { kind: "confirm", options, resolve };
        current.current = next;
        setRequest(next);
      }),
    [cancelPending],
  );
  const prompt = useCallback(
    (options: PromptOptions) =>
      new Promise<string | null>((resolve) => {
        cancelPending();
        const next: Request = { kind: "prompt", options, resolve };
        current.current = next;
        setRequest(next);
      }),
    [cancelPending],
  );

  const close = () => {
    current.current = null;
    setRequest(null);
  };
  let dialogs: ReactNode = null;
  if (request?.kind === "confirm") {
    const { options, resolve } = request;
    const answer = (value: boolean) => {
      close();
      resolve(value);
    };
    dialogs = (
      <Modal open onClose={() => answer(false)} title={options.title ?? "Are you sure?"} role="alertdialog">
        <p>{options.message}</p>
        <div className="modal-actions">
          <Button variant="ghost" size="sm" onClick={() => answer(false)}>
            {options.cancelLabel ?? "Cancel"}
          </Button>
          <Button
            variant={options.danger ? "danger" : "primary"}
            size="sm"
            autoFocus
            onClick={() => answer(true)}
          >
            {options.confirmLabel ?? "Confirm"}
          </Button>
        </div>
      </Modal>
    );
  } else if (request?.kind === "prompt") {
    const { options, resolve } = request;
    dialogs = (
      <PromptDialog
        options={options}
        onDone={(value) => {
          close();
          resolve(value);
        }}
      />
    );
  }
  return { dialogs, confirm, prompt };
}

function PromptDialog({
  options,
  onDone,
}: {
  options: PromptOptions;
  onDone: (value: string | null) => void;
}) {
  const [value, setValue] = useState(options.initialValue ?? "");
  const [error, setError] = useState<string | undefined>();

  function submit(event: FormEvent) {
    event.preventDefault();
    const message = options.validate?.(value) ?? null;
    if (message) {
      setError(message);
      return;
    }
    onDone(value);
  }

  return (
    <Modal open onClose={() => onDone(null)} title={options.title}>
      <form onSubmit={submit} noValidate>
        <Input
          label={options.label}
          value={value}
          error={error}
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            setValue(event.target.value);
            setError(undefined);
          }}
        />
        <div className="modal-actions">
          <Button type="button" variant="ghost" size="sm" onClick={() => onDone(null)}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="sm">
            {options.confirmLabel ?? "OK"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
