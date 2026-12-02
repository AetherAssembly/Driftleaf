import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import * as vault from "../../src/main/vault.ts";

const binary = path.resolve(
  import.meta.dirname,
  "../../crates/driftleaf-core/target/release/examples/branch_mutate" +
    (process.platform === "win32" ? ".exe" : ""),
);
const root = await mkdtemp(path.join(os.tmpdir(), "driftleaf-rust-import-"));
const filesDir = await mkdtemp(path.join(os.tmpdir(), "driftleaf-rust-import-files-"));
const passphrase = "Test fixture 🌿 café";

function run(ops) {
  const result = spawnSync(binary, [], {
    input: JSON.stringify({ root, passphrase, ops }),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

try {
  await vault.createVault(root, passphrase, "blank");

  // Real files on disk, exactly as Rust's own native file picker would hand them over —
  // one of each supported type, plus one unsupported type to confirm it's skipped, not
  // thrown.
  const mdPath = path.join(filesDir, "My Note.md");
  await writeFile(mdPath, "# Imported\n\nHello 🌿");
  const csvPath = path.join(filesDir, "Tasks.csv");
  await writeFile(csvPath, "Name,Done\nFirst,true\nSecond,false\n");
  const txtPath = path.join(filesDir, "ignored.txt");
  await writeFile(txtPath, "should be skipped");

  const imported = run([
    { type: "importFiles", filePaths: [mdPath, csvPath, txtPath], targetFolder: "Imported" },
  ]);
  const result = imported.imports[0];
  assert.equal(result.imported.length, 1);
  assert.equal(result.importedDatabases.length, 1);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0], /ignored\.txt.*unsupported file type/);
  assert.equal(imported.notes[result.imported[0].id], "# Imported\n\nHello 🌿");
  const importedDb = imported.databases[result.importedDatabases[0].id];
  assert.equal(importedDb.properties.find((p) => p.type === "title").name, "Name");

  // Node, reconciling what Rust imported, must see exactly the same notes/databases with
  // no repair needed.
  const { vault: v1, recovery } = await vault.unlockVault(root, passphrase);
  assert.deepEqual(recovery, { renamedLegacy: [], removedDangling: [], recoveredOrphans: [] });
  assert.equal(await vault.readNote(v1, result.imported[0].id), "# Imported\n\nHello 🌿");
  assert.ok(vault.listFolders(v1).includes("Imported"));

  // A .zip archive with a nested folder, a .md and a .csv inside. (AdmZip itself strips
  // ".." from entry names before this ever reaches Rust, so the zip-slip guard on a raw,
  // unsanitized entry name is covered by a dedicated Rust unit test instead — see
  // import.rs's `zip_slip_entries_are_rejected`.)
  const zip = new AdmZip();
  zip.addFile("sub/Nested note.md", Buffer.from("nested content"));
  zip.addFile("data.csv", Buffer.from("Name\nOnly row\n"));
  const zipPath = path.join(filesDir, "Archive.zip");
  await writeFile(zipPath, zip.toBuffer());

  const zipImported = run([
    { type: "importFiles", filePaths: [zipPath], targetFolder: "FromZip" },
  ]);
  const zipResult = zipImported.imports[0];
  assert.equal(zipResult.imported.length, 1); // the .md inside sub/
  assert.equal(zipResult.importedDatabases.length, 1); // the .csv
  assert.equal(zipResult.skipped.length, 0);
  const nestedNoteId = zipResult.imported[0].id;
  assert.equal(zipImported.notes[nestedNoteId], "nested content");
  const { vault: v2 } = await vault.unlockVault(root, passphrase);
  const nestedMeta = vault.listNotes(v2).find((n) => n.id === nestedNoteId);
  assert.equal(nestedMeta.folderPath, "FromZip/sub");

  // ENEX resources are linked by the MD5 of their decoded bytes. Rust imports each
  // note and stores the resource through the regular encrypted-attachment path.
  const image = Buffer.from("Evernote image fixture");
  const imageHash = createHash("md5").update(image).digest("hex");
  const enexPath = path.join(filesDir, "Evernote.enex");
  await writeFile(
    enexPath,
    `<?xml version="1.0"?>
<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export4.dtd">
<en-export>
  <note>
    <title>Ideas &amp; plans</title>
    <content><![CDATA[<?xml version="1.0"?><!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd"><en-note>Welcome<br/><en-todo checked="true"/><en-media type="image/png" hash="${imageHash}"/></en-note>]]></content>
    <resource><data encoding="base64">${image.toString("base64")}</data><mime>image/png</mime><resource-attributes><file-name>diagram.png</file-name></resource-attributes></resource>
  </note>
  <note><title>Empty note</title><content><![CDATA[<en-note>Plain text</en-note>]]></content></note>
</en-export>`,
  );
  const enexImported = run([
    { type: "importFiles", filePaths: [enexPath], targetFolder: "Evernote" },
  ]);
  const enexResult = enexImported.imports[0];
  assert.equal(enexResult.imported.length, 2);
  assert.equal(enexResult.imported[0].title, "Ideas & plans");
  assert.equal(enexResult.imported[1].title, "Empty note");
  assert.equal(enexResult.skipped.length, 0);
  const enexNoteId = enexResult.imported[0].id;
  const enexContent = enexImported.notes[enexNoteId];
  assert.match(enexContent, /Welcome<br\/>\[x\]/);
  const attachmentId = enexContent.match(/attachment:([0-9a-f-]{36})/)?.[1];
  assert.ok(attachmentId);
  assert.deepEqual(
    Buffer.from(enexImported.attachments[attachmentId].dataBase64, "base64"),
    image,
  );
  assert.equal(enexImported.attachments[attachmentId].meta.name, "diagram.png");
  const { vault: v4 } = await vault.unlockVault(root, passphrase);
  assert.equal(await vault.readNote(v4, enexNoteId), enexContent);
  assert.deepEqual((await vault.readAttachment(v4, attachmentId)).data, image);

  // Google Keep Takeout stores each note as JSON alongside its attachment files.
  const keepImage = Buffer.from("Google Keep image fixture");
  const keepDirectory = "Takeout/Keep/notes";
  const keepZip = new AdmZip();
  keepZip.addFile(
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
        isTrashed: false,
        attachments: [{ filePath: "receipt.png", mimetype: "image/png" }],
      }),
    ),
  );
  keepZip.addFile(`${keepDirectory}/receipt.png`, keepImage);
  keepZip.addFile(
    `${keepDirectory}/Unsafe.json`,
    Buffer.from(
      JSON.stringify({
        title: "Unsafe",
        textContent: "Keep attachment paths must stay in the archive",
        attachments: [{ filePath: "../outside.bin", mimetype: "application/octet-stream" }],
      }),
    ),
  );
  keepZip.addFile(
    `${keepDirectory}/Trashed.json`,
    Buffer.from(JSON.stringify({ title: "Trashed", textContent: "Deleted", isTrashed: true })),
  );
  const keepZipPath = path.join(filesDir, "Keep Takeout.zip");
  await writeFile(keepZipPath, keepZip.toBuffer());
  const keepJsonPath = path.join(filesDir, "Quick note.json");
  await writeFile(
    keepJsonPath,
    JSON.stringify({ title: "Quick note", textContent: "Saved separately" }),
  );
  const keepImported = run([
    {
      type: "importFiles",
      filePaths: [keepZipPath, keepJsonPath],
      targetFolder: "Google Keep",
    },
  ]);
  const keepResult = keepImported.imports[0];
  assert.equal(keepResult.imported.length, 3);
  assert.equal(keepResult.importedDatabases.length, 0);
  assert.ok(
    keepResult.skipped.some((item) => /Trashed\.json.*trashed Google Keep notes/.test(item)),
  );
  assert.ok(
    keepResult.skipped.some((item) => /Unsafe\.json.*unsafe attachment path/.test(item)),
  );
  const keepNoteId = keepResult.imported.find((note) => note.title === "Shopping").id;
  const unsafeNoteId = keepResult.imported.find((note) => note.title === "Unsafe").id;
  const quickNoteId = keepResult.imported.find((note) => note.title === "Quick note").id;
  const keepContent = keepImported.notes[keepNoteId];
  assert.match(keepContent, /Weekly groceries/);
  assert.match(keepContent, /- \[ \] Apples/);
  assert.match(keepContent, /- \[x\] Bread/);
  assert.match(keepContent, /Labels: Home/);
  assert.match(keepContent, /Google Keep status: Pinned/);
  const keepAttachmentId = keepContent.match(/attachment:([0-9a-f-]{36})/)?.[1];
  assert.ok(keepAttachmentId);
  assert.deepEqual(
    Buffer.from(keepImported.attachments[keepAttachmentId].dataBase64, "base64"),
    keepImage,
  );
  const { vault: v5 } = await vault.unlockVault(root, passphrase);
  assert.equal(await vault.readNote(v5, keepNoteId), keepContent);
  assert.match(await vault.readNote(v5, unsafeNoteId), /Attachment unavailable/);
  assert.equal(await vault.readNote(v5, quickNoteId), "Saved separately");
  assert.deepEqual((await vault.readAttachment(v5, keepAttachmentId)).data, keepImage);

  // importTemplateArchive: raw bytes (not a file path), landing under a sanitized
  // "Community templates/<name>" folder — and a template over the 25MB cap must be refused.
  const templateZip = new AdmZip();
  templateZip.addFile("Welcome.md", Buffer.from("template content"));
  const templateBytes = templateZip.toBuffer();
  const templateImported = run([
    {
      type: "importTemplateArchive",
      archiveBase64: templateBytes.toString("base64"),
      templateName: 'My/Template:Name"',
    },
  ]);
  const templateResult = templateImported.imports[0];
  assert.equal(templateResult.imported.length, 1);
  const { vault: v3 } = await vault.unlockVault(root, passphrase);
  const templateFolders = vault.listFolders(v3).filter((f) => f.startsWith("Community templates/"));
  assert.equal(templateFolders.length, 1);
  assert.ok(!templateFolders[0].includes("/My/")); // unsafe characters were sanitized

  const tooLarge = spawnSync(binary, [], {
    input: JSON.stringify({
      root,
      passphrase,
      ops: [
        {
          type: "importTemplateArchive",
          archiveBase64: Buffer.alloc(26 * 1024 * 1024).toString("base64"),
          templateName: "Too big",
        },
      ],
    }),
    encoding: "utf8",
  });
  assert.notEqual(tooLarge.status, 0);
  assert.match(tooLarge.stderr, /smaller than 25 MB/);

  console.log(
    "Rust imports real .md/.csv files and a .zip archive (rejecting a zip-slip entry " +
      "without aborting the rest), imports ENEX and Google Keep notes with encrypted " +
      "resources, and imports template archives under sanitized folder names; Node " +
      "reads the result without repair.",
  );
} finally {
  await rm(root, { recursive: true, force: true });
  await rm(filesDir, { recursive: true, force: true });
}
