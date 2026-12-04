// Storage-level tests for imports, Trash, passphrase change, attachments, and plaintext export.
// These run the production TypeScript in src/main directly (no service, no shell), the same
// way data-loss-integration.mjs does. Service-level coverage of the same features lives in
// regressions.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import * as vault from "../../src/main/vault.ts";
import { exportBranchPlaintext } from "../../src/main/branch-export.ts";
import { decrypt, encrypt, packPayload, unpackPayload } from "../../src/main/crypto.ts";

const PASSPHRASE = "correct horse 🌿 battery";

async function withBranch(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "driftleaf-features-"));
  try {
    const branch = await vault.createVault(root, PASSPHRASE, "blank");
    await run(branch, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const exists = (file) =>
  access(file).then(
    () => true,
    () => false,
  );
const noteFile = (root, id) => path.join(root, ".driftleaf", "notes", `${id}.enc`);
const databaseFile = (root, id) => path.join(root, ".driftleaf", `${id}.db.enc`);
const attachmentFile = (root, id) => path.join(root, ".driftleaf", "attachments", `${id}.enc`);
const titleProperty = () => ({ id: randomUUID(), name: "Title", type: "title" });

test("ENEX imports multiple notes and encrypts linked resources as attachments", async () => {
  await withBranch(async (branch, root) => {
    const resource = Buffer.from("Evernote image fixture");
    const hash = createHash("md5").update(resource).digest("hex");
    const enexPath = path.join(root, "export.enex");
    const malformedPath = path.join(root, "broken.enex");
    await writeFile(
      enexPath,
      `<?xml version="1.0"?>
<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export4.dtd">
<en-export>
  <note>
    <title>Ideas &amp; plans</title>
    <content><![CDATA[<?xml version="1.0"?><!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd"><en-note>Welcome<br/><en-todo checked="true"/><en-media type="image/png" hash="${hash}"/></en-note>]]></content>
    <resource><data encoding="base64">${resource.toString("base64")}</data><mime>image/png</mime><resource-attributes><file-name>diagram.png</file-name></resource-attributes></resource>
  </note>
  <note><title>Empty note</title><content><![CDATA[<en-note>Plain text</en-note>]]></content></note>
</en-export>`,
    );
    await writeFile(malformedPath, "<en-export><note></en-export>");

    const result = await vault.importFiles(branch, [enexPath, malformedPath], "Evernote");
    assert.equal(result.imported.length, 2);
    assert.equal(result.imported[0].title, "Ideas & plans");
    assert.equal(result.imported[1].title, "Empty note");
    assert.equal(result.importedDatabases.length, 0);
    assert.equal(result.skipped.length, 1);
    assert.match(result.skipped[0], /broken\.enex.*invalid ENEX XML/);

    const noteContent = await vault.readNote(branch, result.imported[0].id);
    assert.match(noteContent, /Welcome<br\/>\[x\]/);
    const [attachmentId] = noteContent.match(/attachment:([0-9a-f-]{36})/)?.slice(1) ?? [];
    assert.ok(attachmentId);
    assert.deepEqual((await vault.readAttachment(branch, attachmentId)).data, resource);
    assert.equal(vault.listAttachments(branch).length, 1);
    assert.equal(vault.listAttachments(branch)[0].name, "diagram.png");
    assert.equal(await vault.readNote(branch, result.imported[1].id), "Plain text");
    assert.ok(vault.listFolders(branch).includes("Evernote"));
    assert.equal((await vault.inspectVault(branch)).checks.every((check) => check.status === "ok"), true);
  });
});

test("notes naming one archive entry share a single stored attachment, and templates store none", async () => {
  await withBranch(async (branch, root) => {
    const zip = new AdmZip();
    const note = (text) =>
      JSON.stringify({ textContent: text, attachments: [{ filePath: "shared.bin", mimetype: "application/octet-stream" }] });
    zip.addFile("Takeout/Keep/one.json", Buffer.from(note("one")));
    zip.addFile("Takeout/Keep/two.json", Buffer.from(note("two")));
    zip.addFile("Takeout/Keep/shared.bin", Buffer.alloc(64, 7));
    const zipPath = path.join(root, "keep.zip");
    zip.writeZip(zipPath);

    const result = await vault.importFiles(branch, [zipPath], "");
    assert.equal(result.imported.length, 2);
    assert.deepEqual(result.skipped, []);
    assert.equal(vault.listAttachments(branch).length, 1, "one entry, one stored attachment");

    const before = vault.listAttachments(branch).length;
    const template = await vault.importTemplateArchive(branch, zip.toBuffer(), "Starter");
    assert.equal(template.imported.length, 2);
    assert.equal(vault.listAttachments(branch).length, before);
    assert.ok(template.skipped.some((item) => /not imported from template archives/.test(item)));
  });
});

test("Google Keep Takeout imports notes, checklists, labels, and ZIP attachments", async () => {
  await withBranch(async (branch, root) => {
    const zip = new AdmZip();
    const image = Buffer.from("Google Keep image fixture");
    const keepDirectory = "Takeout/Keep/notes";
    zip.addFile(
      `${keepDirectory}/Shopping.json`,
      Buffer.from(
        JSON.stringify({
          title: "Shopping",
          textContent: "Weekly groceries",
          listContent: [
            { text: "Apples", isChecked: false },
            { text: "Bread", isChecked: true },
          ],
          labels: [{ name: "Home" }],
          isPinned: true,
          isArchived: false,
          isTrashed: false,
          attachments: [{ filePath: "receipt.png", mimetype: "image/png" }],
        }),
      ),
    );
    zip.addFile(`${keepDirectory}/receipt.png`, image);
    zip.addFile(
      `${keepDirectory}/Archived.json`,
      Buffer.from(
        JSON.stringify({
          title: "Archived",
          textContent: "Old note",
          isArchived: true,
          isTrashed: false,
        }),
      ),
    );
    zip.addFile(
      `${keepDirectory}/Unsafe.json`,
      Buffer.from(
        JSON.stringify({
          title: "Unsafe",
          textContent: "Keep attachment path must stay in the archive",
          attachments: [{ filePath: "../outside.bin", mimetype: "application/octet-stream" }],
        }),
      ),
    );
    zip.addFile(
      `${keepDirectory}/Trashed.json`,
      Buffer.from(JSON.stringify({ title: "Trashed", textContent: "Deleted", isTrashed: true })),
    );
    const zipPath = path.join(root, "Keep Takeout.zip");
    await writeFile(zipPath, zip.toBuffer());
    const directJsonPath = path.join(root, "Quick note.json");
    await writeFile(
      directJsonPath,
      JSON.stringify({ title: "Quick note", textContent: "Saved separately" }),
    );

    const result = await vault.importFiles(branch, [zipPath, directJsonPath], "Google Keep");
    assert.equal(result.imported.length, 4);
    assert.equal(result.importedDatabases.length, 0);
    assert.equal(result.skipped.length, 2);
    assert.ok(result.skipped.some((item) => /Trashed\.json.*trashed Google Keep notes/.test(item)));
    assert.ok(result.skipped.some((item) => /Unsafe\.json.*unsafe attachment path/.test(item)));

    const shopping = result.imported.find((note) => note.title === "Shopping");
    const archived = result.imported.find((note) => note.title === "Archived");
    const quickNote = result.imported.find((note) => note.title === "Quick note");
    const unsafe = result.imported.find((note) => note.title === "Unsafe");
    assert.ok(shopping && archived && quickNote && unsafe);
    const shoppingContent = await vault.readNote(branch, shopping.id);
    assert.match(shoppingContent, /Weekly groceries/);
    assert.match(shoppingContent, /- \[ \] Apples/);
    assert.match(shoppingContent, /- \[x\] Bread/);
    assert.match(shoppingContent, /Labels: Home/);
    assert.match(shoppingContent, /Google Keep status: Pinned/);
    const attachmentId = shoppingContent.match(/attachment:([0-9a-f-]{36})/)?.[1];
    assert.ok(attachmentId);
    assert.deepEqual((await vault.readAttachment(branch, attachmentId)).data, image);

    const archivedContent = await vault.readNote(branch, archived.id);
    assert.match(archivedContent, /Google Keep status: Archived/);
    assert.match(await vault.readNote(branch, unsafe.id), /Attachment unavailable/);
    assert.equal(await vault.readNote(branch, quickNote.id), "Saved separately");
  });
});

test("deleting a note moves it to Trash without touching its file, and restore brings it back", async () => {
  await withBranch(async (branch, root) => {
    await vault.createFolder(branch, "Projects");
    const note = await vault.createNote(branch, "Projects", "Plan");
    await vault.writeNote(branch, note.id, "the plan");
    const before = await readFile(noteFile(root, note.id));

    await vault.deleteNote(branch, note.id);
    assert.ok(!vault.listNotes(branch).some((n) => n.id === note.id));
    assert.deepEqual(await readFile(noteFile(root, note.id)), before, "ciphertext is untouched");
    const [trashed] = vault.listTrash(branch);
    assert.equal(trashed.id, note.id);
    assert.equal(trashed.kind, "note");
    assert.equal(trashed.title, "Plan");
    assert.equal(trashed.folderPath, "Projects");
    assert.equal(trashed.expiresAt, trashed.deletedAt + vault.TRASH_RETENTION_MS);
    await assert.rejects(vault.readNote(branch, note.id), /Note not found/);

    // Reopening must not mistake the trashed file for a crash orphan.
    const { vault: reopened, recovery } = await vault.unlockVault(root, PASSPHRASE);
    assert.deepEqual(recovery, { renamedLegacy: [], removedDangling: [], recoveredOrphans: [] });
    assert.equal(vault.listTrash(reopened).length, 1);
    assert.ok(!vault.listNotes(reopened).some((n) => n.id === note.id));

    // The folder is deleted while the note sits in Trash; restore must recreate it.
    await vault.deleteFolder(reopened, "Projects");
    assert.ok(!vault.listFolders(reopened).includes("Projects"));
    const restored = await vault.restoreTrashItem(reopened, "note", note.id);
    assert.deepEqual(restored.map((item) => item.meta.id), [note.id]);
    assert.ok(vault.listFolders(reopened).includes("Projects"));
    assert.equal(await vault.readNote(reopened, note.id), "the plan");
    assert.equal(vault.listTrash(reopened).length, 0);
    await assert.rejects(
      vault.restoreTrashItem(reopened, "note", note.id),
      /no longer in Trash/,
    );
  });
});

test("purging, emptying, and the retention sweep are the only things that remove files", async () => {
  await withBranch(async (branch, root) => {
    const a = await vault.createNote(branch, "", "A");
    const b = await vault.createNote(branch, "", "B");
    const c = await vault.createNote(branch, "", "C");
    const database = await vault.createDatabase(branch, "Tasks", "", [titleProperty()], []);
    for (const note of [a, b, c]) await vault.deleteNote(branch, note.id);
    await vault.deleteDatabase(branch, database.id);
    assert.ok(await exists(databaseFile(root, database.id)));

    await vault.purgeTrashItem(branch, "note", a.id);
    assert.equal(await exists(noteFile(root, a.id)), false);
    assert.ok(await exists(noteFile(root, b.id)));
    await assert.rejects(vault.purgeTrashItem(branch, "note", a.id), /no longer in Trash/);

    // Nothing has expired yet.
    assert.equal(await vault.purgeExpiredTrash(branch), 0);
    assert.equal(vault.listTrash(branch).length, 3);

    // Age one entry past retention; only that one goes, on the next unlock.
    branch.manifest.trash.find((entry) => entry.meta.id === b.id).deletedAt -=
      vault.TRASH_RETENTION_MS + 1;
    await vault.writeNote(branch, vault.listNotes(branch)[0].id, "persist the manifest");
    const { vault: reopened } = await vault.unlockVault(root, PASSPHRASE);
    assert.equal(await exists(noteFile(root, b.id)), false);
    assert.deepEqual(
      vault.listTrash(reopened).map((item) => item.id).sort(),
      [c.id, database.id].sort(),
    );

    assert.equal(await vault.emptyTrash(reopened), 2);
    assert.equal(await exists(noteFile(root, c.id)), false);
    assert.equal(await exists(databaseFile(root, database.id)), false);
    assert.equal(vault.listTrash(reopened).length, 0);

    const report = await vault.inspectVault(reopened);
    assert.ok(report.checks.every((check) => check.status === "ok"), JSON.stringify(report.checks));
  });
});

test("the health check treats trashed files as accounted for", async () => {
  await withBranch(async (branch) => {
    const note = await vault.createNote(branch, "", "Gone");
    const database = await vault.createDatabase(branch, "Gone too", "", [titleProperty()], []);
    await vault.deleteNote(branch, note.id);
    await vault.deleteDatabase(branch, database.id);
    const report = await vault.inspectVault(branch);
    assert.ok(report.checks.every((check) => check.status === "ok"), JSON.stringify(report.checks));
    assert.match(report.checks.find((check) => check.name === "Trash").details, /2 deleted item/);
  });
});

test("note history retains only the configured encrypted versions and can restore one", async () => {
  await withBranch(async (branch, root) => {
    const note = await vault.createNote(branch, "", "History");
    await vault.writeNote(branch, note.id, "first", 2);
    await vault.writeNote(branch, note.id, "second", 2, 0);
    await vault.writeNote(branch, note.id, "third", 2, 0);

    const versions = await vault.listNoteVersions(branch, note.id);
    assert.equal(versions.length, 2);
    const contents = await Promise.all(
      versions.map(async (version) =>
        decrypt(
          unpackPayload(
            await readFile(path.join(root, ".driftleaf", "history", note.id, version.id)),
          ),
          branch.key,
        ).toString("utf-8"),
      ),
    );
    assert.deepEqual(
      contents,
      ["second", "first"],
    );
    assert.equal(await vault.restoreNoteVersion(branch, note.id, versions[0].id, 2), "second");
    assert.equal(await vault.readNote(branch, note.id), "second");

    await vault.writeNote(branch, note.id, "no history", 0);
    assert.deepEqual(await vault.listNoteVersions(branch, note.id), []);
  });
});

test("rapid saves share one version, and a restore always keeps the text it replaces", async () => {
  await withBranch(async (branch) => {
    const note = await vault.createNote(branch, "", "History");
    // Autosave: many saves within the gap leave one saved version, the first.
    for (const text of ["a", "ab", "abc", "abcd", "abcde"]) await vault.writeNote(branch, note.id, text, 10);
    const versions = await vault.listNoteVersions(branch, note.id);
    assert.equal(versions.length, 1);
    // Restoring inside the gap still saves "abcde" first, so the restore can be undone.
    assert.equal(await vault.restoreNoteVersion(branch, note.id, versions[0].id, 10), "a");
    assert.equal((await vault.listNoteVersions(branch, note.id)).length, 2);
  });
});

test("database files rebuild their index from the encrypted header when the manifest is damaged", async () => {
  await withBranch(async (branch, root) => {
    const database = await vault.createDatabase(branch, "Recoverable", "Projects", [titleProperty()], []);
    const header = JSON.parse(
      decrypt(unpackPayload(await readFile(databaseFile(root, database.id))), branch.key).toString("utf-8"),
    ).header;
    assert.equal(header.format, "driftleaf-database");
    assert.equal(header.version, 1);
    assert.deepEqual(header.meta, database);

    await writeFile(path.join(root, ".driftleaf", "manifest.enc"), Buffer.from("damaged"));
    const { vault: recovered } = await vault.unlockVault(root, PASSPHRASE);
    assert.deepEqual(await vault.listDatabases(recovered), [database]);
    assert.equal((await vault.readDatabase(recovered, database.id)).meta.title, "Recoverable");

    await rm(path.join(root, ".driftleaf", "manifest.enc"));
    const { vault: reindexed } = await vault.unlockVault(root, PASSPHRASE);
    assert.deepEqual(await vault.listDatabases(reindexed), [database]);
  });
});

test("Trash expiration follows the selected retention period", async () => {
  await withBranch(async (branch) => {
    const note = await vault.createNote(branch, "", "Retention");
    await vault.deleteNote(branch, note.id);
    const deletedAt = branch.manifest.trash[0].deletedAt;
    assert.equal(vault.listTrash(branch, 7)[0].expiresAt, deletedAt + 7 * 24 * 60 * 60 * 1000);
    assert.equal(await vault.purgeExpiredTrash(branch, deletedAt + 8 * 24 * 60 * 60 * 1000, 7), 1);
    assert.deepEqual(vault.listTrash(branch), []);
  });
});

test("a Trash entry whose file has vanished is dropped, and a damaged entry cannot block unlock", async () => {
  await withBranch(async (branch, root) => {
    const note = await vault.createNote(branch, "", "Vanishing");
    const keeper = await vault.createNote(branch, "", "Keeper");
    await vault.deleteNote(branch, note.id);
    await rm(noteFile(root, note.id));
    branch.manifest.trash.push({ kind: "note", meta: { id: "not-a-uuid" }, deletedAt: "soon" });
    await vault.writeNote(branch, keeper.id, "persist the manifest");

    const { vault: reopened, recovery } = await vault.unlockVault(root, PASSPHRASE);
    assert.deepEqual(recovery.recoveredOrphans, []);
    assert.equal(vault.listTrash(reopened).length, 0);
    assert.equal(await vault.readNote(reopened, keeper.id), "persist the manifest");
  });
});

test("a trashed note that an older Driftleaf recovered as an orphan keeps its title and folder", async () => {
  await withBranch(async (branch, root) => {
    await vault.createFolder(branch, "Ideas");
    const note = await vault.createNote(branch, "Ideas", "Real title");
    await vault.writeNote(branch, note.id, "body");
    await vault.deleteNote(branch, note.id);
    // What a pre-Trash release does on unlock: it does not know the file is claimed by
    // Trash, so it re-adds it as a root-level "Recovered note" and leaves `trash` alone.
    branch.manifest.notes.push({
      id: note.id,
      title: "Recovered note",
      folderPath: "",
      fileName: `${note.id}.enc`,
      updatedAt: Date.now(),
    });
    await vault.writeNote(branch, note.id, "body");

    const { vault: reopened } = await vault.unlockVault(root, PASSPHRASE);
    const live = vault.listNotes(reopened).filter((n) => n.id === note.id);
    assert.equal(live.length, 1);
    assert.equal(live[0].title, "Real title");
    assert.equal(live[0].folderPath, "Ideas");
    assert.equal(vault.listTrash(reopened).length, 0);
  });
});

test("database relations never dangle across Trash", async () => {
  await withBranch(async (branch) => {
    await vault.createFolder(branch, "Work");
    const people = await vault.createDatabase(branch, "People", "Work", [titleProperty()], []);
    const tasks = await vault.createDatabase(
      branch,
      "Tasks",
      "Work",
      [
        titleProperty(),
        { id: randomUUID(), name: "Owner", type: "relation", relationDatabaseId: people.id },
      ],
      [],
    );

    // Tasks (which links to People) goes to Trash alone. People must then be undeletable.
    await vault.deleteDatabase(branch, tasks.id);
    await assert.rejects(vault.deleteDatabase(branch, people.id), /A database in Trash, "Tasks"/);
    await assert.rejects(vault.deleteFolder(branch, "Work"), /A database in Trash, "Tasks"/);
    await vault.restoreTrashItem(branch, "database", tasks.id);

    // Deleted together by a folder delete, both sit in Trash. Purging the target alone is
    // refused, and restoring the linking database brings its target back with it.
    await vault.deleteFolder(branch, "Work");
    assert.equal(vault.listTrash(branch).length, 2);
    await assert.rejects(
      vault.purgeTrashItem(branch, "database", people.id),
      /A database in Trash, "Tasks"/,
    );
    const restored = await vault.restoreTrashItem(branch, "database", tasks.id);
    assert.deepEqual(restored.map((item) => item.meta.id).sort(), [people.id, tasks.id].sort());
    assert.equal(vault.listTrash(branch).length, 0);
    assert.ok(vault.listFolders(branch).includes("Work"));
    const data = await vault.readDatabase(branch, tasks.id);
    assert.equal(data.properties[1].relationDatabaseId, people.id);

    // The retention sweep keeps a target alive while something unexpired still links to it.
    await vault.deleteFolder(branch, "Work");
    branch.manifest.trash.find((entry) => entry.meta.id === people.id).deletedAt -=
      vault.TRASH_RETENTION_MS + 1;
    assert.equal(await vault.purgeExpiredTrash(branch), 0);
    assert.equal(vault.listTrash(branch).length, 2);
  });
});

test("changing the passphrase re-wraps the key without re-encrypting, and only the new one opens", async () => {
  await withBranch(async (branch, root) => {
    const note = await vault.createNote(branch, "", "Secret");
    await vault.writeNote(branch, note.id, "still here");
    const cipherBefore = await readFile(noteFile(root, note.id));
    const configFile = path.join(root, ".driftleaf", "vault.json");
    const configBefore = await readFile(configFile, "utf8");
    assert.equal(JSON.parse(configBefore).version, 1);

    await assert.rejects(
      vault.changeVaultPassphrase(branch, "not the passphrase", "new one"),
      /Current passphrase is incorrect/,
    );
    await assert.rejects(
      vault.changeVaultPassphrase(branch, PASSPHRASE, "   "),
      /new passphrase is required/,
    );
    assert.equal(await readFile(configFile, "utf8"), configBefore, "a refused change writes nothing");

    await vault.changeVaultPassphrase(branch, PASSPHRASE, "nouvelle phrase ✨");
    const config = JSON.parse(await readFile(configFile, "utf8"));
    assert.equal(config.version, 2);
    assert.equal(config.kdf, "scrypt");
    assert.match(config.wrappedKeyHex, /^[0-9a-f]{120}$/);
    assert.ok(!JSON.stringify(config).includes(branch.key.toString("hex")), "key is not stored in the clear");
    assert.deepEqual(await readFile(noteFile(root, note.id)), cipherBefore, "notes are not rewritten");
    assert.equal(await vault.vaultHasPassphrase(root), true);
    // The open session keeps working.
    assert.equal(await vault.readNote(branch, note.id), "still here");

    await assert.rejects(vault.unlockVault(root, PASSPHRASE), /Incorrect passphrase/);
    const { vault: reopened } = await vault.unlockVault(root, "nouvelle phrase ✨");
    assert.equal(await vault.readNote(reopened, note.id), "still here");
    assert.deepEqual(reopened.key, branch.key);

    // A second change (version 2 to version 2) works the same way.
    await vault.changeVaultPassphrase(reopened, "nouvelle phrase ✨", "third");
    await assert.rejects(vault.unlockVault(root, "nouvelle phrase ✨"), /Incorrect passphrase/);
    const { vault: third } = await vault.unlockVault(root, "third");
    assert.equal(await vault.readNote(third, note.id), "still here");

    // A backup of the re-keyed branch verifies with the new passphrase only.
    const backupParent = await mkdtemp(path.join(os.tmpdir(), "driftleaf-features-backup-"));
    try {
      const backupPath = await vault.createVaultBackup(third, backupParent);
      const report = await vault.verifyVaultBackup(backupPath, "third");
      assert.ok(report.checks.every((check) => check.status === "ok"), JSON.stringify(report.checks));
      await assert.rejects(vault.verifyVaultBackup(backupPath, PASSPHRASE), /passphrase is incorrect/);
    } finally {
      await rm(backupParent, { recursive: true, force: true });
    }
  });
});

test("a damaged or too-new vault.json is refused with a clear message", async () => {
  await withBranch(async (branch, root) => {
    const configFile = path.join(root, ".driftleaf", "vault.json");
    const config = JSON.parse(await readFile(configFile, "utf8"));
    await writeFile(configFile, JSON.stringify({ ...config, version: 3 }));
    await assert.rejects(vault.unlockVault(root, PASSPHRASE), /newer version of Driftleaf/);
    await writeFile(configFile, JSON.stringify({ ...config, saltHex: "zz" }));
    await assert.rejects(vault.unlockVault(root, PASSPHRASE), /invalid key-derivation salt/);
    await writeFile(configFile, JSON.stringify({ ...config, version: 2 }));
    await assert.rejects(vault.unlockVault(root, PASSPHRASE), /invalid wrapped encryption key/);
    await writeFile(configFile, JSON.stringify(config));
    await vault.unlockVault(root, PASSPHRASE);
    assert.ok(branch);
  });
});

test("attachments are encrypted on disk, round-trip exactly, and are bounded", async () => {
  await withBranch(async (branch, root) => {
    const bytes = Buffer.concat([Buffer.from("PLAINTEXT-MARKER"), randomBytes(4096)]);
    const meta = await vault.addAttachment(branch, "../../evil/na:me?.PNG", "image/PNG", bytes);
    assert.equal(meta.name, "name.PNG");
    assert.equal(meta.mimeType, "image/png");
    assert.equal(meta.size, bytes.length);
    const onDisk = await readFile(attachmentFile(root, meta.id));
    assert.ok(!onDisk.includes("PLAINTEXT-MARKER"), "attachment bytes are encrypted at rest");
    assert.deepEqual((await vault.readAttachment(branch, meta.id)).data, bytes);

    const odd = await vault.addAttachment(branch, "", "not a mime type", Buffer.from("x"));
    assert.equal(odd.name, "attachment");
    assert.equal(odd.mimeType, "application/octet-stream");

    await assert.rejects(vault.addAttachment(branch, "empty", "text/plain", Buffer.alloc(0)), /empty/);
    await assert.rejects(
      vault.addAttachment(branch, "big", "text/plain", Buffer.alloc(vault.ATTACHMENT_MAX_BYTES + 1)),
      /at most 512 MB/,
    );
    const chunkedBytes = Buffer.alloc(vault.ATTACHMENT_CHUNK_BYTES + 123, 42);
    const chunked = await vault.addAttachment(branch, "chunked.bin", "application/octet-stream", chunkedBytes);
    assert.equal(chunked.chunkCount, 2);
    assert.equal(chunked.chunkSize, vault.ATTACHMENT_CHUNK_BYTES);
    assert.deepEqual((await vault.readAttachment(branch, chunked.id)).data, chunkedBytes);
    await assert.rejects(vault.readAttachment(branch, randomUUID()), /Attachment not found/);
    await assert.rejects(vault.readAttachment(branch, "../../etc/passwd"), /Attachment not found/);

    // Survives a reopen, and the health check covers it.
    const { vault: reopened } = await vault.unlockVault(root, PASSPHRASE);
    assert.deepEqual((await vault.readAttachment(reopened, meta.id)).data, bytes);
    let report = await vault.inspectVault(reopened);
    assert.equal(report.checks.find((c) => c.name === "Encrypted attachments").status, "ok");

    // A flipped byte is detected, not returned as garbage.
    onDisk[onDisk.length - 1] ^= 0xff;
    await writeFile(attachmentFile(root, meta.id), onDisk);
    await assert.rejects(vault.readAttachment(reopened, meta.id), /corrupted/);
    report = await vault.inspectVault(reopened);
    assert.equal(report.checks.find((c) => c.name === "Encrypted attachments").status, "error");
  });
});

test("chunked attachments bind each chunk to its position and still read the old format", async () => {
  await withBranch(async (branch, root) => {
    const size = vault.ATTACHMENT_CHUNK_BYTES;
    const bytes = Buffer.concat([Buffer.alloc(size, 1), Buffer.alloc(size, 2), Buffer.alloc(10, 3)]);
    const meta = await vault.addAttachment(branch, "three.bin", "application/octet-stream", bytes);
    assert.equal(meta.chunkFormat, vault.ATTACHMENT_CHUNK_FORMAT_BOUND);
    const chunkFile = (id, index) =>
      path.join(root, ".driftleaf", "attachments", `${id}.chunks`, `${index}.enc`);
    const [first, second] = [await readFile(chunkFile(meta.id, 0)), await readFile(chunkFile(meta.id, 1))];

    // Two full-size chunks swapped: same sizes, valid ciphertexts, wrong places.
    await writeFile(chunkFile(meta.id, 0), second);
    await writeFile(chunkFile(meta.id, 1), first);
    await assert.rejects(vault.readAttachment(branch, meta.id), /corrupted/);
    let report = await vault.inspectVault(branch);
    assert.equal(report.checks.find((c) => c.name === "Encrypted attachments").status, "error");
    await writeFile(chunkFile(meta.id, 0), first);
    await writeFile(chunkFile(meta.id, 1), second);
    assert.deepEqual((await vault.readAttachment(branch, meta.id)).data, bytes);

    // A chunk file that the manifest does not account for is reported.
    await writeFile(chunkFile(meta.id, 3), first);
    report = await vault.inspectVault(branch);
    assert.equal(report.checks.find((c) => c.name === "Encrypted attachments").status, "error");
    await rm(chunkFile(meta.id, 3));

    // Attachments written before chunkFormat existed (empty associated data) still read.
    for (let index = 0; index < 3; index++) {
      const chunk = bytes.subarray(index * size, Math.min((index + 1) * size, bytes.length));
      await writeFile(chunkFile(meta.id, index), packPayload(encrypt(chunk, branch.key)));
    }
    delete meta.chunkFormat;
    assert.deepEqual((await vault.readAttachment(branch, meta.id)).data, bytes);
    meta.chunkFormat = 3;
    await assert.rejects(vault.readAttachment(branch, meta.id), /newer version/);
  });
});

test("orphaned attachment data is counted and removed only when old, unindexed, and not a stranger's file", async () => {
  await withBranch(async (branch, root) => {
    const kept = await vault.addAttachment(branch, "kept.png", "image/png", Buffer.from("kept"));
    const directory = path.dirname(attachmentFile(root, kept.id));
    const longAgo = new Date(Date.now() - 2 * vault.ATTACHMENT_UNUSED_GRACE_MS);
    const age = (target) => utimes(target, longAgo, longAgo);

    const oldFile = path.join(directory, `${randomUUID()}.enc`);
    await writeFile(oldFile, Buffer.alloc(100));
    await age(oldFile);
    const oldChunks = path.join(directory, `${randomUUID()}.chunks`);
    await mkdir(oldChunks);
    await writeFile(path.join(oldChunks, "0.enc"), Buffer.alloc(300));
    await writeFile(path.join(oldChunks, "1.enc"), Buffer.alloc(50));
    await age(path.join(oldChunks, "0.enc"));
    await age(path.join(oldChunks, "1.enc"));
    await age(oldChunks);
    const recent = path.join(directory, `${randomUUID()}.enc`);
    await writeFile(recent, Buffer.alloc(5));
    const stranger = path.join(directory, "notes.txt");
    await writeFile(stranger, "hello");
    await age(stranger);

    const found = await vault.findOrphanAttachmentData(branch);
    assert.equal(found.length, 2);
    assert.equal(
      found.reduce((total, item) => total + item.bytes, 0),
      450,
    );
    assert.deepEqual(await vault.removeOrphanAttachmentData(branch), { removed: 2, bytes: 450 });
    assert.equal(await exists(oldFile), false);
    assert.equal(await exists(oldChunks), false);
    for (const survivor of [recent, stranger, attachmentFile(root, kept.id)]) {
      assert.ok(await exists(survivor), survivor);
    }
    assert.deepEqual(await vault.findOrphanAttachmentData(branch), []);
  });
});

test("unused-attachment cleanup spares referenced, trashed-note, and recent attachments", async () => {
  await withBranch(async (branch, root) => {
    const add = (name) => vault.addAttachment(branch, name, "image/png", Buffer.from(name));
    const used = await add("used.png");
    const usedByTrashed = await add("trashed.png");
    const unused = await add("unused.png");
    const recent = await add("recent.png");
    const old = Date.now() - vault.ATTACHMENT_UNUSED_GRACE_MS - 1000;
    for (const item of [used, usedByTrashed, unused]) item.createdAt = old;

    const live = await vault.createNote(branch, "", "Live");
    await vault.writeNote(branch, live.id, `![pic](attachment:${used.id.toUpperCase()})`);
    const gone = await vault.createNote(branch, "", "Gone");
    await vault.writeNote(branch, gone.id, `[file](attachment:${usedByTrashed.id})`);
    await vault.deleteNote(branch, gone.id);

    assert.deepEqual((await vault.findUnusedAttachments(branch)).map((a) => a.id), [unused.id]);
    assert.deepEqual(await vault.removeUnusedAttachments(branch), {
      removed: 1,
      bytes: unused.size,
    });
    assert.equal(await exists(attachmentFile(root, unused.id)), false);
    for (const kept of [used, usedByTrashed, recent]) {
      assert.ok(await exists(attachmentFile(root, kept.id)), kept.name);
    }
    assert.deepEqual(await vault.removeUnusedAttachments(branch), { removed: 0, bytes: 0 });

    // If any note cannot be read, cleanup refuses instead of guessing.
    recent.createdAt = old;
    const cipher = await readFile(noteFile(root, live.id));
    cipher[cipher.length - 1] ^= 0xff;
    await writeFile(noteFile(root, live.id), cipher);
    await assert.rejects(vault.removeUnusedAttachments(branch), /cannot be worked out safely/);
    assert.ok(await exists(attachmentFile(root, recent.id)));
  });
});

test("unused-attachment cleanup keeps attachments that only a saved version refers to", async () => {
  await withBranch(async (branch) => {
    const picture = await vault.addAttachment(branch, "p.png", "image/png", Buffer.from("bytes"));
    picture.createdAt = Date.now() - vault.ATTACHMENT_UNUSED_GRACE_MS - 1000;
    const note = await vault.createNote(branch, "", "Note");
    await vault.writeNote(branch, note.id, `![](attachment:${picture.id})`);
    // The image is edited out; the first save stays in the note's history.
    await vault.writeNote(branch, note.id, "no image any more");
    assert.deepEqual(await vault.findUnusedAttachments(branch), []);
    // Once the history is gone nothing refers to it, so it is reported again.
    await vault.writeNote(branch, note.id, "still no image", 0);
    assert.deepEqual((await vault.findUnusedAttachments(branch)).map((a) => a.id), [picture.id]);
  });
});

test("plaintext export writes readable notes, databases, and attachments, and rewrites links", async () => {
  await withBranch(async (branch, root) => {
    const image = await vault.addAttachment(branch, "diagram (v2).png", "image/png", Buffer.from("PNGDATA"));
    await vault.addAttachment(branch, "diagram (v2).png", "image/png", Buffer.from("OTHER"));
    await vault.createFolder(branch, "Projects/Q4: Plans?");
    await vault.createFolder(branch, "Empty");
    const nested = await vault.createNote(branch, "Projects/Q4: Plans?", "Road/map");
    await vault.writeNote(branch, nested.id, `See ![d](attachment:${image.id}) and [[Other]]`);
    const twin = await vault.createNote(branch, "Projects/Q4: Plans?", "Road/map");
    await vault.writeNote(branch, twin.id, "second note with the same title");
    const reserved = await vault.createNote(branch, "", "CON");
    await vault.writeNote(branch, reserved.id, "reserved on Windows");
    const trashed = await vault.createNote(branch, "", "Deleted");
    await vault.writeNote(branch, trashed.id, "must not be exported");
    await vault.deleteNote(branch, trashed.id);
    const title = titleProperty();
    await vault.createDatabase(branch, "Tasks", "Projects", [title], [
      { id: randomUUID(), values: { [title.id]: "Ship it" }, createdAt: 1, updatedAt: 1 },
    ]);

    await assert.rejects(exportBranchPlaintext(branch, root), /outside the open branch folder/);

    const destination = await mkdtemp(path.join(os.tmpdir(), "driftleaf-features-export-"));
    try {
      const result = await exportBranchPlaintext(branch, destination);
      assert.equal(path.dirname(result.path), await import("node:fs/promises").then((fs) => fs.realpath(destination)));
      assert.match(path.basename(result.path), /^Driftleaf-Export-.+-\d{4}-\d{2}-\d{2}T/);
      assert.deepEqual(result.skipped, []);
      assert.equal(result.notes, 4); // welcome note + three live notes
      assert.equal(result.databases, 1);
      assert.equal(result.attachments, 2);
      assert.deepEqual((await readdir(destination)).length, 1, "no temp folder is left behind");

      const archive = new AdmZip(result.path);
      const exportRoot = path.basename(result.path, ".zip");
      const entryNames = archive.getEntries().map((entry) => entry.entryName);
      const readText = (name) => archive.readAsText(`${exportRoot}/${name}`);
      const folderEntries = entryNames
        .filter((name) => name.startsWith(`${exportRoot}/Projects/Q4- Plans-/`) && !name.endsWith("/"))
        .map((name) => name.slice(`${exportRoot}/Projects/Q4- Plans-/`.length))
        .sort();
      assert.deepEqual(folderEntries, ["Road-map (2).md", "Road-map.md"]);
      assert.equal(
        readText("Projects/Q4- Plans-/Road-map.md"),
        "See ![d](../../attachments/diagram%20%28v2%29.png) and [[Other]]",
      );
      assert.deepEqual(entryNames
        .filter((name) => name.startsWith(`${exportRoot}/attachments/`) && !name.endsWith("/"))
        .map((name) => name.slice(`${exportRoot}/attachments/`.length))
        .sort(), [
        "diagram (v2) (2).png",
        "diagram (v2).png",
      ]);
      assert.equal(
        archive.getEntry(`${exportRoot}/attachments/diagram (v2).png`).getData().toString("utf8"),
        "PNGDATA",
      );
      assert.equal(readText("CON_.md"), "reserved on Windows");
      assert.ok(entryNames.includes(`${exportRoot}/Empty/`));
      assert.equal(entryNames.includes(`${exportRoot}/Deleted.md`), false);
      assert.match(readText("Projects/Tasks.csv"), /Ship it/);
      assert.equal(
        JSON.parse(readText("Projects/Tasks.json")).format,
        "driftleaf/database-v1",
      );

      // A second export never overwrites the first.
      const again = await exportBranchPlaintext(branch, destination);
      assert.notEqual(again.path, result.path);
    } finally {
      await rm(destination, { recursive: true, force: true });
    }
  });
});

test("long names are shortened without cutting a character in half", async () => {
  await withBranch(async (branch, root) => {
    // 150 emoji are 300 UTF-16 units; a plain slice(0, 200) lands mid-pair when offset by one.
    const meta = await vault.addAttachment(branch, "a" + "🌿".repeat(150) + ".png", "image/png", Buffer.from("x"));
    assert.ok(meta.name.isWellFormed(), "no lone surrogate may reach the manifest");
    assert.ok(meta.name.length <= 200);
    assert.equal(vault.truncateWhole("ab🌿", 3), "ab");
    assert.equal(vault.truncateWhole("ab🌿", 4), "ab🌿");
    assert.equal(vault.truncateWhole("abc", 10), "abc");
    // The manifest must survive a strict JSON round trip (what the Rust port requires).
    const { vault: reopened } = await vault.unlockVault(root, PASSPHRASE);
    assert.equal(vault.listAttachments(reopened)[0].name, meta.name);

    const title = "n" + "🌿".repeat(80);
    const note = await vault.createNote(reopened, "", title);
    await vault.writeNote(reopened, note.id, "long title");
    const destination = await mkdtemp(path.join(os.tmpdir(), "driftleaf-features-export-"));
    try {
      const result = await exportBranchPlaintext(reopened, destination);
      assert.deepEqual(result.skipped, []);
      const exportRoot = path.basename(result.path, ".zip");
      const exported = new AdmZip(result.path)
        .getEntries()
        .map((entry) => entry.entryName)
        .find((name) => name.startsWith(`${exportRoot}/n`))
        ?.slice(exportRoot.length + 1);
      assert.ok(exported);
      assert.ok(exported.isWellFormed(), "exported file names are valid Unicode");
    } finally {
      await rm(destination, { recursive: true, force: true });
    }
  });
});

test("export keeps same-titled notes apart when their folders differ only by case", async () => {
  await withBranch(async (branch) => {
    for (const folder of ["Case", "case"]) {
      await vault.createFolder(branch, folder);
      const note = await vault.createNote(branch, folder, "Same title");
      await vault.writeNote(branch, note.id, `from ${folder}`);
    }
    const destination = await mkdtemp(path.join(os.tmpdir(), "driftleaf-features-export-"));
    try {
      const result = await exportBranchPlaintext(branch, destination);
      // On a case-insensitive filesystem both folders are one directory, so the two notes
      // must not be given the same file name there. Nothing may be skipped on any platform.
      assert.deepEqual(result.skipped, []);
      const exportRoot = path.basename(result.path, ".zip");
      const names = new AdmZip(result.path)
        .getEntries()
        .map((entry) => entry.entryName.slice(exportRoot.length + 1).split("/").at(-1).toLowerCase());
      assert.ok(names.includes("same title.md") && names.includes("same title (2).md"), names.join(", "));
    } finally {
      await rm(destination, { recursive: true, force: true });
    }
  });
});
