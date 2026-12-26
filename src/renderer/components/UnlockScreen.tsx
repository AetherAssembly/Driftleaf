import { useEffect, useState } from "react";
import { Button, Card, Input, Modal } from "@aetherAssembly/ui";
import type { BranchListEntry, VaultRecoveryReport, VaultTemplateId } from "../../shared/ipc";
import { isAndroid } from "../lib/android";

interface UnlockScreenProps {
  onUnlocked: (recovery?: VaultRecoveryReport) => void;
  version: string;
}

export function UnlockScreen({ onUnlocked, version }: UnlockScreenProps) {
  const [rootPath, setRootPath] = useState<string | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [mode, setMode] = useState<"create" | "unlock" | null>(null);
  const [template, setTemplate] = useState<VaultTemplateId>("blank");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [lastVaultPath, setLastVaultPath] = useState<string | null>(null);
  const [confirmingNoRecovery, setConfirmingNoRecovery] = useState(false);
  const [acknowledgedNoRecovery, setAcknowledgedNoRecovery] = useState(false);

  // Android keeps branches in the app's own storage and lists them here, in place of the
  // folder pickers the desktop app uses.
  const branchApi = isAndroid ? window.driftleaf.branches : undefined;
  const [branchList, setBranchList] = useState<BranchListEntry[]>([]);
  const [namingBranch, setNamingBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");

  useEffect(() => {
    void window.driftleaf.settings.read().then((s) => setLastVaultPath(s.lastVaultPath));
    if (branchApi) void branchApi.list().then(setBranchList);
  }, [branchApi]);

  async function openLegacyVault(path: string) {
    setBusy(true);
    setError(null);
    try {
      const recovery = await window.driftleaf.vault.unlock(path, "");
      onUnlocked(recovery);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to open branch");
      setRootPath(path);
      setMode("unlock");
    } finally {
      setBusy(false);
    }
  }

  async function choosePath(next: "create" | "unlock") {
    setError(null);
    try {
      const picked = await window.driftleaf.vault.pickDirectory();
      if (picked) await openFolder(picked, next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open that folder");
    }
  }

  async function refreshBranchList() {
    if (branchApi) setBranchList(await branchApi.list());
  }

  async function createListedBranch() {
    if (!branchApi) return;
    setError(null);
    try {
      const folder = await branchApi.createFolder(newBranchName);
      setNamingBranch(false);
      setNewBranchName("");
      await openFolder(folder, "create");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the branch folder");
    }
  }

  async function importListedBranch() {
    if (!branchApi) return;
    setBusy(true);
    setError(null);
    try {
      const imported = await branchApi.importArchive();
      await refreshBranchList();
      if (imported) await openFolder(imported, "unlock");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not import the branch");
    } finally {
      setBusy(false);
    }
  }

  async function openFolder(picked: string, next: "create" | "unlock") {
    setError(null);

    if (next === "unlock") {
      let needsPassphrase: boolean;
      try {
        needsPassphrase = await window.driftleaf.vault.hasPassphrase(picked);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not open that folder");
        return;
      }
      if (!needsPassphrase) {
        await openLegacyVault(picked);
        return;
      }
    }

    setRootPath(picked);
    setMode(next);
    if (next === "create") setTemplate("blank");
  }

  async function performSubmit() {
    if (!rootPath || !mode) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === "create") {
        if (!passphrase || passphrase.trim().length === 0) {
          throw new Error("A passphrase is required to create a branch.");
        }
        await window.driftleaf.vault.create(rootPath, passphrase, template);
        onUnlocked();
      } else {
        const recovery = await window.driftleaf.vault.unlock(rootPath, passphrase);
        onUnlocked(recovery);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to open branch");
    } finally {
      setBusy(false);
    }
  }

  function submit() {
    if (mode === "create") {
      if (!passphrase || passphrase.trim().length === 0) {
        setError("A passphrase is required to create a branch.");
        return;
      }
      if (!acknowledgedNoRecovery) {
        setConfirmingNoRecovery(true);
        return;
      }
    }
    void performSubmit();
  }

  function confirmNoRecovery() {
    setConfirmingNoRecovery(false);
    setAcknowledgedNoRecovery(true);
    void performSubmit();
  }

  return (
    <div className="unlock-screen">
      <Card header={<h1>Driftleaf</h1>}>
        {!mode && branchApi ? (
          namingBranch ? (
            <form
              className="unlock-screen__branches"
              onSubmit={(e) => {
                e.preventDefault();
                void createListedBranch();
              }}
            >
              <Input
                label="Branch name"
                autoFocus
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                error={error ?? undefined}
              />
              <div className="unlock-screen__actions">
                <Button type="submit" variant="primary">
                  Continue
                </Button>
                <Button type="button" variant="ghost" onClick={() => setNamingBranch(false)}>
                  Back
                </Button>
              </div>
            </form>
          ) : (
            <div className="unlock-screen__branches">
              {branchList.length > 0 ? (
                <ul className="unlock-screen__branch-list" aria-label="Branches on this device">
                  {branchList.map((branch) => (
                    <li key={branch.path}>
                      <Button
                        variant="secondary"
                        loading={busy}
                        onClick={() => void openFolder(branch.path, "unlock")}
                      >
                        {branch.name}
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="unlock-screen__template-hint">
                  No branches on this device yet. Create one, or import a branch .zip from
                  another device.
                </p>
              )}
              {error && (
                <p className="settings__error" role="alert">
                  {error}
                </p>
              )}
              <div className="unlock-screen__actions">
                <Button
                  variant={branchList.length > 0 ? "secondary" : "primary"}
                  onClick={() => {
                    setError(null);
                    setNamingBranch(true);
                  }}
                >
                  Create a new branch
                </Button>
                <Button variant="ghost" loading={busy} onClick={() => void importListedBranch()}>
                  Import a branch (.zip)
                </Button>
              </div>
            </div>
          )
        ) : !mode ? (
          <div className="unlock-screen__actions">
            {lastVaultPath && (
              <Button
                variant="primary"
                loading={busy}
                onClick={() => void openLegacyVault(lastVaultPath)}
              >
                Reopen {lastVaultPath.split(/[\\/]/).pop()}
              </Button>
            )}
            <Button
              variant={lastVaultPath ? "secondary" : "primary"}
              loading={busy}
              onClick={() => choosePath("create")}
            >
              Create a new branch
            </Button>
            <Button variant="secondary" loading={busy} onClick={() => choosePath("unlock")}>
              Open an existing branch
            </Button>
            {error && (
              <p className="settings__error" role="alert">
                {error}
              </p>
            )}
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <p className="unlock-screen__path">
              {branchApi ? rootPath?.split("/").pop() : rootPath}
            </p>
            {mode === "create" && (
              <label className="unlock-screen__template">
                Branch template
                <select
                  value={template}
                  onChange={(event) => setTemplate(event.target.value as VaultTemplateId)}
                >
                  <option value="blank">Blank branch</option>
                  <option value="general">General notes</option>
                  <option value="productivity">To-do / Productivity</option>
                  <option value="journal">Journal</option>
                  <option value="study">Study / School</option>
                </select>
                <span className="unlock-screen__template-hint">
                  You can browse and install community templates from the Extensions gallery after
                  opening your branch.
                </span>
              </label>
            )}
            <Input
              type="password"
              label="Passphrase"
              autoFocus
              value={passphrase}
              onChange={(e) => {
                setPassphrase(e.target.value);
                // A prior "I understand, create vault" acknowledgment was for the
                // passphrase that was in the field at the time — editing it afterward
                // (e.g. retrying after a failed create) shouldn't carry that acknowledgment
                // over to a passphrase the user never actually confirmed.
                setAcknowledgedNoRecovery(false);
                if (error) setError(null);
              }}
              error={error ?? undefined}
              hint={
                mode === "create"
                  ? "There is no password recovery — write this down somewhere safe."
                  : undefined
              }
            />
            <div className="unlock-screen__actions">
              <Button type="submit" variant="primary" loading={busy}>
                {mode === "create" ? "Create branch" : "Unlock"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setMode(null);
                  // Neither belongs to whichever branch is chosen next.
                  setPassphrase("");
                  setError(null);
                  setAcknowledgedNoRecovery(false);
                }}
              >
                Back
              </Button>
            </div>
          </form>
        )}
      </Card>
      <p className="unlock-screen__version">Version {version}</p>

      <Modal
        open={confirmingNoRecovery}
        onClose={() => setConfirmingNoRecovery(false)}
        title="This passphrase cannot be recovered"
      >
        <p>
          Driftleaf never stores or transmits your passphrase. If you forget it, there is no reset —
          your notes cannot be recovered.
        </p>
        <p>Write it down and keep it somewhere safe before you continue.</p>
        <div className="modal-actions">
          <Button variant="ghost" size="sm" onClick={() => setConfirmingNoRecovery(false)}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" onClick={confirmNoRecovery}>
            I understand, create branch
          </Button>
        </div>
      </Modal>
    </div>
  );
}
