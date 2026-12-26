import { BRANCH_LOCK_FILENAME } from "../shared/storage";
// Vault = an encrypted workspace on disk (see docs/ARCHITECTURE.md). Note titles,
// folder placement, and database metadata live in an encrypted manifest; note files
// use opaque IDs under .driftleaf/notes rather than exposing names in paths.

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  access,
  cp,
  mkdir,
  open,
  readFile,
  realpath,
  rm,
  rename,
  rmdir,
  readdir,
  stat,
} from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import {
  deriveVaultKey,
  encrypt,
  decrypt,
  packPayload,
  unpackPayload,
  generateSalt,
} from "./crypto";
import { getVaultTemplate } from "./templates";
import { parseCsvDatabase, parseJsonDatabase } from "./database-import";
import type {
  AttachmentMeta,
  AttachmentUsage,
  BranchPersonalization,
  CanvasItem,
  CanvasDefinition,
  CanvasState,
  ExtensionPermission,
  ExtensionSample,
  ExtensionSummary,
  VaultTemplateId,
} from "../shared/ipc";
import {
  normalizeBranchPersonalization,
  validateBranchPersonalization,
} from "../shared/personalization";
import type {
  DatabaseCellValue,
  DatabaseData,
  DatabaseMeta,
  DatabaseProperty,
  DatabasePropertyType,
  DatabaseRow,
  DatabaseViewDefinition,
  NoteVersion,
  TrashItem,
  VaultHealthCheck,
  VaultHealthReport,
} from "../shared/ipc";

const CANARY_TEXT = "driftleaf-vault-v1";
const DRIFTLEAF_DIR = ".driftleaf";

const WELCOME_NOTE_CONTENT = `# Welcome to Driftleaf

## Local-first, encrypted, yours alone

- Your notes live only on this device (or wherever you point the branch folder) —
  no cloud, no account, no tracking.
- Note content is encrypted at rest with AES-256-GCM. If you set a passphrase,
  it's the only way to unlock the branch — **there is no password reset**. Write
  it down and keep it somewhere safe. You can change it later in Settings, but
  only while the branch is unlocked.
- Note titles, folder names, and database metadata are encrypted too. The app
  decrypts the index only while this branch is unlocked.

## Organization

Notes live in folders, not tags — the sidebar folder tree is private branch
metadata, not the on-disk folder structure. Right-click a folder to rename or delete it;
right-click a note to move it.

Deleted notes and databases go to **Trash** in the sidebar, where you can restore
them until the configured retention period expires.

## Markdown

The editor renders standard markdown inline as you type — the line you're
editing shows raw markdown, everything else shows formatted. Toggle **Source
mode** in the toolbar to see the raw markdown everywhere instead:

- \`**bold**\`, \`*italic*\`, \`~~strikethrough~~\`, \`[links](url)\`
- \`[[Note title]]\` links, with backlinks and a note graph
- \`# Heading\`, \`## Subheading\`
- Inline code and fenced code blocks (wrap text in backticks)
- \`- bullet\` or \`1. numbered\` lists, and \`- [ ] checkboxes\`

Paste or attach an image or file and it is encrypted into the branch alongside
your notes. Press Ctrl+F (Cmd+F on Mac) to find and replace inside a note, and
Ctrl+K (Cmd+K) to jump to any note or command.

Changes autosave a moment after you stop typing.

## If something goes wrong

Every unlock double-checks the branch against what's actually on disk and
repairs small inconsistencies automatically (e.g. after a crash mid-save). If
a note ever won't decrypt, it's reported as corrupted rather than silently
losing your other notes. See \`docs/RECOVERY.md\` in the project repo for more.

Delete this note whenever you like — it's a normal note, not a special one.
`;

export interface NoteMeta {
  id: string;
  title: string;
  folderPath: string;
  fileName: string;
  updatedAt: number;
}

function validateDatabaseProperties(properties: DatabaseProperty[]): void {
  if (!Array.isArray(properties) || properties.length === 0) {
    throw new Error("A database needs at least one property");
  }
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const property of properties) {
    if (
      !property ||
      typeof property.id !== "string" ||
      !property.id ||
      typeof property.name !== "string" ||
      !property.name.trim() ||
      !DATABASE_PROPERTY_TYPES.includes(property.type)
    ) {
      throw new Error("Database has an invalid property definition");
    }
    const normalizedName = property.name.trim().toLocaleLowerCase();
    if (ids.has(property.id) || names.has(normalizedName)) {
      throw new Error("Database property IDs and names must be unique");
    }
    ids.add(property.id);
    names.add(normalizedName);
    if (property.type === "formula" && typeof property.formula !== "string") {
      throw new Error(`Formula property "${property.name}" needs a formula`);
    }
    if (
      property.options !== undefined &&
      (!Array.isArray(property.options) ||
        property.options.some((option) => typeof option !== "string") ||
        new Set(property.options).size !== property.options.length)
    ) {
      throw new Error(`Database property "${property.name}" has invalid options`);
    }
    if (
      property.type === "relation" &&
      (typeof property.relationDatabaseId !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(property.relationDatabaseId))
    ) {
      throw new Error(`Relation property "${property.name}" needs a valid database`);
    }
    if (
      property.type === "rollup" &&
      (typeof property.rollupRelationPropertyId !== "string" ||
        typeof property.rollupTargetPropertyId !== "string" ||
        !["count", "sum", "average", "min", "max", "show_original"].includes(
          property.rollupFunction ?? "",
        ))
    ) {
      throw new Error(`Rollup property "${property.name}" has an invalid configuration`);
    }
  }
  if (properties.filter((property) => property.type === "title").length !== 1) {
    throw new Error("A database needs exactly one title property");
  }
}

function validateDatabaseRows(properties: DatabaseProperty[], rows: DatabaseRow[]): void {
  if (!Array.isArray(rows)) throw new Error("Database rows must be an array");
  const propertyIds = new Set(properties.map((property) => property.id));
  const rowIds = new Set<string>();
  for (const row of rows) {
    if (
      !row ||
      typeof row.id !== "string" ||
      !row.id ||
      !row.values ||
      typeof row.values !== "object" ||
      Array.isArray(row.values)
    ) {
      throw new Error("Database has an invalid row");
    }
    if (rowIds.has(row.id)) throw new Error("Database row IDs must be unique");
    rowIds.add(row.id);
    for (const [propertyId, value] of Object.entries(row.values)) {
      if (!propertyIds.has(propertyId))
        throw new Error("Database row references an unknown property");
      if (
        value !== null &&
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean" &&
        !(Array.isArray(value) && value.every((item) => typeof item === "string"))
      ) {
        throw new Error("Database cell has an unsupported value");
      }
    }
  }
}

function validateDatabaseViews(
  views: DatabaseViewDefinition[],
  properties: DatabaseProperty[],
): void {
  if (!Array.isArray(views) || views.length === 0) {
    throw new Error("A database needs at least one view");
  }
  const propertyIds = new Set(properties.map((property) => property.id));
  const ids = new Set<string>();
  for (const view of views) {
    if (
      !view ||
      typeof view.id !== "string" ||
      !view.id ||
      ids.has(view.id) ||
      typeof view.name !== "string" ||
      !view.name.trim() ||
      !["table", "board", "calendar", "gallery", "list", "timeline"].includes(view.type)
    ) {
      throw new Error("Database has an invalid view definition");
    }
    ids.add(view.id);
    if (
      (view.sortPropertyId && !propertyIds.has(view.sortPropertyId)) ||
      (view.groupPropertyId && !propertyIds.has(view.groupPropertyId)) ||
      (view.datePropertyId &&
        !properties.some(
          (property) => property.id === view.datePropertyId && property.type === "date",
        )) ||
      (view.endDatePropertyId &&
        !properties.some(
          (property) => property.id === view.endDatePropertyId && property.type === "date",
        ))
    ) {
      throw new Error("Database view references an unknown or incompatible property");
    }
    if (
      view.sortDirection !== undefined &&
      view.sortDirection !== "ascending" &&
      view.sortDirection !== "descending"
    ) {
      throw new Error("Database view has an invalid sort direction");
    }
    if (!Array.isArray(view.filters ?? [])) {
      throw new Error("Database view filters must be an array");
    }
    for (const filter of view.filters ?? []) {
      if (
        !propertyIds.has(filter.propertyId) ||
        !["contains", "equals", "is_empty", "is_not_empty"].includes(filter.operator) ||
        typeof filter.value !== "string"
      ) {
        throw new Error("Database view has an invalid filter");
      }
    }
  }
}

function clearRelationToRow(
  rows: DatabaseRow[],
  properties: DatabaseProperty[],
  databaseId: string,
  rowId: string,
): { rows: DatabaseRow[]; changed: boolean } {
  const relationIds = properties
    .filter(
      (property) => property.type === "relation" && property.relationDatabaseId === databaseId,
    )
    .map((property) => property.id);
  let changed = false;
  const updatedRows = rows.map((row) => {
    const values = { ...row.values };
    let rowChanged = false;
    for (const propertyId of relationIds) {
      const value = values[propertyId];
      if (Array.isArray(value)) {
        const next = value.filter((linkedId) => linkedId !== rowId);
        if (next.length !== value.length) {
          values[propertyId] = next;
          rowChanged = true;
        }
      } else if (typeof value === "string") {
        const next = value
          .split(",")
          .map((linkedId) => linkedId.trim())
          .filter((linkedId) => linkedId !== rowId);
        if (next.length !== value.split(",").length) {
          values[propertyId] = next.join(", ");
          rowChanged = true;
        }
      }
    }
    if (!rowChanged) return row;
    changed = true;
    return { ...row, values, updatedAt: Date.now() };
  });
  return { rows: updatedRows, changed };
}

async function writeDatabaseData(vault: Vault, data: DatabaseData): Promise<void> {
  const selfDescribing = {
    ...data,
    header: { format: "driftleaf-database", version: 1, id: data.meta.id, meta: data.meta },
  };
  const payload = encrypt(Buffer.from(JSON.stringify(selfDescribing), "utf-8"), vault.key);
  await writeFileAtomic(databasePath(vault, data.meta.id), packPayload(payload));
}

export async function listDatabases(vault: Vault, folderPath?: string): Promise<DatabaseMeta[]> {
  const databases = databasesFor(vault);
  return folderPath === undefined
    ? databases
    : databases.filter((database) => database.folderPath === folderPath);
}

export async function readDatabase(vault: Vault, id: string): Promise<DatabaseData> {
  const meta = databasesFor(vault).find((database) => database.id === id);
  if (!meta) throw new Error("Database not found");
  let parsed: unknown;
  try {
    const encrypted = await readFile(databasePath(vault, id));
    parsed = JSON.parse(decrypt(unpackPayload(encrypted), vault.key).toString("utf-8"));
  } catch {
    throw new Error(`Database is corrupted or cannot be read: ${meta.title}`);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as DatabaseData).properties) ||
    !Array.isArray((parsed as DatabaseData).rows)
  ) {
    throw new Error(`Database data is invalid: ${meta.title}`);
  }
  const data = { ...(parsed as DatabaseData & { header?: unknown }) };
  delete data.header;
  validateDatabaseProperties(data.properties);
  validateDatabaseRows(data.properties, data.rows);
  const views = data.views ?? [{ id: "table", name: "Table", type: "table" as const }];
  validateDatabaseViews(views, data.properties);
  return { ...data, meta, views, activeViewId: data.activeViewId ?? views[0].id };
}

export async function createDatabase(
  vault: Vault,
  title: string,
  folderPath: string,
  properties: DatabaseProperty[],
  rows: DatabaseRow[],
  views?: DatabaseViewDefinition[],
  activeViewId?: string,
): Promise<DatabaseMeta> {
  validateFolderPath(folderPath);
  validateDatabaseProperties(properties);
  validateDatabaseRows(properties, rows);
  const existingDatabaseIds = new Set(databasesFor(vault).map((database) => database.id));
  for (const property of properties) {
    if (property.type === "relation" && !existingDatabaseIds.has(property.relationDatabaseId!)) {
      throw new Error(`Relation property "${property.name}" references an unknown database`);
    }
    if (property.type === "rollup") {
      const relation = properties.find(
        (candidate) =>
          candidate.id === property.rollupRelationPropertyId && candidate.type === "relation",
      );
      if (
        !relation ||
        !property.rollupTargetPropertyId ||
        !property.rollupFunction
      ) {
        throw new Error(`Rollup property "${property.name}" needs a valid relation and target`);
      }
      const targetDatabase = await readDatabase(vault, relation.relationDatabaseId!);
      if (!targetDatabase.properties.some((target) => target.id === property.rollupTargetPropertyId)) {
        throw new Error(`Rollup property "${property.name}" references an unknown target property`);
      }
    }
  }
  await ensureFolderChain(vault, folderPath);
  const meta: DatabaseMeta = {
    id: randomUUID(),
    title: title.trim() || "Untitled database",
    folderPath,
    updatedAt: Date.now(),
  };
  const databaseViews = views ?? [{ id: "table", name: "Table", type: "table" as const }];
  const selectedActiveViewId = activeViewId ?? databaseViews[0]?.id;
  const data: DatabaseData = {
    meta,
    properties,
    rows,
    views: databaseViews,
    activeViewId: selectedActiveViewId,
  };
  validateDatabaseViews(databaseViews, properties);
  if (!selectedActiveViewId || !databaseViews.some((view) => view.id === selectedActiveViewId)) {
    throw new Error("Active database view does not exist");
  }
  await writeDatabaseData(vault, data);
  const prevDatabases = [...databasesFor(vault)];
  databasesFor(vault).push(meta);
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    vault.manifest.databases = prevDatabases;
    await rm(databasePath(vault, meta.id), { force: true }).catch(() => {});
    throw error;
  }
  return meta;
}

export async function renameDatabase(vault: Vault, id: string, title: string): Promise<DatabaseMeta> {
  const meta = databasesFor(vault).find((database) => database.id === id);
  if (!meta) throw new Error("Database not found");
  const nextTitle = title.trim();
  if (!nextTitle) throw new Error("Database name cannot be empty");
  const previousTitle = meta.title;
  const previousUpdatedAt = meta.updatedAt;
  meta.title = nextTitle;
  meta.updatedAt = Date.now();
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    meta.title = previousTitle;
    meta.updatedAt = previousUpdatedAt;
    throw error;
  }
  return { ...meta };
}

export async function updateDatabase(
  vault: Vault,
  id: string,
  properties: DatabaseProperty[],
  rows: DatabaseRow[],
  views?: DatabaseViewDefinition[],
  activeViewId?: string,
): Promise<void> {
  validateDatabaseProperties(properties);
  validateDatabaseRows(properties, rows);
  const meta = databasesFor(vault).find((database) => database.id === id);
  if (!meta) throw new Error("Database not found");
  const existingDatabaseIds = new Set(databasesFor(vault).map((database) => database.id));
  for (const property of properties) {
    if (
      property.type === "relation" &&
      (!existingDatabaseIds.has(property.relationDatabaseId!) || property.relationDatabaseId === id)
    ) {
      throw new Error(`Relation property "${property.name}" references an unknown database`);
    }
  }
  const current = await readDatabase(vault, id);
  const propertySchemaChanged =
    JSON.stringify(current.properties) !== JSON.stringify(properties);
  if (propertySchemaChanged) {
    for (const property of properties.filter((candidate) => candidate.type === "rollup")) {
      const relation = properties.find(
        (candidate) =>
          candidate.id === property.rollupRelationPropertyId && candidate.type === "relation",
      );
      if (!relation || !property.rollupTargetPropertyId) {
        throw new Error(`Rollup property "${property.name}" needs a valid relation and target`);
      }
      const targetDatabase = await readDatabase(vault, relation.relationDatabaseId!);
      if (!targetDatabase.properties.some((target) => target.id === property.rollupTargetPropertyId)) {
        throw new Error(`Rollup property "${property.name}" references an unknown target property`);
      }
    }
    const removedPropertyIds = new Set(
      current.properties
        .filter((property) => !properties.some((next) => next.id === property.id))
        .map((property) => property.id),
    );
    if (removedPropertyIds.size > 0) {
      for (const database of databasesFor(vault)) {
        if (database.id === id) continue;
        const referencingData = await readDatabase(vault, database.id);
        for (const rollup of referencingData.properties.filter((property) => property.type === "rollup")) {
          const relation = referencingData.properties.find(
            (property) => property.id === rollup.rollupRelationPropertyId && property.type === "relation",
          );
          if (
            relation?.relationDatabaseId === id &&
            removedPropertyIds.has(rollup.rollupTargetPropertyId ?? "")
          ) {
            throw new Error(
              `Property is used by the "${rollup.name}" rollup in "${database.title}" and cannot be deleted`,
            );
          }
        }
      }
    }
  }
  const nextViews = views ?? current.views!;
  const nextActiveViewId = activeViewId ?? current.activeViewId;
  validateDatabaseViews(nextViews, properties);
  if (!nextViews.some((view) => view.id === nextActiveViewId)) {
    throw new Error("Active database view does not exist");
  }
  const nextMeta = { ...meta, updatedAt: Date.now() };
  await writeDatabaseData(vault, {
    meta: nextMeta,
    properties,
    rows,
    views: nextViews,
    activeViewId: nextActiveViewId,
  });
  const previous = { ...meta };
  Object.assign(meta, nextMeta);
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    Object.assign(meta, previous);
    throw error;
  }
}

export async function createDatabaseRow(vault: Vault, id: string): Promise<DatabaseRow> {
  const data = await readDatabase(vault, id);
  const now = Date.now();
  const values: Record<string, DatabaseCellValue> = {};
  for (const property of data.properties) {
    if (property.type === "checkbox") values[property.id] = false;
    else if (property.type === "multi_select" || property.type === "relation")
      values[property.id] = [];
    else if (!["formula", "rollup", "created_time", "last_edited_time"].includes(property.type)) {
      values[property.id] = null;
    }
  }
  const row: DatabaseRow = { id: randomUUID(), values, createdAt: now, updatedAt: now };
  data.rows.push(row);
  await updateDatabase(vault, id, data.properties, data.rows, data.views, data.activeViewId);
  return row;
}

export async function deleteDatabaseRow(vault: Vault, id: string, rowId: string): Promise<void> {
  const data = await readDatabase(vault, id);
  const retainedRows = data.rows.filter((row) => row.id !== rowId);
  if (retainedRows.length === data.rows.length) throw new Error("Database row not found");

  for (const meta of databasesFor(vault)) {
    if (meta.id === id) continue;
    const linkedData = await readDatabase(vault, meta.id);
    const cleared = clearRelationToRow(linkedData.rows, linkedData.properties, id, rowId);
    if (cleared.changed) {
      await updateDatabase(
        vault,
        meta.id,
        linkedData.properties,
        cleared.rows,
        linkedData.views,
        linkedData.activeViewId,
      );
    }
  }
  const cleared = clearRelationToRow(retainedRows, data.properties, id, rowId);
  await updateDatabase(vault, id, data.properties, cleared.rows, data.views, data.activeViewId);
}

// Moves the database to Trash (see TrashEntry). Its encrypted file is left in place.
export async function deleteDatabase(vault: Vault, id: string): Promise<void> {
  const databases = databasesFor(vault);
  const index = databases.findIndex((database) => database.id === id);
  if (index < 0) throw new Error("Database not found");
  for (const referencedBy of databases) {
    if (referencedBy.id === id) continue;
    const referencedData = await readDatabase(vault, referencedBy.id);
    if (referencedData.properties.some((property) => property.relationDatabaseId === id)) {
      throw new Error(`Database is linked from "${referencedBy.title}" and cannot be deleted yet`);
    }
  }
  await assertNotLinkedFromTrash(vault, new Set([id]));
  const [meta] = databases.splice(index, 1);
  const previousCanvas = vault.manifest.canvasItems;
  const previousCanvases = vault.manifest.canvases;
  vault.manifest.canvasItems = (previousCanvas ?? []).filter(
    (item) => item.kind !== "database" || item.targetId !== id,
  );
  for (const canvas of vault.manifest.canvases ?? []) {
    canvas.items = canvas.items.filter((item) => item.kind !== "database" || item.targetId !== id);
  }
  const trash = trashFor(vault);
  const entry: TrashEntry = { kind: "database", meta, deletedAt: Date.now() };
  trash.push(entry);
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    databases.splice(index, 0, meta);
    vault.manifest.canvasItems = previousCanvas;
    vault.manifest.canvases = previousCanvases;
    trash.splice(trash.indexOf(entry), 1);
    throw error;
  }
}

// A deleted note or database keeps its encrypted file exactly where it was; only its
// manifest entry moves from notes/databases into this list. That makes "delete" a single
// atomic manifest write with nothing to roll back on disk, and "restore" the same write in
// reverse. Files are only removed when an entry is purged (by hand, by Empty Trash, or by
// the retention sweep on unlock).
type TrashEntry =
  | { kind: "note"; meta: NoteMeta; deletedAt: number }
  | { kind: "database"; meta: DatabaseMeta; deletedAt: number };

export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_NOTE_HISTORY_LIMIT = 10;
// Autosave writes a note about twice a second while typing. Without a minimum gap every one
// of those saved a version, and ten versions covered a few seconds. Now an edit is only kept
// as a version if the newest saved version is at least this old.
export const NOTE_HISTORY_MIN_INTERVAL_MS = 60_000;

interface Manifest {
  notes: NoteMeta[];
  folders: string[]; // explicitly created folders so empty ones survive restarts
  databases?: DatabaseMeta[];
  extensions?: StoredExtension[];
  canvasItems?: CanvasItem[];
  canvases?: CanvasDefinition[];
  activeCanvasId?: string;
  trash?: TrashEntry[];
  attachments?: AttachmentMeta[];
  personalization?: BranchPersonalization;
}

export interface StoredExtension extends ExtensionSummary {
  source: string;
  sampleId?: string;
}

const EXTENSION_MAX_BYTES = 512 * 1024;
const EXTENSION_PERMISSIONS: ExtensionPermission[] = [
  "read_notes",
  "read_graph",
  "read_databases",
];

const EXTENSION_SAMPLES: Array<ExtensionSample & { source: string }> = [
  {
    id: "note-count",
    name: "Note count",
    description: "Shows how many notes are in the current branch.",
    source:
      '(async () => { const notes = await window.driftleafExtension.listNotes(); const main = document.createElement("main"); main.style.cssText = "font:16px system-ui;padding:32px"; const heading = document.createElement("h1"); heading.textContent = "Branch overview"; const summary = document.createElement("p"); summary.textContent = `${notes.length} notes`; main.append(heading, summary); document.body.replaceChildren(main); })();',
  },
  {
    id: "database-summary",
    name: "Database summary",
    description: "Lists only the databases you explicitly grant access to.",
    source:
      '(async () => { const databases = await window.driftleafExtension.listDatabases(); const main = document.createElement("main"); main.style.cssText = "font:16px system-ui;padding:32px"; const heading = document.createElement("h1"); heading.textContent = "Shared databases"; main.append(heading); const list = document.createElement("ul"); for (const database of databases) { const item = document.createElement("li"); item.textContent = database.title; list.append(item); } if (!databases.length) { const item = document.createElement("li"); item.textContent = "No database access granted"; list.append(item); } main.append(list); document.body.replaceChildren(main); })();',
  },
];

function extensionSummary(extension: StoredExtension): ExtensionSummary {
  return {
    id: extension.id,
    name: extension.name,
    permissions: [...extension.permissions],
    databaseIds: [...extension.databaseIds],
    ...(extension.sampleId ? { sampleId: extension.sampleId } : {}),
  };
}

function validateExtension(extension: StoredExtension): void {
  if (
    !extension ||
    !/^[0-9a-f-]{36}$/i.test(extension.id) ||
    typeof extension.name !== "string" ||
    !extension.name.trim() ||
    extension.name.length > 100 ||
    typeof extension.source !== "string" ||
    Buffer.byteLength(extension.source, "utf8") > EXTENSION_MAX_BYTES ||
    !Array.isArray(extension.permissions) ||
    extension.permissions.some((permission) => !EXTENSION_PERMISSIONS.includes(permission)) ||
    !Array.isArray(extension.databaseIds) ||
    extension.databaseIds.some((id) => !/^[0-9a-f-]{36}$/i.test(id)) ||
    (extension.sampleId !== undefined &&
      !EXTENSION_SAMPLES.some((sample) => sample.id === extension.sampleId))
  ) {
    throw new Error("Branch contains an invalid extension definition");
  }
}

const DATABASE_PROPERTY_TYPES: DatabasePropertyType[] = [
  "title",
  "text",
  "number",
  "checkbox",
  "date",
  "select",
  "multi_select",
  "url",
  "email",
  "phone",
  "status",
  "people",
  "files",
  "formula",
  "relation",
  "rollup",
  "created_time",
  "created_by",
  "last_edited_time",
  "last_edited_by",
];

function databasesFor(vault: Vault): DatabaseMeta[] {
  vault.manifest.databases ??= [];
  return vault.manifest.databases;
}

function databaseFilePath(rootPath: string, id: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid database ID");
  return path.join(rootPath, DRIFTLEAF_DIR, `${id}.db.enc`);
}

function databasePath(vault: Vault, id: string): string {
  return databaseFilePath(vault.rootPath, id);
}

// "scrypt" vaults derive their key from a passphrase. "none" remains only for
// compatibility with legacy vaults created before this requirement was enforced.
//
// Version 1 derives the data key straight from the passphrase, so the passphrase can never
// change without re-encrypting every file. Version 2 (written the first time a passphrase is
// changed) keeps that same data key but stores it wrapped: scrypt(passphrase, salt) yields a
// key-encryption key, and wrappedKeyHex is the data key sealed with it using the usual
// [iv][tag][ciphertext] framing. Changing the passphrase is then one atomic rewrite of this
// small file; no note, database, or attachment is touched.
type VaultConfig =
  | { version: 1; kdf: "scrypt"; saltHex: string }
  | { version: 1; kdf: "none"; keyHex: string }
  | { version: 2; kdf: "scrypt"; saltHex: string; wrappedKeyHex: string };

const KEY_BYTES = 32;

function isHex(value: unknown, bytes: number): value is string {
  return typeof value === "string" && new RegExp(`^[0-9a-f]{${bytes * 2}}$`, "i").test(value);
}

// Validates the shape of vault.json. `subject` only changes the wording of the error so a
// damaged backup and a damaged open branch are reported as what they are.
function parseVaultConfig(raw: unknown, subject: "Branch" | "Backup"): VaultConfig {
  if (!raw || typeof raw !== "object") {
    throw new Error(`${subject} has an invalid branch configuration`);
  }
  const config = raw as Record<string, unknown>;
  if (config.version !== 1 && config.version !== 2) {
    throw new Error(
      subject === "Backup"
        ? "This backup uses an unsupported branch format"
        : "This branch was created by a newer version of Driftleaf. Update the app to open it.",
    );
  }
  if (config.kdf === "scrypt") {
    if (!isHex(config.saltHex, 16)) {
      throw new Error(`${subject} has an invalid key-derivation salt`);
    }
    if (config.version === 2) {
      // 12-byte iv + 16-byte tag + 32-byte key.
      if (!isHex(config.wrappedKeyHex, 12 + 16 + KEY_BYTES)) {
        throw new Error(`${subject} has an invalid wrapped encryption key`);
      }
      return {
        version: 2,
        kdf: "scrypt",
        saltHex: config.saltHex,
        wrappedKeyHex: config.wrappedKeyHex,
      };
    }
    return { version: 1, kdf: "scrypt", saltHex: config.saltHex };
  }
  if (config.kdf === "none" && config.version === 1) {
    if (!isHex(config.keyHex, KEY_BYTES)) {
      throw new Error(`${subject} has an invalid encryption key`);
    }
    return { version: 1, kdf: "none", keyHex: config.keyHex };
  }
  throw new Error(`${subject} uses an unsupported key-derivation method`);
}

async function readVaultConfig(rootPath: string, subject: "Branch" | "Backup"): Promise<VaultConfig> {
  const raw: unknown = JSON.parse(await readFile(configPath(rootPath), "utf-8"));
  return parseVaultConfig(raw, subject);
}

// Returns the branch's data key for this config and passphrase. A wrong passphrase on a
// version-2 config fails here (the wrapped key will not authenticate); on version 1 it
// yields a wrong key that the caller's canary check then rejects.
async function dataKeyFromConfig(config: VaultConfig, passphrase: string): Promise<Buffer> {
  if (config.kdf === "none") return Buffer.from(config.keyHex, "hex");
  const derived = await deriveVaultKey(passphrase, Buffer.from(config.saltHex, "hex"));
  if (config.version === 1) return derived;
  try {
    const key = decrypt(unpackPayload(Buffer.from(config.wrappedKeyHex, "hex")), derived);
    if (key.length !== KEY_BYTES) throw new Error("Unexpected key length");
    return key;
  } catch {
    throw new Error("Incorrect passphrase");
  } finally {
    derived.fill(0);
  }
}

export interface Vault {
  rootPath: string;
  key: Buffer;
  manifest: Manifest;
}

export function pathIsWithin(parentPath: string, childPath: string): boolean {
  const relative = path.relative(parentPath, childPath);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
}

export async function createVaultBackup(vault: Vault, destinationParent: string): Promise<string> {
  const sourcePath = await realpath(vault.rootPath);
  const destinationPath = await realpath(destinationParent);
  if (pathIsWithin(sourcePath, destinationPath)) {
    throw new Error("Choose a backup destination outside the open branch folder");
  }

  const timestamp = new Date()
    .toISOString()
    .replace(/:/g, "-")
    .replace(/\.\d{3}Z$/, "Z");
  const baseName = `Driftleaf-Backup-${branchLabel(sourcePath)}-${timestamp}`;
  let backupName = baseName;
  for (let suffix = 2; ; suffix++) {
    try {
      await access(path.join(destinationPath, backupName));
      backupName = `${baseName}-${suffix}`;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      throw err;
    }
  }

  const backupPath = path.join(destinationPath, backupName);
  const temporaryPath = path.join(destinationPath, `.${backupName}.tmp-${randomUUID()}`);
  try {
    await cp(sourcePath, temporaryPath, {
      recursive: true,
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
      filter: (source) => {
        const relative = path.relative(sourcePath, source);
        return ![BRANCH_LOCK_FILENAME, `${BRANCH_LOCK_FILENAME}-journal`,
          `${BRANCH_LOCK_FILENAME}-wal`, `${BRANCH_LOCK_FILENAME}-shm`].includes(relative);
      },
    });
    await rename(temporaryPath, backupPath);
    return backupPath;
  } catch (err) {
    try {
      await rm(temporaryPath, { recursive: true, force: true });
    } catch (cleanupError) {
      console.error("Failed to remove incomplete vault backup:", cleanupError);
    }
    throw err;
  }
}

// Reports what reconcileVault() found and fixed by cross-checking the manifest against
// the .enc files actually on disk — the self-healing pass that stands in for a crash
// recovery log (see writeFileAtomic/deleteNote/deleteFolder for how corruption is avoided
// in the first place).
export interface VaultRecoveryReport {
  renamedLegacy: string[]; // note ids migrated from old named paths to opaque-ID paths
  removedDangling: string[]; // note ids removed because no .enc file exists for them anymore
  recoveredOrphans: string[]; // note ids found on disk with no manifest entry, re-added
}

function isEmptyReport(report: VaultRecoveryReport): boolean {
  return (
    report.renamedLegacy.length === 0 &&
    report.removedDangling.length === 0 &&
    report.recoveredOrphans.length === 0
  );
}

// Recovers a reasonable title from an on-disk filename when a note's manifest entry is
// gone (orphan recovery) — strips our own ".md.enc"/".enc" convention if present.
function titleFromFileName(fileName: string): string {
  const withoutEnc = fileName.endsWith(".enc") ? fileName.slice(0, -".enc".length) : fileName;
  const withoutMd = withoutEnc.endsWith(".md") ? withoutEnc.slice(0, -".md".length) : withoutEnc;
  return withoutMd || "Recovered note";
}

// Node's Buffer#toString("utf-8") silently substitutes U+FFFD for invalid byte sequences
// instead of throwing, so a non-UTF-8 .md file (e.g. UTF-16 from Notepad, Latin-1) would
// otherwise "import successfully" as silently mangled content. TextDecoder with fatal:true
// throws instead, so the caller's existing skip-and-report-the-reason handling catches it.
function decodeStrictUtf8(data: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new Error("not valid UTF-8 text");
  }
}

function configPath(rootPath: string): string {
  return path.join(rootPath, DRIFTLEAF_DIR, "vault.json");
}

function manifestPath(rootPath: string): string {
  return path.join(rootPath, DRIFTLEAF_DIR, "manifest.enc");
}

function legacyManifestPath(rootPath: string): string {
  return path.join(rootPath, DRIFTLEAF_DIR, "manifest.json");
}

function canaryPath(rootPath: string): string {
  return path.join(rootPath, DRIFTLEAF_DIR, "canary.enc");
}

function notePath(rootPath: string, note: Pick<NoteMeta, "id">): string {
  if (!/^[0-9a-f-]{36}$/i.test(note.id)) throw new Error("Invalid note ID");
  return path.join(rootPath, DRIFTLEAF_DIR, "notes", `${note.id}.enc`);
}

function noteHistoryPath(rootPath: string, id: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid note ID");
  return path.join(rootPath, DRIFTLEAF_DIR, "history", id);
}

function legacyNotePath(
  rootPath: string,
  note: Pick<NoteMeta, "folderPath" | "fileName">,
): string {
  validateFolderPath(note.folderPath);
  if (!note.fileName || path.basename(note.fileName) !== note.fileName) {
    throw new Error("Invalid legacy note filename");
  }
  return path.join(rootPath, note.folderPath, note.fileName);
}

// Writes go to a sibling temp file and land via rename(), which POSIX/NTFS guarantee is
// atomic within the same directory — a crash mid-write leaves the old file (or nothing
// where there was nothing before) rather than a half-written one. Atomicity alone doesn't
// imply durability, though: without an explicit fsync, the temp file's bytes (and, on
// POSIX, the rename's new directory entry) can still be sitting in the OS page cache when
// the machine loses power, so the "atomic" replacement never actually reaches disk. Any
// failure along the way removes the temp file instead of leaving it behind permanently.
async function writeFileAtomic(filePath: string, data: Buffer | string): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${randomUUID()}`);
  try {
    const handle = await open(tmpPath, "w");
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true });
    throw err;
  }
  // Windows can't open a directory as a file handle (EPERM/EISDIR), so this is POSIX-only;
  // NTFS's own transactional journaling covers the rename's durability there instead.
  if (process.platform !== "win32") {
    const dirHandle = await open(dir, "r");
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  }
}

function parseManifest(value: unknown): Manifest {
  if (
    !value ||
    typeof value !== "object" ||
    !Array.isArray((value as Partial<Manifest>).notes) ||
    !Array.isArray((value as Partial<Manifest>).folders)
  ) {
    throw new Error("Branch index is missing valid notes or folders arrays");
  }
  const manifest = {
    databases: [],
    extensions: [],
    canvasItems: [],
    canvases: [],
    activeCanvasId: "",
    trash: [],
    attachments: [],
    ...(value as Manifest),
  };
  // A damaged Trash or attachment entry must never stop a branch from opening. Dropping the
  // entry only forgets the bookkeeping: the encrypted file is still on disk, where the next
  // reconcile (notes) or health check (databases, attachments) reports it.
  manifest.trash = Array.isArray(manifest.trash) ? manifest.trash.filter(validTrashEntry) : [];
  manifest.attachments = Array.isArray(manifest.attachments)
    ? manifest.attachments.filter(validAttachmentMeta)
    : [];
  if (!Array.isArray(manifest.extensions)) {
    throw new Error("Branch index contains an invalid extensions list");
  }
  for (const extension of manifest.extensions) {
    if (
      extension &&
      typeof extension === "object" &&
      !Array.isArray(extension) &&
      !Array.isArray(extension.databaseIds)
    ) {
      extension.databaseIds = [];
    }
  }
  for (const extension of manifest.extensions) validateExtension(extension);
  if (!Array.isArray(manifest.canvasItems)) {
    throw new Error("Branch index contains invalid canvas items");
  }
  validateCanvasItems(manifest.canvasItems, manifest.notes, manifest.databases ?? []);
  if (!Array.isArray(manifest.canvases) || manifest.canvases.length === 0) {
    manifest.canvases = [
      { id: randomUUID(), name: "Workspace", items: manifest.canvasItems.map((item) => ({ ...item })) },
    ];
    manifest.activeCanvasId = manifest.canvases[0].id;
  }
  validateCanvasState(
    { canvases: manifest.canvases, activeCanvasId: manifest.activeCanvasId ?? manifest.canvases[0].id },
    manifest.notes,
    manifest.databases ?? [],
  );
  return manifest;
}

export function listExtensions(vault: Vault): ExtensionSummary[] {
  return (vault.manifest.extensions ?? []).map(extensionSummary);
}

export function getExtension(vault: Vault, id: string): StoredExtension | null {
  const extension = (vault.manifest.extensions ?? []).find((item) => item.id === id);
  return extension ? { ...extension, permissions: [...extension.permissions] } : null;
}

export async function installExtension(
  vault: Vault,
  name: string,
  source: string,
): Promise<ExtensionSummary> {
  if (typeof source !== "string" || Buffer.byteLength(source, "utf8") > EXTENSION_MAX_BYTES) {
    throw new Error("Extension files must be smaller than 512 KB");
  }
  if (!source.trim()) throw new Error("The selected extension file is empty");
  const extension: StoredExtension = {
    id: randomUUID(),
    name: name.trim().slice(0, 100) || "Extension",
    source,
    permissions: [],
    databaseIds: [],
  };
  validateExtension(extension);
  const extensions = (vault.manifest.extensions ??= []);
  extensions.push(extension);
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    extensions.pop();
    throw error;
  }
  return extensionSummary(extension);
}

export async function setExtensionPermissions(
  vault: Vault,
  id: string,
  permissions: ExtensionPermission[],
  databaseIds: string[] = [],
): Promise<void> {
  if (
    !Array.isArray(permissions) ||
    permissions.some((permission) => !EXTENSION_PERMISSIONS.includes(permission)) ||
    new Set(permissions).size !== permissions.length ||
    !Array.isArray(databaseIds) ||
    new Set(databaseIds).size !== databaseIds.length ||
    databaseIds.some((databaseId) => !databasesFor(vault).some((database) => database.id === databaseId)) ||
    (databaseIds.length > 0 && !permissions.includes("read_databases"))
  ) {
    throw new Error("Invalid extension permissions");
  }
  const extension = (vault.manifest.extensions ?? []).find((item) => item.id === id);
  if (!extension) throw new Error("Extension not found");
  const previous = extension.permissions;
  const previousDatabaseIds = extension.databaseIds;
  extension.permissions = [...permissions];
  extension.databaseIds = [...databaseIds];
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    extension.permissions = previous;
    extension.databaseIds = previousDatabaseIds;
    throw error;
  }
}

export function listExtensionSamples(): ExtensionSample[] {
  return EXTENSION_SAMPLES.map(({ id, name, description }) => ({ id, name, description }));
}

export async function installExtensionSample(
  vault: Vault,
  sampleId: string,
): Promise<ExtensionSummary> {
  const sample = EXTENSION_SAMPLES.find((item) => item.id === sampleId);
  if (!sample) throw new Error("Unknown extension sample");
  const extension = await installExtension(vault, sample.name, sample.source);
  const stored = (vault.manifest.extensions ?? []).find((item) => item.id === extension.id);
  if (!stored) throw new Error("The sample extension could not be stored");
  stored.sampleId = sample.id;
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    await removeExtension(vault, extension.id);
    throw error;
  }
  return extensionSummary(stored);
}

function validateCanvasItems(
  items: CanvasItem[],
  notes: NoteMeta[],
  databases: DatabaseMeta[],
): void {
  if (!Array.isArray(items) || items.length > 500) {
    throw new Error("The canvas may contain up to 500 items");
  }
  const ids = new Set<string>();
  for (const item of items) {
    const targets = item?.kind === "note" ? notes : item?.kind === "database" ? databases : [];
    if (
      !item ||
      !/^[0-9a-f-]{36}$/i.test(item.id) ||
      ids.has(item.id) ||
      typeof item.targetId !== "string" ||
      !targets.some((target) => target.id === item.targetId) ||
      !Number.isFinite(item.x) ||
      !Number.isFinite(item.y) ||
      item.x < 0 ||
      item.y < 0 ||
      item.x > 10000 ||
      item.y > 10000
    ) {
      throw new Error("The canvas contains an invalid item");
    }
    ids.add(item.id);
  }
}

function validateCanvasState(state: CanvasState, notes: NoteMeta[], databases: DatabaseMeta[]): void {
  if (!state || !Array.isArray(state.canvases) || state.canvases.length === 0 || state.canvases.length > 100) {
    throw new Error("A branch must contain between 1 and 100 canvases");
  }
  const canvasIds = new Set<string>();
  const names = new Set<string>();
  for (const canvas of state.canvases) {
    if (
      !canvas ||
      !/^[0-9a-f-]{36}$/i.test(canvas.id) ||
      canvasIds.has(canvas.id) ||
      typeof canvas.name !== "string" ||
      !canvas.name.trim() ||
      canvas.name.trim().length > 80 ||
      names.has(canvas.name.trim().toLocaleLowerCase())
    ) {
      throw new Error("The canvas definitions are invalid");
    }
    canvasIds.add(canvas.id);
    names.add(canvas.name.trim().toLocaleLowerCase());
    validateCanvasItems(canvas.items, notes, databases);
  }
  if (!canvasIds.has(state.activeCanvasId)) {
    throw new Error("The active canvas is invalid");
  }
}

export function readCanvas(vault: Vault): CanvasState {
  if (!Array.isArray(vault.manifest.canvases) || vault.manifest.canvases.length === 0) {
    const id = randomUUID();
    vault.manifest.canvases = [{ id, name: "Workspace", items: [...(vault.manifest.canvasItems ?? [])] }];
    vault.manifest.activeCanvasId = id;
  }
  const canvases = vault.manifest.canvases.map((canvas) => ({
    ...canvas,
    items: canvas.items.map((item) => ({ ...item })),
  }));
  return {
    canvases,
    activeCanvasId:
      vault.manifest.canvases.some((canvas) => canvas.id === vault.manifest.activeCanvasId)
        ? vault.manifest.activeCanvasId!
        : canvases[0].id,
  };
}

export async function updateCanvas(vault: Vault, state: CanvasState): Promise<void> {
  validateCanvasState(state, vault.manifest.notes, databasesFor(vault));
  const normalized = {
    ...state,
    canvases: state.canvases.map((canvas) => ({
      ...canvas,
      name: canvas.name.trim(),
      items: canvas.items.map((item) => ({ ...item })),
    })),
  };
  const previous = vault.manifest.canvasItems;
  const previousCanvases = vault.manifest.canvases;
  const previousActive = vault.manifest.activeCanvasId;
  vault.manifest.canvases = normalized.canvases;
  vault.manifest.activeCanvasId = normalized.activeCanvasId;
  vault.manifest.canvasItems =
    normalized.canvases.find((canvas) => canvas.id === normalized.activeCanvasId)?.items ?? [];
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    vault.manifest.canvasItems = previous;
    vault.manifest.canvases = previousCanvases;
    vault.manifest.activeCanvasId = previousActive;
    throw error;
  }
}

export async function removeExtension(vault: Vault, id: string): Promise<void> {
  const extensions = vault.manifest.extensions ?? [];
  const index = extensions.findIndex((item) => item.id === id);
  if (index < 0) throw new Error("Extension not found");
  const [removed] = extensions.splice(index, 1);
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    extensions.splice(index, 0, removed);
    throw error;
  }
}

export function readPersonalization(vault: Vault): BranchPersonalization {
  return normalizeBranchPersonalization(vault.manifest.personalization);
}

export async function updatePersonalization(
  vault: Vault,
  value: unknown,
): Promise<BranchPersonalization> {
  const personalization = validateBranchPersonalization(value);
  const previous = vault.manifest.personalization;
  vault.manifest.personalization = personalization;
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    if (previous === undefined) delete vault.manifest.personalization;
    else vault.manifest.personalization = previous;
    throw error;
  }
  return personalization;
}

async function readManifest(rootPath: string, key: Buffer): Promise<Manifest> {
  let encrypted: Buffer;
  try {
    encrypted = await readFile(manifestPath(rootPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      const raw = await readFile(legacyManifestPath(rootPath), "utf-8");
      try {
        return parseManifest(JSON.parse(raw) as unknown);
      } catch {
        return recoverManifestFromDatabases(rootPath, key);
      }
    } catch (legacyError) {
      if ((legacyError as NodeJS.ErrnoException).code !== "ENOENT") throw legacyError;
      return recoverManifestFromDatabases(rootPath, key);
    }
  }
  try {
    const plaintext = decrypt(unpackPayload(encrypted), key).toString("utf-8");
    return parseManifest(JSON.parse(plaintext) as unknown);
  } catch {
    return recoverManifestFromDatabases(rootPath, key);
  }
}

async function recoverManifestFromDatabases(rootPath: string, key: Buffer): Promise<Manifest> {
  const directory = path.join(rootPath, DRIFTLEAF_DIR);
  const databases: DatabaseMeta[] = [];
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") entries = [];
    else throw error;
  }
  for (const entry of entries) {
    const match = /^([0-9a-f-]{36})\.db\.enc$/i.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    try {
      const encrypted = await readFile(path.join(directory, entry.name));
      const parsed: unknown = JSON.parse(decrypt(unpackPayload(encrypted), key).toString("utf-8"));
      if (!parsed || typeof parsed !== "object") continue;
      const object = parsed as { header?: { format?: string; version?: number; id?: string; meta?: unknown }; meta?: unknown };
      const header = object.header;
      const meta =
        header?.format === "driftleaf-database" && header.version === 1 && header.id === match[1]
          ? header.meta
          : object.meta;
      if (validDatabaseMeta(meta) && meta.id.toLowerCase() === match[1].toLowerCase()) {
        databases.push(meta);
      }
    } catch {
      // An unreadable database cannot safely be indexed; leave it for the health check.
    }
  }
  return {
    notes: [],
    folders: [],
    databases,
    extensions: [],
    canvasItems: [],
    trash: [],
    attachments: [],
  };
}

async function readManifestStrict(rootPath: string, key: Buffer): Promise<Manifest> {
  return readManifest(rootPath, key);
}

function validateFolderPath(folderPath: string): void {
  if (folderPath.includes("..") || path.isAbsolute(folderPath)) {
    throw new Error(`Invalid folder path: ${folderPath}`);
  }
  // DRIFTLEAF_DIR is reserved for the vault's own config/manifest — a folder with this
  // name would be invisible to scanEncFiles()'s reconcile pass (it explicitly skips this
  // name at every depth), so any note filed under it would be treated as dangling and
  // silently dropped from the manifest on the very next unlock.
  if (folderPath.split("/").includes(DRIFTLEAF_DIR)) {
    throw new Error(`"${DRIFTLEAF_DIR}" is a reserved name and can't be used as a folder`);
  }
}

async function writeManifest(rootPath: string, manifest: Manifest, key: Buffer): Promise<void> {
  const payload = encrypt(Buffer.from(JSON.stringify(manifest, null, 2), "utf-8"), key);
  await writeFileAtomic(manifestPath(rootPath), packPayload(payload));
}

export async function createVault(
  rootPath: string,
  passphrase: string,
  templateId: VaultTemplateId = "blank",
): Promise<Vault> {
  if (!passphrase || passphrase.trim().length === 0) {
    throw new Error("A passphrase is required to create a branch.");
  }

  const template = getVaultTemplate(templateId);
  await mkdir(rootPath, { recursive: true });
  try {
    // Exclusive directory creation also rejects concurrent initialization and
    // incomplete branches. Never overwrite an existing salt or manifest.
    await mkdir(path.join(rootPath, DRIFTLEAF_DIR));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("This folder already contains a branch. Open it instead, or choose a new folder.", { cause: error });
    }
    throw error;
  }
  try {
    return await fillNewVault(rootPath, passphrase, template);
  } catch (error) {
    // This call made the private folder, so it can remove it again. Left behind half-made,
    // it could be neither opened nor created over.
    await rm(path.join(rootPath, DRIFTLEAF_DIR), { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function fillNewVault(
  rootPath: string,
  passphrase: string,
  template: ReturnType<typeof getVaultTemplate>,
): Promise<Vault> {
  await mkdir(path.join(rootPath, DRIFTLEAF_DIR, "notes"));

  const salt = generateSalt();
  const key = await deriveVaultKey(passphrase, salt);
  const config: VaultConfig = { version: 1, kdf: "scrypt", saltHex: salt.toString("hex") };
  await writeFileAtomic(configPath(rootPath), Buffer.from(JSON.stringify(config, null, 2), "utf-8"));

  const canary = encrypt(Buffer.from(CANARY_TEXT, "utf-8"), key);
  await writeFileAtomic(canaryPath(rootPath), packPayload(canary));

  const workspaceCanvas = { id: randomUUID(), name: "Workspace", items: [] };
  const manifest: Manifest = {
    notes: [],
    folders: [],
    databases: [],
    extensions: [],
    canvasItems: [],
    canvases: [workspaceCanvas],
    activeCanvasId: workspaceCanvas.id,
    personalization: { displayName: "", greetingLines: [] },
  };
  await writeManifest(rootPath, manifest, key);

  const vault: Vault = { rootPath, key, manifest };
  const welcomeNote = await createNote(vault, "", "Welcome to Driftleaf");
  await writeNote(vault, welcomeNote.id, WELCOME_NOTE_CONTENT);

  for (const folderPath of template.folders) {
    await createFolder(vault, folderPath);
  }
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate(),
  ).padStart(2, "0")}`;
  for (const note of template.notes) {
    const title = note.title.replaceAll("{{date}}", date);
    const content = note.content.replaceAll("{{date}}", date);
    const meta = await createNote(vault, note.folderPath, title);
    await writeNote(vault, meta.id, content);
  }

  return vault;
}

export async function vaultHasPassphrase(rootPath: string): Promise<boolean> {
  const config = await readVaultConfig(rootPath, "Branch");
  return config.kdf === "scrypt";
}

export interface UnlockResult {
  vault: Vault;
  recovery: VaultRecoveryReport;
}

export async function unlockVault(
  rootPath: string,
  passphrase: string,
  retentionDays = 30,
): Promise<UnlockResult> {
  const config = await readVaultConfig(rootPath, "Branch");
  const key = await dataKeyFromConfig(config, passphrase);

  const canaryData = await readFile(canaryPath(rootPath));
  let decrypted: Buffer;
  try {
    decrypted = decrypt(unpackPayload(canaryData), key);
  } catch {
    throw new Error("Incorrect passphrase");
  }
  if (decrypted.toString("utf-8") !== CANARY_TEXT) {
    throw new Error("Incorrect passphrase");
  }

  const manifest = await readManifest(rootPath, key);
  const vault: Vault = { rootPath, key, manifest };
  await mkdir(path.join(rootPath, DRIFTLEAF_DIR, "notes"), { recursive: true });
  const recovery = await reconcileVault(vault);
  await writeManifest(rootPath, manifest, key);
  await rm(legacyManifestPath(rootPath), { force: true });
  // Best effort: a failed retention sweep must never stop a branch from opening. Anything
  // it could not remove is simply still in Trash next time.
  await purgeExpiredTrash(vault, Date.now(), retentionDays).catch((error: unknown) => {
    console.error("Could not clear expired trash:", error);
  });
  return { vault, recovery };
}

interface DiskEncFile {
  folderPath: string;
  fileName: string;
  private?: boolean;
}

function diskNotePath(rootPath: string, file: DiskEncFile): string {
  return file.private
    ? path.join(rootPath, DRIFTLEAF_DIR, "notes", file.fileName)
    : legacyNotePath(rootPath, file);
}

// Recursively finds every `*.enc` file under the vault root (skipping the .driftleaf config
// dir), keyed by its full "<folderPath>/<fileName>" location.
async function scanEncFiles(
  rootPath: string,
  dir: string,
  results: Map<string, DiskEncFile>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name === DRIFTLEAF_DIR) continue;
      await scanEncFiles(rootPath, path.join(dir, entry.name), results);
    } else if (entry.isFile() && entry.name.endsWith(".enc")) {
      const relFolder = path.relative(rootPath, dir).split(path.sep).join("/");
      const folderPath = relFolder === "." ? "" : relFolder;
      results.set(`${folderPath}/${entry.name}`, { folderPath, fileName: entry.name });
    }
  }
}

// Cross-checks the manifest against what's actually on disk and self-heals mismatches left
// by a crash between a file write and its manifest update (see writeNote/moveNote/deleteNote
// for the operations this covers), and migrates legacy notes from named paths to opaque-ID
// paths. Runs automatically on every unlock.
export async function reconcileVault(vault: Vault): Promise<VaultRecoveryReport> {
  const onDisk = new Map<string, DiskEncFile>();
  await scanEncFiles(vault.rootPath, vault.rootPath, onDisk);
  const privateNotesPath = path.join(vault.rootPath, DRIFTLEAF_DIR, "notes");
  await mkdir(privateNotesPath, { recursive: true });
  for (const entry of await readdir(privateNotesPath, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".enc")) {
      onDisk.set(`@private/${entry.name}`, {
        folderPath: "",
        fileName: entry.name,
        private: true,
      });
    }
  }

  const report: VaultRecoveryReport = {
    renamedLegacy: [],
    removedDangling: [],
    recoveredOrphans: [],
  };
  const claimed = new Set<string>();
  const survivors: NoteMeta[] = [];

  for (const meta of vault.manifest.notes) {
    const privateName = `${meta.id}.enc`;
    const privateKey = `@private/${privateName}`;
    const oldName = meta.fileName ?? `${meta.id}.enc`;
    const legacyKey = `${meta.folderPath}/${oldName}`;
    const privatePath = notePath(vault.rootPath, meta);
    if (!onDisk.has(privateKey) && onDisk.has(legacyKey)) {
      await mkdir(path.dirname(privatePath), { recursive: true });
      await rename(legacyNotePath(vault.rootPath, { ...meta, fileName: oldName }), privatePath);
      onDisk.delete(legacyKey);
      onDisk.set(privateKey, { folderPath: "", fileName: privateName, private: true });
      await pruneEmptyLegacyFolders(vault.rootPath, meta.folderPath);
      report.renamedLegacy.push(meta.id);
    }
    if (!onDisk.has(privateKey)) {
      report.removedDangling.push(meta.id);
      continue;
    }
    claimed.add(privateKey);
    meta.fileName = privateName;
    survivors.push(meta);
  }

  for (const folder of vault.manifest.folders) {
    await pruneEmptyLegacyFolders(vault.rootPath, folder);
  }

  // Trashed notes still own their encrypted file. Claim those files so the orphan pass below
  // does not "recover" them as new notes, and drop any Trash entry whose file is gone.
  // A copy of Driftleaf from before Trash existed does not know to claim them, so it will
  // have recovered each trashed file as a live "Recovered note" with the same ID; in that
  // case the live note wins and takes its real title and folder back from the Trash entry.
  const survivorsById = new Map(survivors.map((note) => [note.id, note]));
  const liveDatabaseIds = new Set(databasesFor(vault).map((database) => database.id));
  const keptTrash: TrashEntry[] = [];
  for (const entry of trashFor(vault)) {
    if (entry.kind === "note") {
      const privateKey = `@private/${entry.meta.id}.enc`;
      const live = survivorsById.get(entry.meta.id);
      if (live) {
        if (live.title === "Recovered note") {
          live.title = entry.meta.title;
          live.folderPath = entry.meta.folderPath;
        }
        continue;
      }
      if (!onDisk.has(privateKey)) continue;
      claimed.add(privateKey);
    } else {
      if (liveDatabaseIds.has(entry.meta.id)) continue;
      try {
        await access(databasePath(vault, entry.meta.id));
      } catch {
        continue;
      }
    }
    keptTrash.push(entry);
  }
  const trashChanged = keptTrash.length !== trashFor(vault).length;
  vault.manifest.trash = keptTrash;

  for (const [key, { folderPath, fileName, private: isPrivate }] of onDisk) {
    if (claimed.has(key)) continue;
    const id = isPrivate && /^[0-9a-f-]{36}\.enc$/i.test(fileName)
      ? fileName.slice(0, -".enc".length)
      : randomUUID();
    if (!(isPrivate && /^[0-9a-f-]{36}\.enc$/i.test(fileName))) {
      // The file is not where a note with this ID is read from. Move it there, or the
      // recovered note would be listed but unreadable and "recovered" again on every unlock.
      try {
        const from = isPrivate
          ? path.join(privateNotesPath, fileName)
          : legacyNotePath(vault.rootPath, { folderPath, fileName });
        await rename(from, notePath(vault.rootPath, { id }));
        await pruneEmptyLegacyFolders(vault.rootPath, folderPath);
      } catch {
        continue;
      }
    }
    survivors.push({
      id,
      title: isPrivate ? "Recovered note" : titleFromFileName(fileName),
      folderPath: isPrivate ? "" : folderPath,
      fileName: `${id}.enc`,
      updatedAt: Date.now(),
    });
    report.recoveredOrphans.push(id);
  }

  vault.manifest.notes = survivors;
  const validNoteIds = new Set(survivors.map((note) => note.id));
  const validDatabaseIds = new Set(databasesFor(vault).map((database) => database.id));
  const previousCanvas = vault.manifest.canvasItems ?? [];
  vault.manifest.canvasItems = previousCanvas.filter((item) =>
    item.kind === "note" ? validNoteIds.has(item.targetId) : validDatabaseIds.has(item.targetId),
  );
  for (const canvas of vault.manifest.canvases ?? []) {
    canvas.items = canvas.items.filter((item) =>
      item.kind === "note" ? validNoteIds.has(item.targetId) : validDatabaseIds.has(item.targetId),
    );
  }
  const canvasChanged = vault.manifest.canvasItems.length !== previousCanvas.length;

  if (!isEmptyReport(report) || canvasChanged || trashChanged) {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  }

  return report;
}

async function pruneEmptyLegacyFolders(rootPath: string, folderPath: string): Promise<void> {
  const parts = folderPath.split("/").filter(Boolean);
  while (parts.length > 0) {
    const folder = path.join(rootPath, ...parts);
    try {
      await rmdir(folder);
    } catch (err) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((err as NodeJS.ErrnoException).code ?? "")) {
        throw err;
      }
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") break;
    }
    parts.pop();
  }
}

async function scanVaultFiles(rootPath: string): Promise<{
  encryptedFiles: Map<string, DiskEncFile>;
  temporaryFiles: number;
}> {
  const encryptedFiles = new Map<string, DiskEncFile>();
  let temporaryFiles = 0;

  async function scanDirectory(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name !== DRIFTLEAF_DIR) await scanDirectory(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        if (entry.name.includes(".tmp-")) temporaryFiles++;
        if (entry.name.endsWith(".enc")) {
          const folderPath = path.relative(rootPath, dir).split(path.sep).join("/");
          encryptedFiles.set(`${folderPath === "." ? "" : folderPath}/${entry.name}`, {
            folderPath: folderPath === "." ? "" : folderPath,
            fileName: entry.name,
          });
        }
      }
    }
  }

  await scanDirectory(rootPath);
  const privateNotesPath = path.join(rootPath, DRIFTLEAF_DIR, "notes");
  try {
    const entries = await readdir(privateNotesPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.includes(".tmp-")) temporaryFiles++;
      if (entry.name.endsWith(".enc")) {
        encryptedFiles.set(`@private/${entry.name}`, {
          folderPath: "",
          fileName: entry.name,
          private: true,
        });
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return { encryptedFiles, temporaryFiles };
}

function validManifestNote(value: unknown): value is NoteMeta {
  if (!value || typeof value !== "object") return false;
  const note = value as Partial<NoteMeta>;
  return (
    typeof note.id === "string" &&
    typeof note.title === "string" &&
    typeof note.folderPath === "string" &&
    (note.fileName === undefined || typeof note.fileName === "string") &&
    typeof note.updatedAt === "number"
  );
}

function validDatabaseMeta(value: unknown): value is DatabaseMeta {
  if (!value || typeof value !== "object") return false;
  const database = value as Partial<DatabaseMeta>;
  return (
    typeof database.id === "string" &&
    /^[0-9a-f-]{36}$/i.test(database.id) &&
    typeof database.title === "string" &&
    typeof database.folderPath === "string" &&
    typeof database.updatedAt === "number"
  );
}

async function inspectVaultData(
  rootPath: string,
  key: Buffer,
  manifest: Manifest,
): Promise<VaultHealthReport> {
  const checks: VaultHealthCheck[] = [];
  const addCheck = (name: string, status: VaultHealthCheck["status"], details: string) => {
    checks.push({ name, status, details });
  };

  const canaryValid = await (async () => {
    try {
      const config: unknown = JSON.parse(await readFile(configPath(rootPath), "utf-8"));
      const canary = await readFile(canaryPath(rootPath));
      const decrypted = decrypt(unpackPayload(canary), key);
      return (
        !!config &&
        typeof config === "object" &&
        ((config as { version?: unknown }).version === 1 ||
          (config as { version?: unknown }).version === 2) &&
        decrypted.toString("utf-8") === CANARY_TEXT
      );
    } catch {
      return false;
    }
  })();
  addCheck(
    "Branch metadata and key check",
    canaryValid ? "ok" : "error",
    canaryValid
      ? "Branch configuration and encrypted key check are readable."
      : "Branch configuration or encrypted key check is missing, invalid, or damaged.",
  );

  const manifestValid = await readManifestStrict(rootPath, key)
    .then(
      (onDiskManifest) =>
        onDiskManifest.notes.every(validManifestNote) &&
        onDiskManifest.folders.every((folder) => typeof folder === "string"),
    )
    .catch(() => false);
  addCheck(
    "Branch index",
    manifestValid ? "ok" : "error",
    manifestValid
      ? `${manifest.notes.length} note entries and ${manifest.folders.length} folders are indexed.`
      : "The branch index is missing, unreadable, or has an invalid structure.",
  );
  if (!manifestValid) {
    return { checkedAt: Date.now(), checks };
  }

  let disk: Awaited<ReturnType<typeof scanVaultFiles>>;
  try {
    disk = await scanVaultFiles(rootPath);
  } catch (error) {
    addCheck(
      "Encrypted files",
      "error",
      `Could not scan the branch folder: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { checkedAt: Date.now(), checks };
  }

  const expected = new Set<string>();
  let invalidEntries = 0;
  let missingFiles = 0;
  for (const note of manifest.notes) {
    if (!validManifestNote(note)) {
      invalidEntries++;
      continue;
    }
    const fileName = note.fileName ?? `${note.id}.enc`;
    if (
      path.basename(fileName) !== fileName ||
      !fileName.endsWith(".enc") ||
      !/^[0-9a-f-]{36}$/i.test(note.id)
    ) {
      invalidEntries++;
      continue;
    }
    try {
      validateFolderPath(note.folderPath);
    } catch {
      invalidEntries++;
      continue;
    }
    const privateKey = `@private/${note.id}.enc`;
    const legacyKey = `${note.folderPath}/${fileName}`;
    const fileKey = disk.encryptedFiles.has(privateKey) ? privateKey : legacyKey;
    expected.add(fileKey);
    if (!disk.encryptedFiles.has(fileKey)) {
      missingFiles++;
    }
  }

  const trashedEntries = manifest.trash ?? [];
  for (const entry of trashedEntries) {
    if (entry.kind === "note") expected.add(`@private/${entry.meta.id}.enc`);
  }

  const orphanFiles = [...disk.encryptedFiles.keys()].filter((file) => !expected.has(file)).length;
  let unreadableFiles = 0;
  for (const file of disk.encryptedFiles.values()) {
    try {
      const bytes = await readFile(diskNotePath(rootPath, file));
      decodeStrictUtf8(decrypt(unpackPayload(bytes), key));
    } catch {
      unreadableFiles++;
    }
  }
  const integrityStatus =
    invalidEntries > 0 || missingFiles > 0 || unreadableFiles > 0 ? "error" : "ok";
  addCheck(
    "Encrypted note contents",
    integrityStatus,
    invalidEntries + missingFiles + unreadableFiles === 0
      ? `All ${disk.encryptedFiles.size} encrypted note file(s) decrypt successfully.`
      : `${invalidEntries} invalid index entries, ${missingFiles} missing note files, and ${unreadableFiles} unreadable or damaged encrypted file(s).`,
  );
  addCheck(
    "Unindexed encrypted files",
    orphanFiles > 0 ? "warning" : "ok",
    orphanFiles > 0
      ? `${orphanFiles} encrypted file(s) are not listed in the manifest and may be recoverable on the next unlock.`
      : "All encrypted note files are represented in the manifest.",
  );
  addCheck(
    "Incomplete-write leftovers",
    disk.temporaryFiles > 0 ? "warning" : "ok",
    disk.temporaryFiles > 0
      ? `${disk.temporaryFiles} temporary file(s) remain in the branch folder.`
      : "No temporary write files were found.",
  );

  const databaseMetas = manifest.databases ?? [];
  let invalidDatabases = 0;
  let unreadableDatabases = 0;
  const expectedDatabaseFiles = new Set<string>();
  for (const database of databaseMetas) {
    if (!validDatabaseMeta(database)) {
      invalidDatabases++;
      continue;
    }
    const filePath = databaseFilePath(rootPath, database.id);
    expectedDatabaseFiles.add(`${database.id}.db.enc`);
    try {
      const bytes = await readFile(filePath);
      const value: unknown = JSON.parse(decrypt(unpackPayload(bytes), key).toString("utf-8"));
      if (
        !value ||
        typeof value !== "object" ||
        !Array.isArray((value as DatabaseData).properties) ||
        !Array.isArray((value as DatabaseData).rows)
      ) {
        throw new Error("Invalid database structure");
      }
      const data = value as DatabaseData;
      validateDatabaseProperties(data.properties);
      validateDatabaseRows(data.properties, data.rows);
    } catch {
      unreadableDatabases++;
    }
  }

  for (const entry of trashedEntries) {
    if (entry.kind === "database") expectedDatabaseFiles.add(`${entry.meta.id}.db.enc`);
  }

  const { orphanDatabaseFiles, metadataTempFiles } = await readdir(
    path.join(rootPath, DRIFTLEAF_DIR),
    { withFileTypes: true },
  )
    .then((entries) => ({
      orphanDatabaseFiles: entries.filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith(".db.enc") &&
          !expectedDatabaseFiles.has(entry.name),
      ).length,
      metadataTempFiles: entries.filter((entry) => entry.isFile() && entry.name.includes(".tmp-"))
        .length,
    }))
    .catch(() => ({ orphanDatabaseFiles: databaseMetas.length, metadataTempFiles: 0 }));
  const databaseStatus =
    invalidDatabases > 0 || unreadableDatabases > 0
      ? "error"
      : orphanDatabaseFiles > 0
        ? "warning"
        : "ok";
  addCheck(
    "Encrypted databases",
    databaseStatus,
    invalidDatabases + unreadableDatabases + orphanDatabaseFiles === 0
      ? `${databaseMetas.length} database(s) decrypt and validate successfully.`
      : `${invalidDatabases} invalid metadata entries, ${unreadableDatabases} unreadable databases, and ${orphanDatabaseFiles} unindexed database file(s).`,
  );
  if (metadataTempFiles > 0) {
    addCheck(
      "Database write leftovers",
      "warning",
      `${metadataTempFiles} temporary file(s) remain in the branch metadata folder.`,
    );
  }

  const attachmentMetas = manifest.attachments ?? [];
  let damagedAttachments = 0;
  for (const attachment of attachmentMetas) {
    try {
      const layout = attachmentChunkLayout(attachment);
      if (layout) {
        // The same reader the app uses, so a chunk that is missing, swapped, the wrong size or
        // out of line with the manifest is reported exactly as opening it would fail.
        await forEachAttachmentChunk(rootPath, key, attachment, layout, () => {});
        const files = await readdir(path.dirname(attachmentChunkPath(rootPath, attachment.id, 0)));
        if (files.length !== layout.count) throw new Error("unexpected chunk files");
      } else {
        const bytes = await readFile(attachmentPath(rootPath, attachment.id));
        decrypt(unpackPayload(bytes), key);
      }
    } catch {
      damagedAttachments++;
    }
  }
  const expectedAttachmentFiles = new Set(
    attachmentMetas.flatMap((item) =>
      item.chunkCount && item.chunkCount > 0
        ? [`${item.id}.chunks`]
        : [`${item.id}.enc`],
    ),
  );
  const orphanAttachmentFiles = await readdir(path.join(rootPath, DRIFTLEAF_DIR, "attachments"), {
    withFileTypes: true,
  })
    .then(
      (entries) =>
        entries.filter((entry) => {
          if (entry.isFile() && entry.name.endsWith(".enc")) {
            return !expectedAttachmentFiles.has(entry.name);
          }
          if (entry.isDirectory() && entry.name.endsWith(".chunks")) {
            return !expectedAttachmentFiles.has(entry.name);
          }
          return false;
        }).length,
    )
    .catch(() => 0);
  addCheck(
    "Encrypted attachments",
    damagedAttachments > 0 ? "error" : orphanAttachmentFiles > 0 ? "warning" : "ok",
    damagedAttachments + orphanAttachmentFiles === 0
      ? `${attachmentMetas.length} attachment(s) decrypt successfully.`
      : `${damagedAttachments} missing or damaged attachment(s) and ${orphanAttachmentFiles} unindexed attachment file(s).`,
  );
  if (trashedEntries.length > 0) {
    addCheck(
      "Trash",
      "ok",
      `${trashedEntries.length} deleted item(s) are held in Trash and can be restored.`,
    );
  }
  return { checkedAt: Date.now(), checks };
}

export async function inspectVault(vault: Vault): Promise<VaultHealthReport> {
  const manifest = await readManifest(vault.rootPath, vault.key);
  return inspectVaultData(vault.rootPath, vault.key, manifest);
}

export async function verifyVaultBackup(
  rootPath: string,
  passphrase: string,
): Promise<VaultHealthReport> {
  const config = await readVaultConfig(rootPath, "Backup");
  let key: Buffer;
  try {
    key = await dataKeyFromConfig(config, passphrase);
  } catch {
    throw new Error("Backup passphrase is incorrect or its key check is damaged");
  }

  try {
    const canary = decrypt(unpackPayload(await readFile(canaryPath(rootPath))), key);
    if (canary.toString("utf-8") !== CANARY_TEXT) throw new Error("Key check did not match");
  } catch {
    key.fill(0);
    throw new Error("Backup passphrase is incorrect or its key check is damaged");
  }

  try {
    const manifest = await readManifest(rootPath, key);
    return await inspectVaultData(rootPath, key, manifest);
  } finally {
    key.fill(0);
  }
}

// Which databases each trashed database links to through its relation properties. A trashed
// database cannot go through readDatabase() (that only serves live ones), so its file is
// read directly. An unreadable file reports no links: it cannot be restored anyway.
async function trashedDatabaseLinks(
  vault: Vault,
): Promise<Array<{ id: string; title: string; targets: Set<string> }>> {
  const links: Array<{ id: string; title: string; targets: Set<string> }> = [];
  for (const entry of trashFor(vault)) {
    if (entry.kind !== "database") continue;
    const targets = new Set<string>();
    try {
      const bytes = await readFile(databasePath(vault, entry.meta.id));
      const parsed = JSON.parse(decrypt(unpackPayload(bytes), vault.key).toString("utf-8")) as {
        properties?: DatabaseProperty[];
      };
      for (const property of parsed.properties ?? []) {
        if (typeof property?.relationDatabaseId === "string") {
          targets.add(property.relationDatabaseId);
        }
      }
    } catch {
      // Reported by the health check; nothing to protect here.
    }
    links.push({ id: entry.meta.id, title: entry.meta.title, targets });
  }
  return links;
}

// Relations must never dangle, including across Trash: a database that something in Trash
// still links to cannot be deleted or purged on its own, or restoring the linking database
// later would bring back a relation to nothing.
async function assertNotLinkedFromTrash(
  vault: Vault,
  ids: Set<string>,
  ignore: Set<string> = new Set(),
): Promise<void> {
  for (const trashed of await trashedDatabaseLinks(vault)) {
    if (ids.has(trashed.id) || ignore.has(trashed.id)) continue;
    if ([...trashed.targets].some((target) => ids.has(target))) {
      throw new Error(
        `A database in Trash, "${trashed.title}", links to this. Restore it or delete it permanently first`,
      );
    }
  }
}

function trashFor(vault: Vault): TrashEntry[] {
  vault.manifest.trash ??= [];
  return vault.manifest.trash;
}

function validTrashEntry(value: unknown): value is TrashEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<TrashEntry>;
  if (typeof entry.deletedAt !== "number" || !Number.isFinite(entry.deletedAt)) return false;
  if (entry.kind === "note") {
    return validManifestNote(entry.meta) && /^[0-9a-f-]{36}$/i.test(entry.meta.id);
  }
  return entry.kind === "database" && validDatabaseMeta(entry.meta);
}

export function listTrash(vault: Vault, retentionDays = 30): TrashItem[] {
  const retentionMs = retentionDays * 24 * 60 * 60 * 1000;
  return trashFor(vault)
    .map((entry) => ({
      kind: entry.kind,
      id: entry.meta.id,
      title: entry.meta.title,
      folderPath: entry.meta.folderPath,
      deletedAt: entry.deletedAt,
      expiresAt: entry.deletedAt + retentionMs,
    }))
    .sort((a, b) => b.deletedAt - a.deletedAt);
}

// Puts a trashed note or database back where it was. The folder it came from may have been
// deleted since, so every folder on its path is registered again in the same manifest write.
// Databases deleted together (a folder delete) can link to each other, so restoring one also
// restores every trashed database it links to, directly or indirectly, in that same write.
// Returns everything that was restored, the requested item first.
export async function restoreTrashItem(
  vault: Vault,
  kind: TrashItem["kind"],
  id: string,
): Promise<Array<{ kind: "note"; meta: NoteMeta } | { kind: "database"; meta: DatabaseMeta }>> {
  const trash = trashFor(vault);
  const requested = trash.find((entry) => entry.kind === kind && entry.meta.id === id);
  if (!requested) throw new Error("That item is no longer in Trash");

  const restoring: TrashEntry[] = [requested];
  if (requested.kind === "database") {
    const links = await trashedDatabaseLinks(vault);
    const liveIds = new Set(databasesFor(vault).map((database) => database.id));
    const queue = [id];
    const seen = new Set(queue);
    while (queue.length > 0) {
      const currentId = queue.pop()!;
      for (const target of links.find((link) => link.id === currentId)?.targets ?? []) {
        if (liveIds.has(target) || seen.has(target)) continue;
        const linked = trash.find(
          (entry) => entry.kind === "database" && entry.meta.id === target,
        );
        if (!linked) {
          throw new Error(
            "This database links to another database that no longer exists, so it cannot be restored",
          );
        }
        seen.add(target);
        queue.push(target);
        restoring.push(linked);
      }
    }
  }

  for (const entry of restoring) {
    validateFolderPath(entry.meta.folderPath);
    try {
      await access(
        entry.kind === "note"
          ? notePath(vault.rootPath, entry.meta)
          : databasePath(vault, entry.meta.id),
      );
    } catch {
      throw new Error(`The encrypted file for "${entry.meta.title}" is missing, so it cannot be restored`);
    }
  }

  const previousFolders = vault.manifest.folders;
  const previousNotes = vault.manifest.notes;
  const previousDatabases = databasesFor(vault);
  const folders = [...previousFolders];
  for (const entry of restoring) {
    let current = "";
    for (const part of entry.meta.folderPath.split("/").filter(Boolean)) {
      current = current ? `${current}/${part}` : part;
      if (!folders.includes(current)) folders.push(current);
    }
  }
  vault.manifest.trash = trash.filter((entry) => !restoring.includes(entry));
  vault.manifest.folders = folders;
  vault.manifest.notes = [
    ...previousNotes,
    ...restoring.flatMap((entry) => (entry.kind === "note" ? [entry.meta] : [])),
  ];
  vault.manifest.databases = [
    ...previousDatabases,
    ...restoring.flatMap((entry) => (entry.kind === "database" ? [entry.meta] : [])),
  ];
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    vault.manifest.trash = trash;
    vault.manifest.folders = previousFolders;
    vault.manifest.notes = previousNotes;
    vault.manifest.databases = previousDatabases;
    throw error;
  }
  return restoring.map((entry) =>
    entry.kind === "note"
      ? { kind: "note" as const, meta: entry.meta }
      : { kind: "database" as const, meta: entry.meta },
  );
}

// Permanently removes every Trash entry `shouldPurge` selects. Same ordering as every other
// destructive step in this file: the manifest forgets the entries first, then the encrypted
// files are removed, so a crash in between leaves stray ciphertext (reported by the health
// check, recovered by reconcile for notes) and never an entry pointing at nothing.
async function purgeTrashEntries(
  vault: Vault,
  shouldPurge: (entry: TrashEntry) => boolean,
): Promise<number> {
  const previous = trashFor(vault);
  const purged = previous.filter(shouldPurge);
  if (purged.length === 0) return 0;
  vault.manifest.trash = previous.filter((entry) => !purged.includes(entry));
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    vault.manifest.trash = previous;
    throw error;
  }
  await Promise.all(
    purged.map(async (entry) => {
      await rm(
        entry.kind === "note"
          ? notePath(vault.rootPath, entry.meta)
          : databasePath(vault, entry.meta.id),
        { force: true },
      );
      if (entry.kind === "note") {
        await rm(noteHistoryPath(vault.rootPath, entry.meta.id), { recursive: true, force: true });
      }
    }),
  );
  return purged.length;
}

export async function purgeTrashItem(
  vault: Vault,
  kind: TrashItem["kind"],
  id: string,
): Promise<void> {
  if (kind === "database") await assertNotLinkedFromTrash(vault, new Set([id]));
  const removed = await purgeTrashEntries(
    vault,
    (entry) => entry.kind === kind && entry.meta.id === id,
  );
  if (removed === 0) throw new Error("That item is no longer in Trash");
}

export function emptyTrash(vault: Vault): Promise<number> {
  return purgeTrashEntries(vault, () => true);
}

// Retention sweep, run on unlock. A database that a not-yet-expired trashed database still
// links to is kept until that one expires too (see assertNotLinkedFromTrash).
export async function purgeExpiredTrash(
  vault: Vault,
  now = Date.now(),
  retentionDays = 30,
): Promise<number> {
  const retentionMs = retentionDays * 24 * 60 * 60 * 1000;
  const expired = (entry: TrashEntry) => entry.deletedAt + retentionMs <= now;
  const trash = trashFor(vault);
  if (!trash.some(expired)) return 0;
  const keptIds = new Set(
    trash.filter((entry) => entry.kind === "database" && !expired(entry)).map((e) => e.meta.id),
  );
  const protectedIds = new Set<string>();
  if (keptIds.size > 0) {
    const links = await trashedDatabaseLinks(vault);
    const queue = [...keptIds];
    while (queue.length > 0) {
      const currentId = queue.pop()!;
      for (const target of links.find((link) => link.id === currentId)?.targets ?? []) {
        if (keptIds.has(target) || protectedIds.has(target)) continue;
        protectedIds.add(target);
        queue.push(target);
      }
    }
  }
  return purgeTrashEntries(
    vault,
    (entry) => expired(entry) && !(entry.kind === "database" && protectedIds.has(entry.meta.id)),
  );
}

// ---------------------------------------------------------------------------------------
// Attachments: arbitrary files (images, PDFs, ...) encrypted with the branch key under
// .driftleaf/attachments/<id>.enc. Notes refer to one as `attachment:<id>` in an ordinary
// Markdown image or link, so the note text stays portable and the bytes never sit in a note.
// ---------------------------------------------------------------------------------------

export const ATTACHMENT_MAX_BYTES = 512 * 1024 * 1024;
export const ATTACHMENT_CHUNK_BYTES = 4 * 1024 * 1024;
// An attachment is added the moment it is pasted, but the note that refers to it is only
// saved a moment later (or not at all if that save fails and is retried). Cleanup therefore
// never touches anything this recent.
export const ATTACHMENT_UNUSED_GRACE_MS = 24 * 60 * 60 * 1000;
const ATTACHMENT_REFERENCE = /attachment:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

function attachmentsFor(vault: Vault): AttachmentMeta[] {
  vault.manifest.attachments ??= [];
  return vault.manifest.attachments;
}

function attachmentPath(rootPath: string, id: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid attachment ID");
  return path.join(rootPath, DRIFTLEAF_DIR, "attachments", `${id}.enc`);
}

function attachmentChunkPath(rootPath: string, id: string, index: number): string {
  if (!/^[0-9a-f-]{36}$/i.test(id) || !Number.isInteger(index) || index < 0) {
    throw new Error("Invalid attachment chunk");
  }
  return path.join(rootPath, DRIFTLEAF_DIR, "attachments", `${id}.chunks`, `${index}.enc`);
}

// chunkFormat of attachments whose chunks are authenticated together with their position
// (see attachmentChunkAad). Attachments saved before that have no chunkFormat and are still
// read, with empty associated data. The Rust core (attachments.rs) does the same.
export const ATTACHMENT_CHUNK_FORMAT_BOUND = 2;

interface AttachmentChunkLayout {
  count: number;
  chunkSize: number;
  size: number;
  bound: boolean;
}

// The one place a chunked attachment's metadata is checked, for reading it and for the
// health check alike. Null means a single-file attachment.
function attachmentChunkLayout(meta: AttachmentMeta): AttachmentChunkLayout | null {
  if (!meta.chunkCount || meta.chunkCount <= 0) return null;
  const { chunkCount: count, chunkSize, size } = meta;
  // The exact count rules out a chunk file that was dropped or added, and the size cap keeps
  // a damaged `size` from driving a huge allocation.
  if (
    !Number.isInteger(count) ||
    !Number.isInteger(chunkSize) ||
    !Number.isInteger(size) ||
    !chunkSize ||
    chunkSize <= 0 ||
    size <= 0 ||
    size > ATTACHMENT_MAX_BYTES ||
    count !== Math.ceil(size / chunkSize)
  ) {
    throw new Error("This attachment's chunk metadata is invalid");
  }
  let bound = false;
  if (meta.chunkFormat !== undefined && meta.chunkFormat !== null) {
    if (meta.chunkFormat !== ATTACHMENT_CHUNK_FORMAT_BOUND) {
      throw new Error("This attachment was saved by a newer version of Driftleaf");
    }
    bound = true;
  }
  return { count, chunkSize: chunkSize as number, size, bound };
}

function attachmentChunkAad(id: string, index: number, layout: AttachmentChunkLayout): Buffer {
  return Buffer.from(
    `driftleaf-attachment-chunk-v2:${id.toLowerCase()}:${index}:${layout.count}:${layout.size}`,
    "utf-8",
  );
}

// Decrypts a chunked attachment chunk by chunk, handing each to `sink`, so a caller that only
// needs to know it is intact never holds all of it. Every chunk must authenticate (for a bound
// attachment, in its own position) and be exactly chunkSize bytes except the last.
async function forEachAttachmentChunk(
  rootPath: string,
  key: Buffer,
  meta: AttachmentMeta,
  layout: AttachmentChunkLayout,
  sink: (chunk: Buffer) => void,
): Promise<void> {
  for (let index = 0; index < layout.count; index++) {
    const bytes = await readFile(attachmentChunkPath(rootPath, meta.id, index));
    const chunk = decrypt(
      unpackPayload(bytes),
      key,
      layout.bound ? attachmentChunkAad(meta.id, index, layout) : undefined,
    );
    const expected =
      index + 1 === layout.count ? layout.size - index * layout.chunkSize : layout.chunkSize;
    if (chunk.length !== expected) throw new Error("chunk size mismatch");
    sink(chunk);
  }
}

function validAttachmentMeta(value: unknown): value is AttachmentMeta {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<AttachmentMeta>;
  return (
    typeof item.id === "string" &&
    /^[0-9a-f-]{36}$/i.test(item.id) &&
    typeof item.name === "string" &&
    typeof item.mimeType === "string" &&
    typeof item.size === "number" &&
    typeof item.createdAt === "number"
  );
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

// Makes one path segment safe on Windows, macOS, and Linux at once: no separators, no
// characters NTFS rejects, no trailing dots or spaces, no device names.
export function safeSegment(value: string, fallback: string): string {
  const trimmed = value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/[. ]+$/g, "")
    .trim();
  const shortened = truncateWhole(trimmed, 100).replace(/[. ]+$/g, "");
  if (!shortened) return fallback;
  return WINDOWS_RESERVED.test(shortened) ? `${shortened}_` : shortened;
}

// The branch's folder name, made safe to embed in a file name, so a backup or export says
// which branch it came from.
export function branchLabel(rootPath: string): string {
  return safeSegment(path.basename(rootPath), "branch").replaceAll(" ", "-");
}

// Shortens a string to at most `max` UTF-16 units without cutting a character in half.
// A plain .slice() can end on the first half of a surrogate pair (an emoji, say); that lone
// half is not valid Unicode, and a manifest containing one cannot be parsed by strict JSON
// readers, the Rust port of this engine among them.
export function truncateWhole(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

// The original filename is only ever shown to the user and offered as a default when saving
// a copy; it is never used as a path inside the branch. Strip anything that could still
// make it one when it is suggested to a save dialog or written by an export.
function cleanAttachmentName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = truncateWhole(base.replace(/[\u0000-\u001f<>:"|?*]/g, "").trim(), 200);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "attachment";
}

function cleanMimeType(mimeType: string): string {
  return /^[a-z0-9][a-z0-9.+-]{0,60}\/[a-z0-9][a-z0-9.+-]{0,60}$/i.test(mimeType)
    ? mimeType.toLowerCase()
    : "application/octet-stream";
}

export function listAttachments(vault: Vault): AttachmentMeta[] {
  return attachmentsFor(vault);
}

// File first, manifest second (the same "disk first" order as createNote): a crash between
// the two leaves an unindexed ciphertext file the health check reports, never an index
// entry for bytes that were not written.
export async function addAttachment(
  vault: Vault,
  name: string,
  mimeType: string,
  data: Buffer,
): Promise<AttachmentMeta> {
  if (typeof name !== "string" || typeof mimeType !== "string") {
    throw new Error("Invalid attachment");
  }
  if (data.length === 0) throw new Error("That file is empty");
  if (data.length > ATTACHMENT_MAX_BYTES) {
    throw new Error(
      `Attachments can be at most ${Math.floor(ATTACHMENT_MAX_BYTES / (1024 * 1024))} MB`,
    );
  }
  const meta: AttachmentMeta = {
    id: randomUUID(),
    name: cleanAttachmentName(name),
    mimeType: cleanMimeType(mimeType),
    size: data.length,
    createdAt: Date.now(),
  };
  const useChunks = data.length > ATTACHMENT_CHUNK_BYTES;
  if (useChunks) {
    meta.chunkSize = ATTACHMENT_CHUNK_BYTES;
    meta.chunkCount = Math.ceil(data.length / ATTACHMENT_CHUNK_BYTES);
    meta.chunkFormat = ATTACHMENT_CHUNK_FORMAT_BOUND;
  }
  await mkdir(path.join(vault.rootPath, DRIFTLEAF_DIR, "attachments"), { recursive: true });
  try {
    if (useChunks) {
      const layout = attachmentChunkLayout(meta)!;
      await mkdir(path.dirname(attachmentChunkPath(vault.rootPath, meta.id, 0)), {
        recursive: true,
      });
      for (let index = 0; index < layout.count; index++) {
        const start = index * ATTACHMENT_CHUNK_BYTES;
        const chunk = data.subarray(start, Math.min(start + ATTACHMENT_CHUNK_BYTES, data.length));
        const chunkPath = attachmentChunkPath(vault.rootPath, meta.id, index);
        await writeFileAtomic(
          chunkPath,
          packPayload(encrypt(chunk, vault.key, attachmentChunkAad(meta.id, index, layout))),
        );
      }
    } else {
      await writeFileAtomic(
        attachmentPath(vault.rootPath, meta.id),
        packPayload(encrypt(data, vault.key)),
      );
    }
  } catch (error) {
    // Nothing indexes chunks already written, so nothing would ever remove them.
    if (useChunks) {
      await rm(path.dirname(attachmentChunkPath(vault.rootPath, meta.id, 0)), {
        recursive: true,
        force: true,
      }).catch(() => {});
    }
    throw error;
  }
  const attachments = attachmentsFor(vault);
  attachments.push(meta);
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    attachments.splice(attachments.indexOf(meta), 1);
    if (useChunks) {
      await rm(path.dirname(attachmentChunkPath(vault.rootPath, meta.id, 0)), {
        recursive: true,
        force: true,
      }).catch(() => {});
    } else {
      await rm(attachmentPath(vault.rootPath, meta.id), { force: true }).catch(() => {});
    }
    throw error;
  }
  return meta;
}

export async function readAttachment(
  vault: Vault,
  id: string,
): Promise<{ meta: AttachmentMeta; data: Buffer }> {
  const meta = attachmentsFor(vault).find((item) => item.id === id);
  if (!meta) throw new Error("Attachment not found");
  const layout = attachmentChunkLayout(meta);
  if (layout) {
    const chunks: Buffer[] = [];
    try {
      await forEachAttachmentChunk(vault.rootPath, vault.key, meta, layout, (chunk) =>
        chunks.push(chunk),
      );
      return { meta, data: Buffer.concat(chunks, meta.size) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("This attachment's encrypted chunk is missing", { cause: error });
      }
      throw new Error("Attachment is corrupted and cannot be decrypted", { cause: error });
    }
  } else {
    let bytes: Buffer;
    try {
      bytes = await readFile(attachmentPath(vault.rootPath, id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("This attachment's encrypted file is missing", { cause: error });
      }
      throw error;
    }
    try {
      return { meta, data: decrypt(unpackPayload(bytes), vault.key) };
    } catch {
      throw new Error("Attachment is corrupted and cannot be decrypted");
    }
  }
}

// Attachments no note refers to. Trashed notes count as referring (restoring one must bring
// its images back with it), and recently added attachments are never reported (see
// ATTACHMENT_UNUSED_GRACE_MS). If any note cannot be read this throws rather than guess:
// treating an unreadable note as "refers to nothing" could delete its attachments.
export async function findUnusedAttachments(
  vault: Vault,
  now = Date.now(),
): Promise<AttachmentMeta[]> {
  const attachments = attachmentsFor(vault);
  if (attachments.length === 0) return [];
  const referenced = new Set<string>();
  const noteFiles = [
    ...vault.manifest.notes,
    ...trashFor(vault).flatMap((entry) => (entry.kind === "note" ? [entry.meta] : [])),
  ];
  for (const meta of noteFiles) {
    let content: string;
    try {
      const bytes = await readFile(notePath(vault.rootPath, meta));
      content = decrypt(unpackPayload(bytes), vault.key).toString("utf-8");
    } catch {
      throw new Error(
        `Could not read "${meta.title}", so unused attachments cannot be worked out safely`,
      );
    }
    for (const match of content.matchAll(ATTACHMENT_REFERENCE)) {
      referenced.add(match[1].toLowerCase());
    }
    // Saved versions refer to attachments too: removing one would leave a restored version
    // with a broken image. A version that no longer decrypts cannot be restored, so it
    // protects nothing; any other read failure stops the cleanup.
    const historyDirectory = noteHistoryPath(vault.rootPath, meta.id);
    let versions: string[];
    try {
      versions = (await readdir(historyDirectory, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith(".enc"))
        .map((entry) => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of versions) {
      const bytes = await readFile(path.join(historyDirectory, name));
      let version: string;
      try {
        version = decrypt(unpackPayload(bytes), vault.key).toString("utf-8");
      } catch {
        continue;
      }
      for (const match of version.matchAll(ATTACHMENT_REFERENCE)) {
        referenced.add(match[1].toLowerCase());
      }
    }
  }
  return attachments.filter(
    (item) =>
      !referenced.has(item.id.toLowerCase()) && item.createdAt + ATTACHMENT_UNUSED_GRACE_MS <= now,
  );
}

// Every attachment with the notes that refer to it, newest first. This is a listing, not a
// safety decision, so a note that cannot be read is simply skipped.
export async function listAttachmentUsage(vault: Vault): Promise<AttachmentUsage[]> {
  const usedBy = new Map<string, AttachmentUsage["usedBy"]>();
  const noteFiles = [
    ...vault.manifest.notes.map((meta) => ({ meta, trashed: false })),
    ...trashFor(vault).flatMap((entry) =>
      entry.kind === "note" ? [{ meta: entry.meta, trashed: true }] : [],
    ),
  ];
  for (const { meta, trashed } of noteFiles) {
    let content: string;
    try {
      const bytes = await readFile(notePath(vault.rootPath, meta));
      content = decrypt(unpackPayload(bytes), vault.key).toString("utf-8");
    } catch {
      continue;
    }
    const seen = new Set<string>();
    for (const match of content.matchAll(ATTACHMENT_REFERENCE)) {
      const id = match[1].toLowerCase();
      if (seen.has(id)) continue;
      seen.add(id);
      const list = usedBy.get(id) ?? [];
      list.push({ id: meta.id, title: meta.title, folderPath: meta.folderPath, trashed });
      usedBy.set(id, list);
    }
  }
  return attachmentsFor(vault)
    .map((item) => ({ ...item, usedBy: usedBy.get(item.id.toLowerCase()) ?? [] }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

// Deletes one attachment the user chose, whether or not a note still refers to it (the
// caller has warned them). The manifest forgets it first, then the file is removed.
export async function removeAttachment(vault: Vault, id: string): Promise<void> {
  const previous = attachmentsFor(vault);
  if (!/^[0-9a-f-]{36}$/i.test(id) || !previous.some((item) => item.id === id)) {
    throw new Error("Attachment not found");
  }
  vault.manifest.attachments = previous.filter((item) => item.id !== id);
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    vault.manifest.attachments = previous;
    throw error;
  }
  await Promise.all([
    rm(attachmentPath(vault.rootPath, id), { force: true }),
    rm(path.join(path.dirname(attachmentPath(vault.rootPath, id)), `${id}.chunks`), {
      recursive: true,
      force: true,
    }),
  ]);
}

export async function removeUnusedAttachments(
  vault: Vault,
  now = Date.now(),
): Promise<{ removed: number; bytes: number }> {
  const unused = await findUnusedAttachments(vault, now);
  if (unused.length === 0) return { removed: 0, bytes: 0 };
  const previous = attachmentsFor(vault);
  vault.manifest.attachments = previous.filter((item) => !unused.includes(item));
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (error) {
    vault.manifest.attachments = previous;
    throw error;
  }
  await Promise.all(
    unused.flatMap((item) => [
      rm(attachmentPath(vault.rootPath, item.id), { force: true }),
      rm(path.join(path.dirname(attachmentPath(vault.rootPath, item.id)), `${item.id}.chunks`), {
        recursive: true,
        force: true,
      }),
    ]),
  );
  return { removed: unused.length, bytes: unused.reduce((total, item) => total + item.size, 0) };
}

// Encrypted attachment data (an `<id>.enc` file or `<id>.chunks` folder) that no manifest
// entry points to: what a failed upload or a lost manifest entry leaves behind. Never removed
// automatically, because after a manifest has been rebuilt it can be the only copy of an
// attachment; the Diagnostics screen shows the count and asks first. Anything modified
// within ATTACHMENT_UNUSED_GRACE_MS (or with no readable timestamp), temp files, and names
// that are not an attachment id are left out.
export async function findOrphanAttachmentData(
  vault: Vault,
  now = Date.now(),
): Promise<Array<{ path: string; bytes: number }>> {
  const directory = path.join(vault.rootPath, DRIFTLEAF_DIR, "attachments");
  const known = new Set(attachmentsFor(vault).map((item) => item.id.toLowerCase()));
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const orphans: Array<{ path: string; bytes: number }> = [];
  for (const entry of entries) {
    const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(enc|chunks)$/i.exec(
      entry.name,
    );
    if (!match) continue;
    if (entry.isFile() ? match[2] !== "enc" : !entry.isDirectory() || match[2] !== "chunks") continue;
    if (known.has(match[1].toLowerCase())) continue;
    const entryPath = path.join(directory, entry.name);
    try {
      const info = await stat(entryPath);
      let newest = info.mtimeMs;
      let bytes = entry.isFile() ? info.size : 0;
      if (entry.isDirectory()) {
        for (const name of await readdir(entryPath)) {
          const inner = await stat(path.join(entryPath, name));
          newest = Math.max(newest, inner.mtimeMs);
          bytes += inner.size;
        }
      }
      if (now - newest >= ATTACHMENT_UNUSED_GRACE_MS) orphans.push({ path: entryPath, bytes });
    } catch {
      // Unreadable: treated as recent. Never guess towards deleting.
    }
  }
  return orphans;
}

export async function removeOrphanAttachmentData(
  vault: Vault,
  now = Date.now(),
): Promise<{ removed: number; bytes: number }> {
  let removed = 0;
  let bytes = 0;
  for (const orphan of await findOrphanAttachmentData(vault, now)) {
    await rm(orphan.path, { recursive: true, force: true });
    removed += 1;
    bytes += orphan.bytes;
  }
  return { removed, bytes };
}

// Changes the passphrase without re-encrypting anything: the data key stays the same and is
// stored wrapped under a key derived from the new passphrase (see VaultConfig, version 2).
// The swap is a single atomic rewrite of vault.json, and the new config is proven to open
// before it replaces the old one, so a crash or a failure at any point leaves the branch
// opening with the old passphrase exactly as before.
//
// What this does not do: it does not rotate the data key. Anyone holding both the old
// passphrase and an older copy of this branch (a backup, a synced copy) can still open that
// copy, and backups made before the change keep their old passphrase.
export async function changeVaultPassphrase(
  vault: Vault,
  currentPassphrase: string,
  newPassphrase: string,
): Promise<void> {
  if (typeof newPassphrase !== "string" || newPassphrase.trim().length === 0) {
    throw new Error("A new passphrase is required.");
  }
  const config = await readVaultConfig(vault.rootPath, "Branch");
  let currentKey: Buffer;
  try {
    currentKey = await dataKeyFromConfig(config, String(currentPassphrase ?? ""));
  } catch {
    throw new Error("Current passphrase is incorrect");
  }
  const currentMatches =
    currentKey.length === vault.key.length && timingSafeEqual(currentKey, vault.key);
  // Legacy "none" branches hand back a second view of nothing we own; scrypt ones a fresh
  // buffer. Either way this copy is no longer needed.
  if (currentKey !== vault.key) currentKey.fill(0);
  if (!currentMatches) throw new Error("Current passphrase is incorrect");

  const salt = generateSalt();
  const wrappingKey = await deriveVaultKey(newPassphrase, salt);
  try {
    const next: VaultConfig = {
      version: 2,
      kdf: "scrypt",
      saltHex: salt.toString("hex"),
      wrappedKeyHex: packPayload(encrypt(vault.key, wrappingKey)).toString("hex"),
    };
    const serialized = JSON.stringify(next, null, 2);
    const reparsed = parseVaultConfig(JSON.parse(serialized) as unknown, "Branch");
    if (reparsed.version !== 2) throw new Error("Could not prepare the new passphrase");
    const unwrapped = decrypt(
      unpackPayload(Buffer.from(reparsed.wrappedKeyHex, "hex")),
      wrappingKey,
    );
    const opens = unwrapped.length === vault.key.length && timingSafeEqual(unwrapped, vault.key);
    unwrapped.fill(0);
    if (!opens) throw new Error("Could not verify the new passphrase; nothing was changed");
    await writeFileAtomic(configPath(vault.rootPath), serialized);
  } finally {
    wrappingKey.fill(0);
  }
}

export function listNotes(vault: Vault, folderPath?: string): NoteMeta[] {
  if (folderPath === undefined) return vault.manifest.notes;
  return vault.manifest.notes.filter((n) => n.folderPath === folderPath);
}

export function listFolders(vault: Vault): string[] {
  const folders = new Set<string>(["", ...vault.manifest.folders]);
  for (const note of vault.manifest.notes) {
    let current = note.folderPath;
    while (current) {
      folders.add(current);
      current = current.includes("/") ? current.slice(0, current.lastIndexOf("/")) : "";
    }
  }
  return Array.from(folders).sort();
}

export async function readNote(vault: Vault, id: string): Promise<string> {
  const meta = vault.manifest.notes.find((n) => n.id === id);
  if (!meta) throw new Error(`Note not found: ${id}`);
  const data = await readFile(notePath(vault.rootPath, meta));
  try {
    const decrypted = decrypt(unpackPayload(data), vault.key);
    return decrypted.toString("utf-8");
  } catch {
    // AES-GCM's auth tag fails to verify on any bit-flip or truncation, so this reliably
    // means the .enc file itself is damaged (bad disk, killed process mid-write pre-atomic-fix,
    // manual tampering) rather than a wrong key — the key was already checked at unlock.
    throw new Error(`Note is corrupted and cannot be decrypted: ${id}`);
  }
}

export async function listNoteVersions(vault: Vault, id: string): Promise<NoteVersion[]> {
  if (!vault.manifest.notes.some((note) => note.id === id)) throw new Error(`Note not found: ${id}`);
  const directory = noteHistoryPath(vault.rootPath, id);
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && /^\d{1,16}-[0-9a-f-]{36}\.enc$/i.test(entry.name))
    .map((entry) => ({
      id: entry.name,
      createdAt: Number(entry.name.slice(0, entry.name.indexOf("-"))),
    }))
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
}

export async function restoreNoteVersion(
  vault: Vault,
  id: string,
  versionId: string,
  historyLimit = DEFAULT_NOTE_HISTORY_LIMIT,
): Promise<string> {
  if (!/^\d{1,16}-[0-9a-f-]{36}\.enc$/i.test(versionId)) {
    throw new Error("Invalid note version ID");
  }
  const versions = await listNoteVersions(vault, id);
  if (!versions.some((version) => version.id === versionId)) {
    throw new Error("That note version is no longer available");
  }
  const encrypted = await readFile(path.join(noteHistoryPath(vault.rootPath, id), versionId));
  let content: string;
  try {
    content = decrypt(unpackPayload(encrypted), vault.key).toString("utf-8");
  } catch {
    throw new Error("That note version is corrupted and cannot be restored");
  }
  // No gap here: what the note holds now is saved first, so the restore can be undone.
  await writeNote(vault, id, content, historyLimit, 0);
  return content;
}

// Note content is written before the manifest so a crash between the two leaves, at worst,
// a manifest with a stale updatedAt — never lost content. reconcileVault() self-heals the rest.
export async function writeNote(
  vault: Vault,
  id: string,
  content: string,
  historyLimit = DEFAULT_NOTE_HISTORY_LIMIT,
  minSnapshotIntervalMs = NOTE_HISTORY_MIN_INTERVAL_MS,
): Promise<void> {
  const meta = vault.manifest.notes.find((n) => n.id === id);
  if (!meta) throw new Error(`Note not found: ${id}`);
  const noteFilePath = notePath(vault.rootPath, meta);
  const historyDirectory = noteHistoryPath(vault.rootPath, id);
  let previous: Buffer | undefined;
  if (historyLimit > 0) {
    try {
      previous = await readFile(noteFilePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (previous) {
      let previousContent: string;
      try {
        previousContent = decrypt(unpackPayload(previous), vault.key).toString("utf-8");
      } catch {
        throw new Error(`Note is corrupted and cannot be decrypted: ${id}`);
      }
      if (previousContent !== content && previousContent.length > 0) {
        const versions = await listNoteVersions(vault, id);
        const latestAt = versions[0]?.createdAt ?? 0;
        const now = Date.now();
        if (latestAt === 0 || now - latestAt >= minSnapshotIntervalMs) {
          const createdAt = Math.max(now, latestAt + 1);
          await mkdir(historyDirectory, { recursive: true });
          await writeFileAtomic(
            path.join(historyDirectory, `${createdAt}-${randomUUID()}.enc`),
            previous,
          );
        }
      }
    }
  }
  const payload = encrypt(Buffer.from(content, "utf-8"), vault.key);
  await writeFileAtomic(noteFilePath, packPayload(payload));
  if (historyLimit <= 0) {
    await rm(historyDirectory, { recursive: true, force: true });
  } else {
    const versions = await listNoteVersions(vault, id);
    await Promise.all(
      versions.slice(historyLimit).map((version) =>
        rm(path.join(historyDirectory, version.id), { force: true }),
      ),
    );
  }
  meta.updatedAt = Date.now();
  await writeManifest(vault.rootPath, vault.manifest, vault.key);
}

export async function createNote(
  vault: Vault,
  folderPath: string,
  title: string,
): Promise<NoteMeta> {
  validateFolderPath(folderPath);
  const id = randomUUID();
  const fileName = `${id}.enc`;
  const meta: NoteMeta = { id, title, folderPath, fileName, updatedAt: Date.now() };
  await mkdir(path.dirname(notePath(vault.rootPath, meta)), { recursive: true });
  const payload = encrypt(Buffer.from("", "utf-8"), vault.key);
  await writeFileAtomic(notePath(vault.rootPath, meta), packPayload(payload));
  vault.manifest.notes.push(meta);
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (err) {
    // Mirror deleteNote()/deleteFolder()'s rollback: don't leave the note visible
    // in-memory for the rest of the session if it was never actually recorded on disk.
    const index = vault.manifest.notes.indexOf(meta);
    if (index !== -1) vault.manifest.notes.splice(index, 1);
    throw err;
  }
  return meta;
}

// The file is renamed on disk before the manifest is updated (same "disk first" ordering as
// createNote/writeNote): a crash in between leaves the file already at its new, correct name —
// reconcileVault() will find the stale manifest entry dangling and the file itself as an
// orphan, and recover it with the right title straight from the new filename.
export async function renameNote(vault: Vault, id: string, title: string): Promise<void> {
  const meta = vault.manifest.notes.find((n) => n.id === id);
  if (!meta) throw new Error(`Note not found: ${id}`);
  const prevTitle = meta.title;
  const prevUpdatedAt = meta.updatedAt;
  meta.title = title;
  meta.updatedAt = Date.now();
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (err) {
    // Mirror moveNote()'s rollback: a rejected rename must not remain visible in memory
    // (listNotes()/search would then disagree with what's actually on disk).
    meta.title = prevTitle;
    meta.updatedAt = prevUpdatedAt;
    throw err;
  }
}

// Moves the note to Trash: its manifest entry moves from `notes` to `trash` in one atomic
// manifest write and the encrypted file is not touched, so there is no window in which a
// crash can lose content. The file is removed only when the Trash entry is purged.
export async function deleteNote(vault: Vault, id: string): Promise<void> {
  const index = vault.manifest.notes.findIndex((n) => n.id === id);
  if (index === -1) throw new Error(`Note not found: ${id}`);
  const [meta] = vault.manifest.notes.splice(index, 1);
  const previousCanvas = vault.manifest.canvasItems;
  const previousCanvases = vault.manifest.canvases;
  vault.manifest.canvasItems = (previousCanvas ?? []).filter(
    (item) => item.kind !== "note" || item.targetId !== id,
  );
  for (const canvas of vault.manifest.canvases ?? []) {
    canvas.items = canvas.items.filter((item) => item.kind !== "note" || item.targetId !== id);
  }
  const trash = trashFor(vault);
  const entry: TrashEntry = { kind: "note", meta, deletedAt: Date.now() };
  trash.push(entry);
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (err) {
    vault.manifest.notes.splice(index, 0, meta);
    vault.manifest.canvasItems = previousCanvas;
    vault.manifest.canvases = previousCanvases;
    trash.splice(trash.indexOf(entry), 1);
    throw err;
  }
}

export async function createFolder(vault: Vault, folderPath: string): Promise<void> {
  validateFolderPath(folderPath);
  if (!vault.manifest.folders.includes(folderPath)) {
    vault.manifest.folders.push(folderPath);
    try {
      await writeManifest(vault.rootPath, vault.manifest, vault.key);
    } catch (err) {
      // Mirror createNote()'s rollback: don't leave the folder visible in-memory for the
      // rest of the session if it was never actually recorded on disk, or a retry would
      // see it via `includes` above and skip the write entirely, falsely reporting success.
      const index = vault.manifest.folders.indexOf(folderPath);
      if (index !== -1) vault.manifest.folders.splice(index, 1);
      throw err;
    }
  }
}

export async function moveNote(vault: Vault, id: string, targetFolder: string): Promise<NoteMeta> {
  validateFolderPath(targetFolder);
  const meta = vault.manifest.notes.find((n) => n.id === id);
  if (!meta) throw new Error(`Note not found: ${id}`);
  const prevFolderPath = meta.folderPath;
  const prevFileName = meta.fileName;
  const prevUpdatedAt = meta.updatedAt;
  meta.folderPath = targetFolder;
  meta.fileName = `${meta.id}.enc`;
  meta.updatedAt = Date.now();
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (err) {
    meta.folderPath = prevFolderPath;
    meta.fileName = prevFileName;
    meta.updatedAt = prevUpdatedAt;
    throw err;
  }
  await pruneEmptyLegacyFolders(vault.rootPath, prevFolderPath);
  return meta;
}

export async function renameFolder(
  vault: Vault,
  oldFolderPath: string,
  newFolderPath: string,
): Promise<void> {
  if (!oldFolderPath) throw new Error("Cannot rename the branch root");
  validateFolderPath(oldFolderPath);
  validateFolderPath(newFolderPath);
  if (newFolderPath !== oldFolderPath && listFolders(vault).includes(newFolderPath)) {
    throw new Error(`A folder named "${newFolderPath}" already exists`);
  }

  const prevNotes = vault.manifest.notes;
  const prevFolders = vault.manifest.folders;
  const prevDatabases = vault.manifest.databases;
  vault.manifest.notes = vault.manifest.notes.map((note) =>
    note.folderPath === oldFolderPath || note.folderPath.startsWith(oldFolderPath + "/")
      ? { ...note, folderPath: newFolderPath + note.folderPath.slice(oldFolderPath.length) }
      : note,
  );
  vault.manifest.folders = vault.manifest.folders.map((f) =>
    f === oldFolderPath || f.startsWith(oldFolderPath + "/")
      ? newFolderPath + f.slice(oldFolderPath.length)
      : f,
  );
  if (vault.manifest.databases) {
    vault.manifest.databases = vault.manifest.databases.map((database) =>
      database.folderPath === oldFolderPath || database.folderPath.startsWith(oldFolderPath + "/")
        ? {
            ...database,
            folderPath: newFolderPath + database.folderPath.slice(oldFolderPath.length),
          }
        : database,
    );
  }
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (err) {
    vault.manifest.notes = prevNotes;
    vault.manifest.folders = prevFolders;
    vault.manifest.databases = prevDatabases;
    throw err;
  }
  await pruneEmptyLegacyFolders(vault.rootPath, oldFolderPath);
}

// Every note and database under the folder moves to Trash in one manifest write (each keeps
// its original folder path, so restoring one recreates the folder it came from). No
// encrypted file is removed here.
export async function deleteFolder(vault: Vault, folderPath: string): Promise<string[]> {
  if (!folderPath) throw new Error("Cannot delete the branch root");
  validateFolderPath(folderPath);
  const affected = vault.manifest.notes.filter(
    (n) => n.folderPath === folderPath || n.folderPath.startsWith(folderPath + "/"),
  );
  const affectedDatabases = databasesFor(vault).filter(
    (database) =>
      database.folderPath === folderPath || database.folderPath.startsWith(folderPath + "/"),
  );
  const affectedDatabaseIds = new Set(affectedDatabases.map((database) => database.id));
  if (affectedDatabaseIds.size > 0) {
    for (const database of databasesFor(vault)) {
      if (affectedDatabaseIds.has(database.id)) continue;
      const data = await readDatabase(vault, database.id);
      if (
        data.properties.some(
          (property) =>
            property.type === "relation" &&
            property.relationDatabaseId !== undefined &&
            affectedDatabaseIds.has(property.relationDatabaseId),
        )
      ) {
        throw new Error(
          `Folder contains a database linked from "${database.title}"; remove that relation before deleting the folder`,
        );
      }
    }
  }
  if (affectedDatabaseIds.size > 0) await assertNotLinkedFromTrash(vault, affectedDatabaseIds);
  const deletedIds = affected.map((n) => n.id);
  const prevNotes = vault.manifest.notes;
  const prevFolders = vault.manifest.folders;
  const prevDatabases = [...databasesFor(vault)];
  const prevCanvas = vault.manifest.canvasItems;
  const prevCanvases = vault.manifest.canvases;
  const prevTrash = trashFor(vault);
  const deletedAt = Date.now();
  vault.manifest.trash = [
    ...prevTrash,
    ...affected.map((meta): TrashEntry => ({ kind: "note", meta, deletedAt })),
    ...affectedDatabases.map((meta): TrashEntry => ({ kind: "database", meta, deletedAt })),
  ];
  const deletedNoteIds = new Set(deletedIds);
  const deletedDatabaseIds = new Set(affectedDatabaseIds);
  vault.manifest.notes = vault.manifest.notes.filter((n) => !deletedIds.includes(n.id));
  vault.manifest.databases = prevDatabases.filter(
    (database) =>
      !affectedDatabases.some((affectedDatabase) => affectedDatabase.id === database.id),
  );
  vault.manifest.folders = vault.manifest.folders.filter(
    (f) => f !== folderPath && !f.startsWith(folderPath + "/"),
  );
  vault.manifest.canvasItems = (prevCanvas ?? []).filter((item) =>
    item.kind === "note"
      ? !deletedNoteIds.has(item.targetId)
      : !deletedDatabaseIds.has(item.targetId),
  );
  for (const canvas of vault.manifest.canvases ?? []) {
    canvas.items = canvas.items.filter((item) =>
      item.kind === "note"
        ? !deletedNoteIds.has(item.targetId)
        : !deletedDatabaseIds.has(item.targetId),
    );
  }
  try {
    await writeManifest(vault.rootPath, vault.manifest, vault.key);
  } catch (err) {
    vault.manifest.notes = prevNotes;
    vault.manifest.folders = prevFolders;
    vault.manifest.databases = prevDatabases;
    vault.manifest.canvasItems = prevCanvas;
    vault.manifest.canvases = prevCanvases;
    vault.manifest.trash = prevTrash;
    throw err;
  }
  await pruneEmptyLegacyFolders(vault.rootPath, folderPath);
  return deletedIds;
}

// Registers every ancestor of folderPath as an explicit folder (createFolder is idempotent),
// so a nested import target shows up in the sidebar tree even before any note lands in it.
async function ensureFolderChain(vault: Vault, folderPath: string): Promise<void> {
  if (!folderPath) return;
  const parts = folderPath.split("/");
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    await createFolder(vault, current);
  }
}

export interface ImportResult {
  imported: NoteMeta[];
  importedDatabases: DatabaseMeta[];
  skipped: string[]; // "<name> (<reason>)" entries for files/entries that couldn't be imported
}

// Imports Markdown, Evernote ENEX, database files, and ZIP archives. ZIP paths are preserved
// under targetFolder. One bad file/entry doesn't abort the rest of the batch — failures are
// collected in `skipped` instead of thrown.
export async function importFiles(
  vault: Vault,
  filePaths: string[],
  targetFolder: string,
): Promise<ImportResult> {
  const imported: NoteMeta[] = [];
  const importedDatabases: DatabaseMeta[] = [];
  const skipped: string[] = [];

  for (const filePath of filePaths) {
    const ext = path.extname(filePath).toLowerCase();
    const baseName = path.basename(filePath);
    try {
      if (ext === ".md") {
        if ((await stat(filePath)).size > MAX_IMPORT_ENTRY_BYTES) {
          throw new Error(
            `file too large to import (over ${MAX_IMPORT_ENTRY_BYTES / (1024 * 1024)}MB)`,
          );
        }
        const content = decodeStrictUtf8(await readFile(filePath));
        const title = path.basename(filePath, ".md") || "Untitled";
        await ensureFolderChain(vault, targetFolder);
        const meta = await createNote(vault, targetFolder, title);
        await writeNote(vault, meta.id, content);
        imported.push(meta);
      } else if (ext === ".zip") {
        const result = await importZipArchive(vault, filePath, targetFolder);
        imported.push(...result.imported);
        importedDatabases.push(...result.importedDatabases);
        skipped.push(...result.skipped);
      } else if (ext === ".enex") {
        const result = await importEnexFile(vault, filePath, targetFolder);
        imported.push(...result.imported);
        skipped.push(...result.skipped);
      } else if (ext === ".csv" || ext === ".json") {
        const fileStat = await stat(filePath);
        if (fileStat.size > MAX_IMPORT_ENTRY_BYTES) {
          throw new Error(
            `file too large to import (over ${MAX_IMPORT_ENTRY_BYTES / (1024 * 1024)}MB)`,
          );
        }
        const bytes = await readFile(filePath);
        if (bytes.length > MAX_IMPORT_ENTRY_BYTES) {
          throw new Error(
            `file too large to import (over ${MAX_IMPORT_ENTRY_BYTES / (1024 * 1024)}MB)`,
          );
        }
        const text = decodeStrictUtf8(bytes);
        const title = path.basename(filePath, ext) || "Untitled database";
        if (ext === ".json") {
          const json: unknown = JSON.parse(text);
          const keepNote = googleKeepNote(json);
          if (keepNote) {
            imported.push(
              await importGoogleKeepNote(
                vault,
                keepNote,
                title,
                targetFolder,
                async () => null,
                skipped,
                baseName,
              ),
            );
            continue;
          }
        }
        const parsed = ext === ".csv" ? parseCsvDatabase(text, title) : parseJsonDatabase(text, title);
        const meta = await createDatabase(vault, parsed.title, targetFolder, parsed.properties, parsed.rows, parsed.views, parsed.activeViewId);
        importedDatabases.push(meta);
      } else {
        skipped.push(
          `${baseName} (unsupported file type — only .md, .csv, .json, .zip, and .enex can be imported)`,
        );
      }
    } catch (err) {
      skipped.push(`${baseName} (${err instanceof Error ? err.message : "import failed"})`);
    }
  }

  return { imported, importedDatabases, skipped };
}

// Zip-bomb guards: a small compressed archive can claim an enormous decompressed size or
// entry count. header.size (uncompressed size) is available from the central directory
// without decompressing, so oversized entries are rejected before getData() ever allocates
// their content.
const MAX_IMPORT_ENTRIES = 20_000;
const MAX_IMPORT_ENTRY_BYTES = 20 * 1024 * 1024; // 20MB — generous for a markdown note
const MAX_ENEX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_KEEP_ATTACHMENT_BYTES = 512 * 1024 * 1024;
// Everything one import may store as attachments. Without it a small archive could name one
// highly compressible 512 MiB entry from thousands of notes and fill the disk.
const MAX_IMPORT_ATTACHMENT_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const ENEX_XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  cdataPropName: "#cdata",
  textNodeName: "#text",
  parseTagValue: false,
  trimValues: false,
  isArray: (name) => name === "note" || name === "resource",
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function googleKeepNote(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  return typeof value["textContent"] === "string" || Array.isArray(value["listContent"])
    ? value
    : null;
}

function markdownLabel(value: string): string {
  return value.replace(/([\\[\]])/g, "\\$1");
}

function googleKeepContent(
  note: Record<string, unknown>,
  attachments: Array<{ name: string; meta: AttachmentMeta | null }>,
): string {
  const content = typeof note["textContent"] === "string" ? note["textContent"] : "";
  const listContent = Array.isArray(note["listContent"])
    ? note["listContent"]
        .filter(isRecord)
        .map((item) => {
          const text = typeof item["text"] === "string" ? item["text"] : "";
          const checked = item["isChecked"] === true ? "x" : " ";
          return `- [${checked}] ${text.replace(/\n/g, "\n  ")}`;
        })
        .join("\n")
    : "";
  const parts = [content, listContent].filter((part) => part.length > 0);
  const importedAttachments = attachments.map(({ name, meta }) => {
    const label = markdownLabel(name);
    if (!meta) return `- [Attachment unavailable: ${label}]`;
    const reference = `attachment:${meta.id}`;
    return meta.mimeType.startsWith("image/")
      ? `- ![${label}](${reference})`
      : `- [${label}](${reference})`;
  });
  if (importedAttachments.length > 0) {
    parts.push(`Attachments:\n${importedAttachments.join("\n")}`);
  }
  const labels = Array.isArray(note["labels"])
    ? note["labels"]
        .filter(isRecord)
        .map((label) => label["name"])
        .filter((name): name is string => typeof name === "string" && name.trim().length > 0)
    : [];
  if (labels.length > 0) parts.push(`Labels: ${labels.join(", ")}`);
  const flags: string[] = [];
  if (note["isArchived"] === true) flags.push("Archived");
  if (note["isPinned"] === true) flags.push("Pinned");
  if (flags.length > 0) parts.push(`Google Keep status: ${flags.join(", ")}`);
  return parts.join("\n\n");
}

async function importGoogleKeepNote(
  vault: Vault,
  note: Record<string, unknown>,
  fallbackTitle: string,
  targetFolder: string,
  loadAttachment: (
    filePath: string,
    name: string,
    mimeType: string,
  ) => Promise<AttachmentMeta | null>,
  skipped: string[],
  sourceName: string,
): Promise<NoteMeta> {
  if (note["isTrashed"] === true) throw new Error("trashed Google Keep notes are not imported");
  const noteTitle =
    (typeof note["title"] === "string" && note["title"].trim()) ||
    fallbackTitle ||
    "Untitled Google Keep note";
  const attachments: Array<{ name: string; meta: AttachmentMeta | null }> = [];
  const sourceAttachments = Array.isArray(note["attachments"]) ? note["attachments"] : [];
  for (const [index, attachment] of sourceAttachments.entries()) {
    if (!isRecord(attachment)) continue;
    const filePath = typeof attachment["filePath"] === "string" ? attachment["filePath"] : "";
    const name = filePath ? path.posix.basename(filePath.replace(/\\/g, "/")) : `Attachment ${index + 1}`;
    const mimeType =
      typeof attachment["mimetype"] === "string"
        ? attachment["mimetype"]
        : typeof attachment["mimeType"] === "string"
          ? attachment["mimeType"]
          : "application/octet-stream";
    let meta: AttachmentMeta | null = null;
    let failureReason: string | null = null;
    if (filePath) {
      try {
        meta = await loadAttachment(filePath, name, mimeType);
      } catch (error) {
        failureReason = error instanceof Error ? error.message : "attachment import failed";
      }
    }
    if (!meta) {
      skipped.push(
        `${sourceName} / ${name} (${failureReason ?? "attachment not found; import the Takeout ZIP to include it"})`,
      );
    }
    attachments.push({ name, meta });
  }
  await ensureFolderChain(vault, targetFolder);
  const meta = await createNote(vault, targetFolder, noteTitle);
  await writeNote(vault, meta.id, googleKeepContent(note, attachments));
  return meta;
}

function xmlText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return "";
  const cdata = value["#cdata"];
  if (typeof cdata === "string") return cdata;
  const text = value["#text"];
  return typeof text === "string" ? text : "";
}

function enexBody(content: string): string {
  const match = /<en-note\b[^>]*>([\s\S]*?)<\/en-note\s*>/i.exec(content);
  return match?.[1] ?? content;
}

function enexAttribute(attributes: string, name: string): string | null {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])(.*?)\\1`, "i").exec(attributes);
  return match?.[2] ?? null;
}

function enexMarkdown(content: string, resources: Map<string, AttachmentMeta>): string {
  return enexBody(content)
    .replace(/<en-media\b([^>]*)\/?\s*>/gi, (_tag, attributes: string) => {
      const hash = enexAttribute(attributes, "hash")?.toLowerCase();
      const attachment = hash ? resources.get(hash) : undefined;
      if (!attachment) return "[Evernote attachment unavailable]";
      const label = attachment.name.replace(/([\\[\]])/g, "\\$1");
      const reference = `attachment:${attachment.id}`;
      return attachment.mimeType.startsWith("image/")
        ? `![${label}](${reference})`
        : `[${label}](${reference})`;
    })
    .replace(/<en-todo\b([^>]*)\/?\s*>/gi, (_tag, attributes: string) =>
      /\bchecked\s*=\s*["']true["']/i.test(attributes) ? "[x]" : "[ ]",
    );
}

async function importEnexFile(
  vault: Vault,
  filePath: string,
  targetFolder: string,
): Promise<ImportResult> {
  const result: ImportResult = { imported: [], importedDatabases: [], skipped: [] };
  const baseName = path.basename(filePath);
  const fileStat = await stat(filePath);
  if (fileStat.size > MAX_ENEX_FILE_BYTES) {
    result.skipped.push(`${baseName} (file too large to import — over 100 MB)`);
    return result;
  }
  const bytes = await readFile(filePath);
  if (bytes.length > MAX_ENEX_FILE_BYTES) {
    result.skipped.push(`${baseName} (file too large to import — over 100 MB)`);
    return result;
  }
  const source = decodeStrictUtf8(bytes);
  const validation = XMLValidator.validate(source);
  if (validation !== true) {
    throw new Error(`invalid ENEX XML: ${validation.err.msg}`);
  }
  const document: unknown = ENEX_XML_PARSER.parse(source);
  const root = isRecord(document) && isRecord(document["en-export"]) ? document["en-export"] : null;
  const notes = root?.["note"];
  if (!Array.isArray(notes)) throw new Error("file does not contain any Evernote notes");

  const importedResources = new Map<string, AttachmentMeta>();
  for (const [index, noteValue] of notes.entries()) {
    if (!isRecord(noteValue)) {
      result.skipped.push(`${baseName} (note ${index + 1} is malformed)`);
      continue;
    }
    const title = xmlText(noteValue["title"]).trim() || "Untitled Evernote note";
    const resources = new Map<string, AttachmentMeta>();
    const resourceValues = Array.isArray(noteValue["resource"])
      ? noteValue["resource"]
      : noteValue["resource"] === undefined
        ? []
        : [noteValue["resource"]];

    for (const [resourceIndex, resourceValue] of resourceValues.entries()) {
      if (!isRecord(resourceValue)) continue;
      const encodedData = xmlText(resourceValue["data"]).replace(/\s/g, "");
      const attributes = isRecord(resourceValue["resource-attributes"])
        ? resourceValue["resource-attributes"]
        : {};
      const name = xmlText(attributes["file-name"]) || `Evernote attachment ${resourceIndex + 1}`;
      const mimeType = xmlText(resourceValue["mime"]) || "application/octet-stream";
      if (
        encodedData.length > Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4 + 4 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encodedData)
      ) {
        result.skipped.push(`${title} / ${name} (invalid or oversized resource data)`);
        continue;
      }
      const data = Buffer.from(encodedData, "base64");
      const hash = createHash("md5").update(data).digest("hex");
      try {
        const attachment =
          importedResources.get(hash) ??
          (await addAttachment(vault, name, mimeType, data));
        importedResources.set(hash, attachment);
        resources.set(hash, attachment);
      } catch (error) {
        result.skipped.push(
          `${title} / ${name} (${error instanceof Error ? error.message : "resource import failed"})`,
        );
      }
    }

    try {
      await ensureFolderChain(vault, targetFolder);
      const meta = await createNote(vault, targetFolder, title);
      await writeNote(vault, meta.id, enexMarkdown(xmlText(noteValue["content"]), resources));
      result.imported.push(meta);
    } catch (error) {
      result.skipped.push(
        `${title} (${error instanceof Error ? error.message : "note import failed"})`,
      );
    }
  }
  return result;
}

async function importZipArchive(
  vault: Vault,
  zipPath: string,
  targetFolder: string,
): Promise<ImportResult> {
  let entries;
  try {
    entries = new AdmZip(zipPath).getEntries();
  } catch (err) {
    return {
      imported: [],
      importedDatabases: [],
      skipped: [
        `${path.basename(zipPath)} (${err instanceof Error ? err.message : "couldn't read archive"})`,
      ],
    };
  }

  return importZipEntries(vault, entries, path.basename(zipPath), targetFolder);
}

export async function importTemplateArchive(
  vault: Vault,
  archive: Uint8Array,
  templateName: string,
): Promise<ImportResult> {
  if (archive.byteLength > 25 * 1024 * 1024) {
    throw new Error("Templates must be smaller than 25 MB");
  }
  let entries;
  try {
    entries = new AdmZip(Buffer.from(archive)).getEntries();
  } catch (err) {
    throw new Error(
      `Could not read template archive: ${err instanceof Error ? err.message : "invalid ZIP file"}`,
      { cause: err },
    );
  }
  const safeName = templateName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").trim();
  if (!safeName) throw new Error("Template name is invalid");
  return importZipEntries(
    vault,
    entries,
    `${safeName}.zip`,
    `Community templates/${safeName}`,
    false,
  );
}

function safeKeepArchivePath(value: string): string {
  const normalizedSeparators = value.replace(/\\/g, "/");
  if (
    path.posix.isAbsolute(normalizedSeparators) ||
    /^[a-z]:/i.test(normalizedSeparators) ||
    normalizedSeparators.split("/").includes("..")
  ) {
    throw new Error("unsafe attachment path in Takeout archive");
  }
  const normalized = path.posix.normalize(normalizedSeparators);
  if (!normalized || normalized === ".") {
    throw new Error("invalid attachment path in Takeout archive");
  }
  return normalized;
}

function findKeepArchiveEntry(
  entries: ReturnType<AdmZip["getEntries"]>,
  notePath: string,
  reference: string,
): (typeof entries)[number] | null {
  const normalizedReference = safeKeepArchivePath(reference);
  const normalizedNotePath = safeKeepArchivePath(notePath);
  const relativePath = path.posix.join(path.posix.dirname(normalizedNotePath), normalizedReference);
  const safeEntries = entries.flatMap((entry) => {
    if (entry.isDirectory) return [];
    try {
      return [{ entry, name: safeKeepArchivePath(entry.entryName) }];
    } catch {
      return [];
    }
  });
  for (const candidate of [normalizedReference, relativePath]) {
    const exact = safeEntries.find((item) => item.name === candidate);
    if (exact) return exact.entry;
  }
  for (const candidate of [normalizedReference, relativePath]) {
    const suffixMatches = safeEntries.filter((item) => item.name.endsWith(`/${candidate}`));
    if (suffixMatches.length === 1) return suffixMatches[0].entry;
    if (suffixMatches.length > 1) throw new Error("ambiguous attachment path in Takeout archive");
  }
  return null;
}

// `attachmentsAllowed` is false for template archives, which come from the network and never
// get to store attachments.
async function importZipEntries(
  vault: Vault,
  entries: ReturnType<AdmZip["getEntries"]>,
  archiveName: string,
  targetFolder: string,
  attachmentsAllowed = true,
): Promise<ImportResult> {
  // Each archive entry is stored once however many notes name it, and what the whole import
  // stores is capped. A failure is remembered too, so it is reported the same way each time.
  const storedAttachments = new Map<
    (typeof entries)[number],
    Promise<AttachmentMeta>
  >();
  let storedAttachmentBytes = 0;
  const imported: NoteMeta[] = [];
  const importedDatabases: DatabaseMeta[] = [];
  const skipped: string[] = [];

  if (entries.length > MAX_IMPORT_ENTRIES) {
    return {
      imported,
      importedDatabases,
      skipped: [`${archiveName} (archive has too many entries — over ${MAX_IMPORT_ENTRIES})`],
    };
  }

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const ext = path.posix.extname(entry.entryName).toLowerCase();
    if (![".md", ".csv", ".json"].includes(ext)) continue;

    try {
      if (entry.header.size > MAX_IMPORT_ENTRY_BYTES) {
        throw new Error(
          `file too large to import (over ${MAX_IMPORT_ENTRY_BYTES / (1024 * 1024)}MB)`,
        );
      }
      // Zip entry names always use "/" regardless of platform. Reject anything that could
      // escape the vault (zip-slip): ".." segments or an absolute-looking path.
      const relPath = entry.entryName.replace(/\\/g, "/");
      if (relPath.includes("..") || path.isAbsolute(relPath)) {
        throw new Error("unsafe path in archive");
      }
      const slashIndex = relPath.lastIndexOf("/");
      const relDir = slashIndex === -1 ? "" : relPath.slice(0, slashIndex);
      const fileName = slashIndex === -1 ? relPath : relPath.slice(slashIndex + 1);
      const title = fileName.replace(/\.(md|csv|json)$/i, "") || "Untitled";
      const folderPath = targetFolder
        ? relDir
          ? `${targetFolder}/${relDir}`
          : targetFolder
        : relDir;
      validateFolderPath(folderPath);

      const content = decodeStrictUtf8(entry.getData());
      if (ext === ".md") {
        await ensureFolderChain(vault, folderPath);
        const meta = await createNote(vault, folderPath, title);
        await writeNote(vault, meta.id, content);
        imported.push(meta);
      } else {
        if (ext === ".json") {
          const keepNote = googleKeepNote(JSON.parse(content) as unknown);
          if (keepNote) {
            const meta = await importGoogleKeepNote(
              vault,
              keepNote,
              title,
              targetFolder,
              async (filePath, name, mimeType) => {
                if (!attachmentsAllowed) {
                  throw new Error("attachments are not imported from template archives");
                }
                const attachmentEntry = findKeepArchiveEntry(entries, relPath, filePath);
                if (!attachmentEntry) return null;
                const existing = storedAttachments.get(attachmentEntry);
                if (existing) return existing;
                const stored = (async () => {
                  const size = attachmentEntry.header.size;
                  if (size > MAX_KEEP_ATTACHMENT_BYTES) {
                    throw new Error("attachment exceeds the 512 MiB size limit");
                  }
                  if (storedAttachmentBytes + size > MAX_IMPORT_ATTACHMENT_TOTAL_BYTES) {
                    throw new Error("this import has reached its attachment size limit (2 GiB)");
                  }
                  const data = attachmentEntry.getData();
                  if (data.length > MAX_KEEP_ATTACHMENT_BYTES) {
                    throw new Error("attachment exceeds the 512 MiB size limit");
                  }
                  const meta = await addAttachment(vault, name, mimeType, data);
                  storedAttachmentBytes += data.length;
                  return meta;
                })();
                storedAttachments.set(attachmentEntry, stored);
                return stored;
              },
              skipped,
              entry.entryName,
            );
            imported.push(meta);
            continue;
          }
        }
        const parsed =
          ext === ".csv" ? parseCsvDatabase(content, title) : parseJsonDatabase(content, title);
        const meta = await createDatabase(
          vault,
          parsed.title,
          folderPath,
          parsed.properties,
          parsed.rows,
          parsed.views,
          parsed.activeViewId,
        );
        importedDatabases.push(meta);
      }
    } catch (err) {
      skipped.push(`${entry.entryName} (${err instanceof Error ? err.message : "import failed"})`);
    }
  }

  return { imported, importedDatabases, skipped };
}
