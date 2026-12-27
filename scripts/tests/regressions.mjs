import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";
import AdmZip from "adm-zip";
import * as vault from "../../src/main/vault.ts";
import * as links from "../../src/shared/note-links.ts";
import { SerialQueue } from "../../src/shared/serial-queue.ts";
import * as storage from "../../src/shared/storage.ts";
import * as databaseExport from "../../src/main/database-export.ts";
import * as branchExport from "../../src/main/branch-export.ts";
import * as communityCatalog from "../../src/main/community-catalog.ts";
import { DraftWrites } from "../../src/renderer/lib/draft-writes.ts";
import { createSettingsStore } from "../../src/main/settings-store.ts";
import { validateCustomCss } from "../../src/shared/theme-customization.ts";
import { EditorSelection, EditorState, Transaction } from "@codemirror/state";
import * as markdownFormat from "../../src/renderer/lib/markdown-format.ts";
import { mkdir, readdir } from "node:fs/promises";

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "../..");
function loadModule(relative, mocks) {
  const filename = path.join(root, relative);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const module = { exports: {} };
  vm.runInNewContext(
    outputText,
    {
      module,
      exports: module.exports,
      __filename: filename,
      __dirname: path.dirname(filename),
      require: (id) => (Object.hasOwn(mocks, id) ? mocks[id] : require(id)),
      process,
      console,
      Buffer,
      URL,
      TextDecoder,
      setTimeout,
      clearTimeout,
    },
    { filename },
  );
  return module.exports;
}

// The production addon is rebuilt for Electron in CI. Run the actual search
// functions against Node's FTS5 engine without rebuilding that addon for tests.
class TestDatabase {
  constructor(filename = ":memory:") {
    this.db = new DatabaseSync(filename);
    this.db.exec("PRAGMA busy_timeout = 0");
  }
  exec(sql) {
    try {
      return this.db.exec(sql);
    } catch (error) {
      if (error.errcode === 5) error.code = "SQLITE_BUSY";
      if (error.errcode === 6) error.code = "SQLITE_LOCKED";
      throw error;
    }
  }
  prepare(sql) {
    return this.db.prepare(sql);
  }
  close() {
    this.db.close();
  }
  transaction(fn) {
    return () => {
      this.exec("BEGIN");
      try {
        const value = fn();
        this.exec("COMMIT");
        return value;
      } catch (error) {
        this.exec("ROLLBACK");
        throw error;
      }
    };
  }
}
const search = loadModule("src/main/search.ts", {
  "node:module": { createRequire: () => () => TestDatabase },
  "./vault": vault,
  "../shared/note-links": links,
});

const branchLocks = loadModule("src/main/branch-lock.ts", {
  "node:module": { createRequire: () => () => TestDatabase },
  "../shared/storage": storage,
});

// The Electron-independent domain service (see docs/ELECTRON_MIGRATION_REVIEW.md, Phase 1).
// Loaded once; every harness below calls createDriftleafService(...) fresh so sessions stay
// isolated between independent harness instances without re-loading the module each time.
const serviceModule = loadModule("src/main/service.ts", {
  "../shared/serial-queue": { SerialQueue },
  "./branch-lock": branchLocks,
  "./vault": vault,
  "./search": search,
  "./database-export": databaseExport,
  "./branch-export": branchExport,
  "./community-catalog": communityCatalog,
});

const extensionAccessModule = loadModule("src/main/extension-access.ts", {
  "./vault": vault,
  "./search": search,
});

async function temporaryBranch(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "driftleaf-regression-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// A minimal ServiceHost for tests: no real dialogs/updater/settings-directory, just enough
// for the session/command logic under test. Pass `overrides.settings` to swap in a
// settings store that fails, as the real app's settings directory might.
function fakeHost(overrides = {}) {
  return {
    settings: overrides.settings ?? {
      readSettings: async () => ({ noteHistoryLimit: 10, trashRetentionDays: 30 }),
      patchSettings: async () => ({}),
    },
    updates: {
      status: () => ({}),
      check: async () => ({}),
      download: async () => ({}),
      openDownload: async () => {},
    },
    onSessionReset: () => {},
    pickDirectory: async () => null,
    pickBackupDirectory: async () => null,
    pickBackupDestination: async () => null,
    pickImportFiles: async () => null,
    pickExtensionFile: async () => null,
    pickExportDestination: async () => null,
    pickSaveDestination: async () => null,
    openExternal: async () => {},
    diagnosticsExtras: () => ({ version: "test", runtime: "test" }),
    ...overrides,
  };
}

// Exercises the production TypeScript service directly — this is the only adapter now
// that the Electron IPC layer (src/main/ipc.ts) has been removed; the Tauri shell's own
// command surface is tested separately in src-tauri's Rust tests.
function serviceHarness(hostOverrides) {
  return serviceModule.createDriftleafService(fakeHost(hostOverrides));
}

function serviceInvoke(service) {
  return (method, ...args) => {
    switch (method) {
      case "vault.create":
        return service.vault.create(...args);
      case "vault.unlock":
        return service.vault.unlock(...args);
      case "vault.lock":
        return service.vault.lock();
      case "vault.hasPassphrase":
        return service.vault.hasPassphrase(...args);
      case "notes.create":
        return service.notes.create(...args);
      case "notes.write":
        return service.notes.write(...args);
      case "notes.read":
        return service.notes.read(...args);
      default:
        throw new Error(`Unmapped contract method: ${method}`);
    }
  };
}

// Shared assertions: create, prove the passphrase is recorded, round-trip a note through
// write/read, lock, then prove the session is really gone (Finding #2's invariant — no
// command can still see the vault once locked). `call(method, ...args)` is adapter-agnostic.
async function runCoreCommandContract(call, directory) {
  await call("vault.create", directory, "contract-passphrase", "blank");
  assert.equal(await call("vault.hasPassphrase", directory), true);
  const note = await call("notes.create", "", "Contract note");
  await call("notes.write", note.id, "hello from the contract test");
  assert.equal(await call("notes.read", note.id), "hello from the contract test");
  await call("vault.lock");
  await assert.rejects(call("notes.read", note.id), /No branch is unlocked/);
}

test("service contract: core session/note commands work directly against the service", async () => {
  await temporaryBranch(async (directory) => {
    const service = serviceHarness();
    await runCoreCommandContract(serviceInvoke(service), directory);
  });
});

test("recreating a branch leaves all encryption metadata and existing notes intact", async () => {
  await temporaryBranch(async (directory) => {
    const original = await vault.createVault(directory, "original");
    const note = await vault.createNote(original, "", "Keep me");
    await vault.writeNote(original, note.id, "Original private content");
    // Use actual names from the initialized directory, including every root metadata file.
    const { readdir } = await import("node:fs/promises");
    const metadata = path.join(directory, ".driftleaf");
    const names = (await readdir(metadata, { withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => e.name);
    const before = await Promise.all(names.map((name) => readFile(path.join(metadata, name))));
    await assert.rejects(vault.createVault(directory, "replacement"), /already contains a branch/);
    const after = await Promise.all(names.map((name) => readFile(path.join(metadata, name))));
    assert.deepEqual(after, before);
    const reopened = await vault.unlockVault(directory, "original");
    assert.equal(await vault.readNote(reopened.vault, note.id), "Original private content");
  });
});

test("only one concurrent creator can reserve a branch", async () => {
  await temporaryBranch(async (directory) => {
    const results = await Promise.allSettled([
      vault.createVault(directory, "first"),
      vault.createVault(directory, "second"),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.filter((r) => r.status === "rejected").length, 1);
    const winner = results.findIndex((r) => r.status === "fulfilled");
    await vault.unlockVault(directory, winner === 0 ? "first" : "second");
  });
});

test("service op queue waits for complete writes and rejects writes queued after lock", async () => {
  await temporaryBranch(async (directory) => {
    const service = serviceHarness();
    await service.vault.create(directory, "passphrase", "blank");
    const note = await service.notes.create("", "Race");
    const writes = Array.from({ length: 8 }, (_, n) => service.notes.write(note.id, `revision ${n}`));
    const locking = service.vault.lock();
    const late = assert.rejects(service.notes.write(note.id, "too late"), /No branch is unlocked/);
    await Promise.all([...writes, locking, late]);
    const reopened = await vault.unlockVault(directory, "passphrase");
    assert.equal(await vault.readNote(reopened.vault, note.id), "revision 7");
  });
});

test("reindexing removes stale matches and links without duplicating graph nodes", () => {
  const index = search.openIndex();
  try {
    search.reindexNote(index, { id: "target", title: "Target", folderPath: "" }, "");
    search.reindexNote(
      index,
      { id: "note", title: "Old title", folderPath: "" },
      "obsoleteword [[Target]]",
    );
    search.reindexNote(
      index,
      { id: "note", title: "New title", folderPath: "Moved" },
      "currentword",
    );
    search.reindexNote(
      index,
      { id: "note", title: "New title", folderPath: "Moved" },
      "currentword",
    );
    assert.equal(search.search(index, "obsoleteword").length, 0);
    assert.equal(search.search(index, "currentword").length, 1);
    assert.equal(search.search(index, "currentword")[0].folderPath, "Moved");
    assert.equal(search.buildNoteGraph(index).nodes.length, 2);
    assert.equal(search.buildNoteGraph(index).edges.length, 0);
  } finally {
    index.db.close();
  }
});

test("failed drafts survive for retry and prevent a successful flush acknowledgement", async () => {
  const drafts = new DraftWrites();
  let fail = true;
  let persisted = "";
  drafts.set("note", async () => {
    if (fail) throw new Error("Disk full");
    persisted = "keep this edit";
  });
  await assert.rejects(drafts.flush(), /Disk full/);
  assert.equal(persisted, "");
  fail = false;
  await drafts.flush();
  assert.equal(persisted, "keep this edit");
});

test("a rejected snapshot draft is dropped so it cannot block later flushes", async () => {
  const drafts = new DraftWrites();
  let noteWrites = 0;
  drafts.set("canvas", async () => {
    throw new Error("The canvas contains an invalid item");
  }, { discardOnFailure: true });
  drafts.set("note:a", async () => {
    noteWrites += 1;
  });
  await assert.rejects(drafts.flush(), /invalid item/);
  // The canvas draft is gone, so the next flush reaches the note instead of failing again.
  await drafts.flush();
  assert.equal(noteWrites, 1);
});

test("close flush waits for in-flight saves and the latest edit", async () => {
  const drafts = new DraftWrites();
  let release;
  let started;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const persisted = [];
  drafts.set("note", async () => {
    started();
    await gate;
    persisted.push("first");
  });
  const autosave = drafts.flush();
  await entered;
  drafts.set("note", async () => {
    persisted.push("latest");
  });
  let closed = false;
  const close = drafts.flush().then(() => {
    closed = true;
  });
  await Promise.resolve();
  assert.equal(closed, false);
  release();
  await Promise.all([autosave, close]);
  assert.deepEqual(persisted, ["first", "latest"]);
  assert.equal(closed, true);
});

test("independent sessions cannot unlock the same branch until the owner locks it", async () => {
  await temporaryBranch(async (directory) => {
    const first = serviceHarness();
    const second = serviceHarness();
    try {
      await first.vault.create(directory, "passphrase", "blank");
      await assert.rejects(second.vault.unlock(directory, "passphrase"), /already open/);
      await first.vault.lock();
      await second.vault.unlock(directory, "passphrase");
    } finally {
      await first.vault.lock();
      await second.vault.lock();
    }
  });
});

test("failed unlock and failed session setup release the writer lock", async () => {
  await temporaryBranch(async (directory) => {
    await vault.createVault(directory, "passphrase");
    const first = serviceHarness();
    await assert.rejects(first.vault.unlock(directory, "wrong"), /Incorrect passphrase/);
    const broken = serviceHarness({
      settings: {
        readSettings: async () => {
          throw new Error("Settings are unreadable");
        },
        patchSettings: async () => ({}),
      },
    });
    await assert.rejects(broken.vault.unlock(directory, "passphrase"), /unreadable/);
    try {
      await first.vault.unlock(directory, "passphrase");
    } finally {
      await first.vault.lock();
    }
  });
});

test("a branch opens even when the app settings cannot be saved", async () => {
  await temporaryBranch(async (directory) => {
    await vault.createVault(directory, "passphrase");
    const service = serviceHarness({
      settings: {
        readSettings: async () => ({ noteHistoryLimit: 10, trashRetentionDays: 30 }),
        patchSettings: async () => {
          throw new Error("Settings are read-only");
        },
      },
    });
    await service.vault.unlock(directory, "passphrase");
    assert.ok(Array.isArray(await service.notes.list()));
    await service.vault.lock();
  });
});

test("backup includes flushed drafts but excludes the live writer lock", async () => {
  await temporaryBranch(async (directory) => {
    const source = path.join(directory, "source");
    const destination = path.join(directory, "backups");
    const { mkdir, access } = await import("node:fs/promises");
    await mkdir(destination);
    const lock = await branchLocks.acquireBranchLock(source, true);
    try {
      const branch = await vault.createVault(source, "passphrase");
      const note = await vault.createNote(branch, "", "Pending draft");
      const drafts = new DraftWrites();
      drafts.set("note", () => vault.writeNote(branch, note.id, "Latest edit"));
      await drafts.flush();
      const backup = await vault.createVaultBackup(branch, destination);
      await assert.rejects(access(path.join(backup, storage.BRANCH_LOCK_FILENAME)), {
        code: "ENOENT",
      });
      const restored = await vault.unlockVault(backup, "passphrase");
      assert.equal(await vault.readNote(restored.vault, note.id), "Latest edit");
    } finally {
      lock.release();
    }
  });
});

test("OS writer lock is released after another process crashes", async () => {
  await temporaryBranch(async (directory) => {
    const filename = path.join(directory, storage.BRANCH_LOCK_FILENAME);
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('BEGIN EXCLUSIVE');
      process.on('message', () => {});
      process.send('locked');
    `,
        filename,
      ],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    try {
      const [message] = await once(child, "message");
      assert.equal(message, "locked");
      await assert.rejects(branchLocks.acquireBranchLock(directory), /already open/);
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      const lock = await branchLocks.acquireBranchLock(directory);
      lock.release();
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
    }
  });
});

test("failed canvas writes remain queued and persist the newest revision on retry", async () => {
  const drafts = new DraftWrites();
  let persisted;
  drafts.set("canvas", async () => {
    throw new Error("Read-only branch");
  });
  await assert.rejects(drafts.flush(), /Read-only/);
  drafts.set("canvas", async () => {
    persisted = [{ id: "card", x: 20, y: 30 }];
  });
  await drafts.flush();
  assert.deepEqual(persisted, [{ id: "card", x: 20, y: 30 }]);
});


test("shared extension access enforces sender, grants, revocation, removal, and session generation", async () => {
  await temporaryBranch(async directory => {
    const service = serviceHarness();
    await service.vault.create(directory, "test-passphrase", "blank");
    try {
      const current = service.__internal.requireVault();
      const extension = await vault.installExtension(current, "Reader", "void 0;");
      const note = await service.notes.create("", "Private note");
      await service.notes.write(note.id, "private content");
      const context = { extensionId: extension.id, generation: service.__internal.generation() };
      const access = extensionAccessModule.createExtensionAccess(service, sender => sender === "owned-window" ? context : undefined);
      await assert.rejects(access.readNote("other-window", note.id), /not an active/);
      await assert.rejects(access.readNote("owned-window", note.id), /not been granted/);
      await service.extensions.setPermissions(extension.id, ["read_notes"], []);
      assert.equal(await access.readNote("owned-window", note.id), "private content");
      await assert.rejects(access.graph("owned-window"), /not been granted/);
      // Queue revocation before a read: authorization must run when the read executes.
      const revoke = service.extensions.setPermissions(extension.id, [], []);
      const denied = assert.rejects(access.readNote("owned-window", note.id), /not been granted/);
      await Promise.all([revoke, denied]);
      await service.extensions.setPermissions(extension.id, ["read_notes"], []);
      await service.vault.lock();
      await service.vault.unlock(directory, "test-passphrase");
      await assert.rejects(access.readNote("owned-window", note.id), /not an active/);
      context.generation = service.__internal.generation();
      assert.equal(await access.readNote("owned-window", note.id), "private content");
      await service.extensions.remove(extension.id);
      await assert.rejects(access.listNotes("owned-window"), /removed/);
    } finally { await service.vault.lock(); }
  });
});

test("shared extension database reads hide ungranted databases and related columns", async () => {
  await temporaryBranch(async directory => {
    const service = serviceHarness();
    await service.vault.create(directory, "test-passphrase", "blank");
    try {
      const current = service.__internal.requireVault();
      const hidden = await vault.createDatabase(current, "Secret", "", [{ id: "hidden-title", name: "Name", type: "title" }], []);
      const visible = await vault.createDatabase(current, "Shared", "", [
        { id: "title", name: "Name", type: "title" },
        { id: "relation", name: "Secret relation", type: "relation", relationDatabaseId: hidden.id },
        { id: "rollup", name: "Secret rollup", type: "rollup", rollupRelationPropertyId: "relation", rollupTargetPropertyId: "hidden-title", rollupFunction: "count" },
      ], [{ id: "shared-row", values: { title: "Visible row", relation: [] }, createdAt: 1, updatedAt: 1 }]);
      const extension = await vault.installExtension(current, "Database reader", "void 0;");
      await service.extensions.setPermissions(extension.id, ["read_databases"], [visible.id]);
      const context = { extensionId: extension.id, generation: service.__internal.generation() };
      const access = extensionAccessModule.createExtensionAccess(service, () => context);
      const list = await access.listDatabases("owned-window");
      assert.deepEqual(Array.from(list, item => item.id), [visible.id]);
      await assert.rejects(access.readDatabase("owned-window", hidden.id), /not been granted/);
      const filtered = await access.readDatabase("owned-window", visible.id);
      assert.deepEqual(Array.from(filtered.properties, property => property.id), ["title"]);
      assert.deepEqual(Object.keys(filtered.rows[0].values), ["title"]);
      await service.extensions.setPermissions(extension.id, ["read_databases"], [visible.id, hidden.id]);
      const expanded = await access.readDatabase("owned-window", visible.id);
      assert.equal(expanded.properties.length, 3);
    } finally { await service.vault.lock(); }
  });
});

test("service: Trash round-trips through search, and restore puts a note back in the index", async () => {
  await temporaryBranch(async (directory) => {
    const service = serviceHarness();
    await service.vault.create(directory, "trash-passphrase", "blank");
    const note = await service.notes.create("", "Quarterly review");
    await service.notes.write(note.id, "zebrafish migration notes");
    assert.equal((await service.search.query("zebrafish")).length, 1);

    await service.notes.remove(note.id);
    assert.equal((await service.search.query("zebrafish")).length, 0);
    assert.ok(!(await service.notes.list()).some((n) => n.id === note.id));
    const trash = await service.trash.list();
    assert.deepEqual(trash.map((item) => [item.kind, item.id, item.title]), [
      ["note", note.id, "Quarterly review"],
    ]);

    await assert.rejects(service.trash.restore("folder", note.id), /Unknown Trash item type/);
    await service.trash.restore("note", note.id);
    assert.equal((await service.search.query("zebrafish")).length, 1);
    assert.equal(await service.notes.read(note.id), "zebrafish migration notes");

    await service.notes.remove(note.id);
    await service.trash.purge("note", note.id);
    assert.deepEqual(await service.trash.list(), []);
    await service.notes.remove((await service.notes.list())[0].id);
    assert.equal(await service.trash.empty(), 1);
    await service.vault.lock();
    await assert.rejects(service.trash.list(), /No branch is unlocked/);
  });
});

test("service: attachments cross the bridge as base64 and can be saved as a decrypted copy", async () => {
  await temporaryBranch(async (directory) => {
    const saveTarget = path.join(directory, "..", `driftleaf-saved-${Date.now()}.bin`);
    const service = serviceHarness({ pickSaveDestination: async () => saveTarget });
    try {
      await service.vault.create(directory, "attachment-passphrase", "blank");
      const bytes = Buffer.from([0, 1, 2, 253, 254, 255, 10, 13]);
      const meta = await service.attachments.add("photo.png", "image/png", bytes.toString("base64"));
      assert.equal(meta.size, bytes.length);
      const read = await service.attachments.read(meta.id);
      assert.deepEqual(Buffer.from(read.dataBase64, "base64"), bytes);
      assert.deepEqual((await service.attachments.list()).map((item) => item.id), [meta.id]);

      await assert.rejects(service.attachments.add("x", "image/png", 42), /Invalid attachment data/);
      const chunkedBytes = Buffer.alloc(vault.ATTACHMENT_CHUNK_BYTES + 123, 42);
      const chunkedMeta = await service.attachments.add(
        "chunked.bin",
        "application/octet-stream",
        chunkedBytes.toString("base64"),
      );
      assert.equal(chunkedMeta.size, chunkedBytes.length);
      assert.equal(chunkedMeta.chunkCount, 2);
      assert.deepEqual(
        Buffer.from((await service.attachments.read(chunkedMeta.id)).dataBase64, "base64"),
        chunkedBytes,
      );
      await service.attachments.remove(chunkedMeta.id);

      assert.equal(await service.attachments.saveCopy(meta.id), true);
      assert.deepEqual(await readFile(saveTarget), bytes);
      // Freshly added, so the grace period protects it even though no note refers to it.
      // Spread: the service runs in its own vm realm, so its object literals have a
      // different Object.prototype than this file's and fail a strict deepEqual as-is.
      assert.deepEqual({ ...(await service.attachments.unused()) }, { count: 0, bytes: 0 });
      assert.deepEqual({ ...(await service.attachments.removeUnused()) }, { count: 0, bytes: 0 });
      await service.vault.lock();
      await assert.rejects(service.attachments.read(meta.id), /No branch is unlocked/);
    } finally {
      await rm(saveTarget, { force: true });
    }
  });
});

test("service: a large attachment can be uploaded in pieces, and a bad upload leaves nothing behind", async () => {
  await temporaryBranch(async (directory) => {
    const service = serviceHarness();
    await service.vault.create(directory, "upload-passphrase", "blank");
    const bytes = Buffer.alloc(vault.ATTACHMENT_CHUNK_BYTES * 2 + 7, 9);
    const { uploadId } = await service.attachments.beginUpload(
      "big.bin",
      "application/octet-stream",
      bytes.length,
    );
    for (let offset = 0; offset < bytes.length; offset += vault.ATTACHMENT_CHUNK_BYTES) {
      await service.attachments.appendUpload(
        uploadId,
        bytes.subarray(offset, offset + vault.ATTACHMENT_CHUNK_BYTES).toString("base64"),
      );
    }
    const meta = await service.attachments.finishUpload(uploadId);
    assert.equal(meta.size, bytes.length);
    assert.equal(meta.chunkCount, 3);
    assert.deepEqual({ ...(await service.attachments.meta(meta.id)) }, { ...meta });
    assert.deepEqual(
      Buffer.from((await service.attachments.read(meta.id)).dataBase64, "base64"),
      bytes,
    );
    // A finished upload is closed.
    await assert.rejects(service.attachments.appendUpload(uploadId, "AA=="), /not open/);

    // Too much data ends the upload; ending early is refused; both leave no attachment.
    const over = await service.attachments.beginUpload("a", "text/plain", 4);
    await assert.rejects(
      service.attachments.appendUpload(over.uploadId, Buffer.alloc(5).toString("base64")),
      /More data arrived/,
    );
    await assert.rejects(service.attachments.finishUpload(over.uploadId), /not open/);
    const short = await service.attachments.beginUpload("a", "text/plain", 4);
    await service.attachments.appendUpload(short.uploadId, Buffer.alloc(2).toString("base64"));
    await assert.rejects(service.attachments.finishUpload(short.uploadId), /before all of its data/);
    assert.equal((await service.attachments.list()).length, 1);

    // At most a few uploads at once, and locking drops the rest.
    const open = [];
    for (let index = 0; index < 4; index += 1) {
      open.push(await service.attachments.beginUpload("a", "text/plain", 4));
    }
    await assert.rejects(service.attachments.beginUpload("a", "text/plain", 4), /Too many uploads/);
    await service.vault.lock();
    await service.vault.unlock(directory, "upload-passphrase");
    await assert.rejects(service.attachments.appendUpload(open[0].uploadId, "AA=="), /not open/);
    await service.vault.lock();
  });
});

test("service: passphrase change takes effect for the next unlock and export honours the picker", async () => {
  await temporaryBranch(async (directory) => {
    const exportParent = `${directory}-export`;
    await mkdir(exportParent);
    let picked = null;
    const service = serviceHarness({ pickBackupDestination: async () => picked });
    try {
      await service.vault.create(directory, "first-passphrase", "blank");
      const note = await service.notes.create("", "Exported note");
      await service.notes.write(note.id, "plain text out");

      assert.equal(await service.vault.exportPlaintext(), null, "a cancelled picker exports nothing");
      assert.deepEqual(await readdir(exportParent), []);
      picked = exportParent;
      const result = await service.vault.exportPlaintext();
      assert.equal(result.notes, 2);
      const archive = new AdmZip(result.path);
      const exportRoot = path.basename(result.path, ".zip");
      assert.equal(
        archive.readAsText(`${exportRoot}/Exported note.md`),
        "plain text out",
      );

      await assert.rejects(
        service.vault.changePassphrase("wrong", "second-passphrase"),
        /Current passphrase is incorrect/,
      );
      await service.vault.changePassphrase("first-passphrase", "second-passphrase");
      assert.equal(await service.notes.read(note.id), "plain text out");
      await service.vault.lock();
      await assert.rejects(service.vault.unlock(directory, "first-passphrase"), /Incorrect passphrase/);
      await service.vault.unlock(directory, "second-passphrase");
      assert.equal(await service.notes.read(note.id), "plain text out");
      await service.vault.lock();
    } finally {
      await rm(exportParent, { recursive: true, force: true });
    }
  });
});

test("settings store only persists auto-lock values the UI offers", async () => {
  await temporaryBranch(async (directory) => {
    const store = createSettingsStore(directory);
    assert.equal((await store.readSettings()).autoLockMinutes, 0);
    assert.equal((await store.readSettings()).noteHistoryLimit, 10);
    assert.equal((await store.readSettings()).trashRetentionDays, 30);
    assert.equal((await store.patchSettings({ autoLockMinutes: 15 })).autoLockMinutes, 15);
    assert.equal((await store.patchSettings({ autoLockMinutes: 7 })).autoLockMinutes, 0);
    assert.equal((await store.patchSettings({ autoLockMinutes: "5" })).autoLockMinutes, 0);
    assert.equal((await store.patchSettings({ noteHistoryLimit: 150 })).noteHistoryLimit, 100);
    assert.equal((await store.patchSettings({ noteHistoryLimit: 0 })).noteHistoryLimit, 0);
    assert.equal((await store.patchSettings({ trashRetentionDays: 90 })).trashRetentionDays, 90);
    assert.equal((await store.patchSettings({ trashRetentionDays: 45 })).trashRetentionDays, 30);
    assert.equal((await store.patchSettings({ theme: "dark" })).autoLockMinutes, 0);
  });
});

test("settings store persists the typewriter scrolling preference", async () => {
  await temporaryBranch(async (directory) => {
    const store = createSettingsStore(directory);
    assert.equal((await store.readSettings()).typewriterScrolling, false);
    assert.equal((await store.patchSettings({ typewriterScrolling: true })).typewriterScrolling, true);
    assert.equal((await store.readSettings()).typewriterScrolling, true);
    assert.equal(
      (await store.patchSettings({ typewriterScrolling: "enabled" })).typewriterScrolling,
      false,
    );
  });
});

test("settings store validates accent colors and network-free custom CSS", async () => {
  await temporaryBranch(async (directory) => {
    const store = createSettingsStore(directory);
    const updated = await store.patchSettings({
      accentColor: "#4A7A5C",
      customCss: '.app { color: red; } .note::after { content: "url(ignored)"; }',
    });
    assert.equal(updated.accentColor, "#4a7a5c");
    assert.equal(updated.customCss, '.app { color: red; } .note::after { content: "url(ignored)"; }');
    assert.equal(
      (await store.readSettings()).customCss,
      '.app { color: red; } .note::after { content: "url(ignored)"; }',
    );
    await assert.rejects(store.patchSettings({ accentColor: "red" }), /six-digit hex color/);
    await assert.rejects(
      store.patchSettings({
        customCss: "/* safe */ .app { background: url/**/(https://example.test/x); }",
      }),
      /external resources/,
    );
    assert.throws(
      () => validateCustomCss(".app { background: image-set ('remote.png' 1x); }"),
      /external resources/,
    );
    // A browser ends a string at a raw newline, so this url() is real CSS even though a
    // quote-matching scan sees it inside the string that closes on the last line.
    for (const newline of ["\n", "\r", "\f"]) {
      assert.throws(
        () =>
          validateCustomCss(
            `a{content:"${newline}}${newline}.app{background:url(https://example.test/x)}${newline}b{content:"${newline}}`,
          ),
        /unfinished string/,
      );
    }
  });
});

test("every bridge call is in the renderer allowlist, and the allowlists agree", () => {
  const readList = (file) => JSON.parse(readFileSync(path.join(root, file), "utf8"));
  const tauriList = readList("src-tauri/public-methods.json");
  const sidecarList = readList("sidecar/public-methods.json");
  assert.deepEqual(tauriList, sidecarList);
  const bridge = readFileSync(path.join(root, "src/tauri-bridge/index.ts"), "utf8");
  const called = [...bridge.matchAll(/call\("([a-zA-Z]+\.[a-zA-Z]+)"/g)].map((match) => match[1]);
  assert.ok(called.length > 40, "the bridge scan should find the renderer's calls");
  assert.deepEqual(
    called.filter((method) => !tauriList.includes(method)),
    [],
  );
  const service = readFileSync(path.join(root, "crates/driftleaf-core/src/service.rs"), "utf8");
  // The shell's code lives in lib.rs, which both the desktop binary and Android load.
  const shell = readFileSync(path.join(root, "src-tauri/src/lib.rs"), "utf8");
  assert.deepEqual(
    tauriList.filter((method) => !service.includes(`"${method}"`) && !shell.includes(`"${method}"`)),
    [],
  );
});

test("branch personalization is encrypted, normalized, and survives reopening", async () => {
  await temporaryBranch(async (directory) => {
    const service = serviceHarness();
    await service.vault.create(directory, "personalization-passphrase", "blank");
    assert.deepEqual(await service.personalization.read(), {
      displayName: "",
      greetingLines: [],
    });
    const saved = await service.personalization.update({
      displayName: "  Alex  ",
      greetingLines: ["  Make room for a new idea.  ", ""],
    });
    assert.deepEqual(saved, {
      displayName: "Alex",
      greetingLines: ["Make room for a new idea."],
    });
    await assert.rejects(
      service.personalization.update({ displayName: "x".repeat(81), greetingLines: [] }),
      /80 characters or shorter/,
    );
    await service.vault.lock();
    await service.vault.unlock(directory, "personalization-passphrase");
    assert.deepEqual(await service.personalization.read(), saved);
    await service.vault.lock();
  });
});

test("service: errors from the storage layer keep their exact message across the vm realm", async () => {
  await temporaryBranch(async (directory) => {
    const service = serviceHarness();
    await service.vault.create(directory, "realm-passphrase", "blank");
    await service.vault.lock();
    // vault.ts runs in this file's realm and service.ts in its own, exactly as in the
    // packaged sidecar. The message must arrive verbatim, not as "Error: Incorrect passphrase".
    await assert.rejects(service.vault.unlock(directory, "wrong"), (error) => {
      assert.equal(error.message, "Incorrect passphrase");
      return true;
    });
    // A missing file is an fs error from the host realm; it must still be translated.
    await rm(path.join(directory, ".driftleaf", "vault.json"));
    await assert.rejects(service.vault.unlock(directory, "realm-passphrase"), (error) => {
      assert.equal(error.message, "A branch file is missing. The branch folder may have moved.");
      return true;
    });
  });
});

// The touch toolbar's formatting commands, run against a bare editor state. `«` and `»`
// in the input mark the selection; the result is the text with the selection marked.
function runFormat(command, marked) {
  const anchor = marked.indexOf("«");
  const head = marked.indexOf("»") - 1;
  const doc = marked.replace("«", "").replace("»", "");
  const view = {
    state: EditorState.create({ doc, selection: EditorSelection.single(anchor, head) }),
    dispatch(spec) {
      this.state = (spec instanceof Transaction ? spec : this.state.update(spec)).state;
    },
  };
  command(view);
  const { from, to } = view.state.selection.main;
  const text = view.state.doc.toString();
  return `${text.slice(0, from)}«${text.slice(from, to)}»${text.slice(to)}`;
}

test("markdown toolbar: bold wraps, unwraps, and opens an empty pair", () => {
  const bold = markdownFormat.toggleWrap("**");
  assert.equal(runFormat(bold, "say «hi» now"), "say **«hi»** now");
  assert.equal(runFormat(bold, "say **«hi»** now"), "say «hi» now");
  assert.equal(runFormat(bold, "say «**hi**» now"), "say «hi» now");
  assert.equal(runFormat(bold, "say «» now"), "say **«»** now");
});

test("markdown toolbar: italic and bold in the same character do not undo each other", () => {
  const italic = markdownFormat.toggleWrap("_");
  assert.equal(runFormat(italic, "say _«hi»_ now"), "say «hi» now");
  assert.equal(runFormat(italic, "say «_hi_» now"), "say «hi» now");
  assert.equal(runFormat(italic, "say __«hi»__ now"), "say ___«hi»___ now");
  assert.equal(runFormat(italic, "say ___«hi»___ now"), "say __«hi»__ now");
  assert.equal(runFormat(italic, "say «__hi__» now"), "say _«__hi__»_ now");
});

test("markdown toolbar: line markers replace each other and toggle off", () => {
  const bullet = markdownFormat.toggleLinePrefix("- ");
  const task = markdownFormat.toggleLinePrefix("- [ ] ");
  assert.equal(runFormat(bullet, "on«e»"), "- on«e»");
  assert.equal(runFormat(bullet, "- on«e»"), "on«e»");
  assert.equal(runFormat(task, "## Head«»"), "- [ ] Head«»");
  assert.equal(runFormat(bullet, "  ind«ent»"), "  - ind«ent»");
  assert.equal(runFormat(bullet, "«a\nb»"), "- «a\n- b»");
});

test("markdown toolbar: links leave the cursor where the user types next", () => {
  const link = markdownFormat.insertPair("[", "](url)", "url");
  assert.equal(runFormat(link, "see «docs» here"), "see [docs](«url») here");
  assert.equal(runFormat(link, "see «» here"), "see [«»](url) here");
  assert.equal(runFormat(markdownFormat.insertPair("[[", "]]"), "x «» y"), "x [[«»]] y");
});
