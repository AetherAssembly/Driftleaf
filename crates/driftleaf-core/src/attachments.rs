//! Attachments, ported from addAttachment/readAttachment/listAttachments/
//! findUnusedAttachments/removeUnusedAttachments in src/main/vault.ts.
//!
//! An attachment is an arbitrary file (image, PDF, ...) encrypted with the branch key at
//! `.driftleaf/attachments/<uuid>.enc`, in the same `[iv][tag][ciphertext]` framing as
//! every other `.enc` file. Its `{ id, name, mimeType, size, createdAt }` record lives in
//! the manifest's `attachments` list. Notes refer to one as `attachment:<uuid>` in an
//! ordinary Markdown image or link, so the bytes never sit in a note.
use crate::{
    decrypt, decrypt_with_aad, encrypt_with_aad, js_trim,
    mutation::{now_ms, write_file_atomic, Branch},
    random_uuid_v4, valid_id, Key, DRIFTLEAF_DIR,
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::OnceLock,
};

pub const ATTACHMENT_MAX_BYTES: usize = 512 * 1024 * 1024;
pub const ATTACHMENT_CHUNK_BYTES: usize = 4 * 1024 * 1024;
/// `chunkFormat` of attachments whose chunks are bound to their position: each chunk's
/// AES-GCM tag covers the attachment id, the chunk's index, the chunk count and the total
/// size (see `chunk_aad`), so chunks cannot be swapped, repeated, moved to another
/// attachment or dropped without failing authentication. Attachments written before this
/// have no `chunkFormat` and are still read, with empty associated data.
pub const ATTACHMENT_CHUNK_FORMAT_BOUND: u64 = 2;

fn chunk_metadata_invalid() -> String {
    "This attachment's chunk metadata is invalid".to_string()
}

/// What `chunkCount`, `chunkSize`, `size` and `chunkFormat` of a chunked attachment promise
/// about the files on disk.
pub(crate) struct ChunkLayout {
    pub count: u64,
    pub chunk_size: u64,
    pub size: u64,
    pub bound: bool,
}

/// The one place a chunked attachment's metadata is checked, for reading it and for the
/// health check alike. `Ok(None)` means a single-file attachment.
pub(crate) fn chunk_layout(meta: &Value) -> Result<Option<ChunkLayout>, String> {
    let Some(count) = meta["chunkCount"].as_u64().filter(|count| *count > 0) else {
        return Ok(None);
    };
    let chunk_size = meta["chunkSize"].as_u64().ok_or_else(chunk_metadata_invalid)?;
    let size = meta["size"].as_u64().ok_or_else(chunk_metadata_invalid)?;
    // The exact count rules out a chunk file that was dropped or added, and the size cap
    // keeps a damaged `size` from driving a huge allocation.
    if chunk_size == 0 || size == 0 || size > ATTACHMENT_MAX_BYTES as u64 || count != size.div_ceil(chunk_size) {
        return Err(chunk_metadata_invalid());
    }
    let bound = match &meta["chunkFormat"] {
        Value::Null => false,
        format if format.as_u64() == Some(ATTACHMENT_CHUNK_FORMAT_BOUND) => true,
        _ => return Err("This attachment was saved by a newer version of Driftleaf".into()),
    };
    Ok(Some(ChunkLayout { count, chunk_size, size, bound }))
}

/// Associated data for chunk `index` of a bound attachment. The Node reference in
/// src/main/vault.ts builds the identical string.
fn chunk_aad(id: &str, index: u64, layout: &ChunkLayout) -> Vec<u8> {
    format!(
        "driftleaf-attachment-chunk-v2:{}:{index}:{}:{}",
        id.to_ascii_lowercase(),
        layout.count,
        layout.size
    )
    .into_bytes()
}

/// A large attachment being received piece by piece (see `Branch::begin_attachment_upload`).
/// Pieces are encrypted and written as chunks as soon as a chunk's worth has arrived, so
/// only one chunk is ever held in memory, whatever the attachment's size.
pub struct AttachmentUpload {
    id: String,
    name: String,
    mime_type: String,
    layout: ChunkLayout,
    buffer: Vec<u8>,
    next_index: u64,
    received: u64,
}

impl AttachmentUpload {
    pub fn id(&self) -> &str {
        &self.id
    }
}

fn attachments_directory(root: &Path) -> PathBuf {
    root.join(DRIFTLEAF_DIR).join("attachments")
}

/// Decrypts an attachment piece by piece, handing each piece to `sink` (an error from it
/// stops the read and is returned), so a caller that only needs to know the attachment is
/// intact, or to write it somewhere, never holds all of it. Single-file attachments are
/// one piece. A chunked one is checked against its metadata as it goes: every chunk must
/// authenticate (for a bound attachment, in its own position), be exactly `chunkSize` bytes
/// except the last, and the total must equal `size`.
pub(crate) fn for_each_attachment_piece(
    root: &Path,
    key: &Key,
    meta: &Value,
    mut sink: impl FnMut(&[u8]) -> Result<(), String>,
) -> Result<(), String> {
    let id = meta["id"].as_str().filter(|id| valid_id(id)).ok_or("Invalid attachment ID")?;
    let directory = attachments_directory(root);
    match chunk_layout(meta)? {
        Some(layout) => {
            let mut total = 0u64;
            for index in 0..layout.count {
                let path = directory.join(format!("{id}.chunks")).join(format!("{index}.enc"));
                let bytes = fs::read(path).map_err(|error| {
                    if error.kind() == std::io::ErrorKind::NotFound {
                        "This attachment's encrypted chunk is missing".to_string()
                    } else {
                        error.to_string()
                    }
                })?;
                let corrupted = |_| "Attachment is corrupted and cannot be decrypted".to_string();
                let plaintext = if layout.bound {
                    decrypt_with_aad(&bytes, key, &chunk_aad(id, index, &layout)).map_err(corrupted)?
                } else {
                    decrypt(&bytes, key).map_err(corrupted)?
                };
                let expected = if index + 1 == layout.count {
                    layout.size - index * layout.chunk_size
                } else {
                    layout.chunk_size
                };
                if plaintext.len() as u64 != expected {
                    return Err("Attachment is corrupted and cannot be decrypted".into());
                }
                total += expected;
                sink(&plaintext)?;
            }
            debug_assert_eq!(total, layout.size);
            Ok(())
        }
        None => {
            let bytes = fs::read(directory.join(format!("{id}.enc"))).map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    "This attachment's encrypted file is missing".to_string()
                } else {
                    error.to_string()
                }
            })?;
            let data = decrypt(&bytes, key)
                .map_err(|_| "Attachment is corrupted and cannot be decrypted".to_string())?;
            sink(&data)
        }
    }
}
/// An attachment is added the moment it is pasted, but the note that refers to it is only
/// saved a moment later (or not at all if that save fails and is retried). Cleanup
/// therefore never touches anything this recent.
pub const ATTACHMENT_UNUSED_GRACE_MS: u64 = 24 * 60 * 60 * 1000;

// ATTACHMENT_REFERENCE in vault.ts. Matched on the decrypted bytes directly: the pattern is
// pure ASCII, so this finds exactly what the reference implementation finds in the
// (lossily) decoded text, without rejecting a note that is not valid UTF-8.
fn attachment_reference() -> &'static regex::bytes::Regex {
    static PATTERN: OnceLock<regex::bytes::Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        regex::bytes::Regex::new(
            r"(?i-u)attachment:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})",
        )
        .expect("attachment reference pattern is valid")
    })
}

/// Mirrors cleanAttachmentName(). The original filename is only ever shown to the user and
/// offered as a default when saving a copy; it is never used as a path inside the branch.
/// This strips anything that could still make it one when it is suggested to a save dialog
/// or written by an export.
pub(crate) fn clean_attachment_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let stripped: String = base
        .chars()
        .filter(|c| !matches!(c, '\u{0000}'..='\u{001f}' | '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        .collect();
    // `.slice(0, 200)` counts UTF-16 code units. A character that would straddle the limit
    // is dropped whole here; JS would keep its lone leading surrogate, which a Rust string
    // cannot hold.
    let mut cleaned = String::new();
    let mut units = 0;
    for c in js_trim(&stripped).chars() {
        units += c.len_utf16();
        if units > 200 {
            break;
        }
        cleaned.push(c);
    }
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "attachment".into()
    } else {
        cleaned
    }
}

/// Mirrors cleanMimeType(): `type/subtype` made of `[a-z0-9][a-z0-9.+-]{0,60}` on each
/// side, lower-cased; anything else becomes `application/octet-stream`.
pub(crate) fn clean_mime_type(mime_type: &str) -> String {
    fn token(part: &str) -> bool {
        let bytes = part.as_bytes();
        (1..=61).contains(&bytes.len())
            && bytes[0].is_ascii_alphanumeric()
            && bytes[1..]
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-'))
    }
    match mime_type.split_once('/') {
        Some((kind, subtype)) if token(kind) && token(subtype) => mime_type.to_ascii_lowercase(),
        _ => "application/octet-stream".into(),
    }
}

fn number(value: &Value) -> f64 {
    value.as_f64().unwrap_or(0.0)
}

impl Branch {
    pub(crate) fn attachments(&self) -> &[Value] {
        self.manifest["attachments"].as_array().map(Vec::as_slice).unwrap_or(&[])
    }

    fn attachments_mut(&mut self) -> &mut Vec<Value> {
        // open_branch() already defaults this to an array; the check stays as a safeguard.
        if !self.manifest["attachments"].is_array() {
            self.manifest["attachments"] = json!([]);
        }
        self.manifest["attachments"].as_array_mut().unwrap()
    }

    pub(crate) fn attachment_path(&self, id: &str) -> Result<PathBuf, String> {
        if !valid_id(id) {
            return Err("Invalid attachment ID".into());
        }
        Ok(self
            .root
            .join(DRIFTLEAF_DIR)
            .join("attachments")
            .join(format!("{id}.enc")))
    }

    fn attachment_chunk_directory(&self, id: &str) -> Result<PathBuf, String> {
        if !valid_id(id) {
            return Err("Invalid attachment ID".into());
        }
        Ok(self
            .root
            .join(DRIFTLEAF_DIR)
            .join("attachments")
            .join(format!("{id}.chunks")))
    }

    fn attachment_chunk_path(&self, id: &str, index: usize) -> Result<PathBuf, String> {
        Ok(self
            .attachment_chunk_directory(id)?
            .join(format!("{index}.enc")))
    }

    /// Mirrors listAttachments().
    pub fn list_attachments(&self) -> Value {
        Value::Array(self.attachments().to_vec())
    }

    /// Mirrors addAttachment(). File first, manifest second (the same "disk first" order as
    /// create_note): a crash between the two leaves an unindexed ciphertext file the health
    /// check reports, never an index entry for bytes that were not written.
    pub fn add_attachment(&mut self, name: &str, mime_type: &str, data: &[u8]) -> Result<Value, String> {
        if data.is_empty() {
            return Err("That file is empty".into());
        }
        if data.len() > ATTACHMENT_MAX_BYTES {
            return Err(format!(
                "Attachments can be at most {} MB",
                ATTACHMENT_MAX_BYTES / (1024 * 1024)
            ));
        }
        if data.len() > ATTACHMENT_CHUNK_BYTES {
            // The same path as a streamed upload: one chunk at a time, and a failure partway
            // (a full disk at chunk 60 of 128, say) removes the chunks already written,
            // because nothing indexes them and nothing would ever remove them.
            let mut upload = self.begin_attachment_upload(name, mime_type, data.len() as u64)?;
            for piece in data.chunks(ATTACHMENT_CHUNK_BYTES) {
                if let Err(error) = self.append_attachment_upload(&mut upload, piece) {
                    self.abort_attachment_upload(&upload);
                    return Err(error);
                }
            }
            return self.finish_attachment_upload(upload);
        }
        let id = random_uuid_v4();
        let meta = json!({
            "id": id,
            "name": clean_attachment_name(name),
            "mimeType": clean_mime_type(mime_type),
            "size": data.len(),
            "createdAt": now_ms(),
        });
        let file_path = self.attachment_path(&id)?;
        fs::create_dir_all(file_path.parent().ok_or("Invalid path")?).map_err(|e| e.to_string())?;
        write_file_atomic(&file_path, &encrypt_with_aad(data, &self.key, b"")?)?;
        self.attachments_mut().push(meta.clone());
        // Never deferred by an import's batch: the file is already on disk, and an entry the
        // manifest has not recorded would be an attachment the notes cannot find.
        if let Err(err) = self.write_manifest_now() {
            self.attachments_mut().retain(|item| item["id"] != id.as_str());
            let _ = fs::remove_file(file_path);
            return Err(err);
        }
        Ok(meta)
    }

    /// Starts receiving an attachment larger than one chunk without holding it: the caller
    /// declares the exact `size`, feeds the bytes to `append_attachment_upload` in any piece
    /// sizes, then calls `finish_attachment_upload` (or `abort_attachment_upload`). The size
    /// is declared up front because each chunk's authentication covers the total size and
    /// chunk count. Nothing is indexed until `finish`, so an abandoned upload is only
    /// unreferenced ciphertext.
    pub fn begin_attachment_upload(
        &self,
        name: &str,
        mime_type: &str,
        size: u64,
    ) -> Result<AttachmentUpload, String> {
        if size == 0 {
            return Err("That file is empty".into());
        }
        if size > ATTACHMENT_MAX_BYTES as u64 {
            return Err(format!("Attachments can be at most {} MB", ATTACHMENT_MAX_BYTES / (1024 * 1024)));
        }
        if size <= ATTACHMENT_CHUNK_BYTES as u64 {
            return Err("This attachment fits in one piece and is added directly".into());
        }
        let id = random_uuid_v4();
        let layout = chunk_layout(&json!({
            "size": size,
            "chunkSize": ATTACHMENT_CHUNK_BYTES,
            "chunkCount": size.div_ceil(ATTACHMENT_CHUNK_BYTES as u64),
            "chunkFormat": ATTACHMENT_CHUNK_FORMAT_BOUND,
        }))?
        .ok_or_else(chunk_metadata_invalid)?;
        fs::create_dir_all(self.attachment_chunk_directory(&id)?).map_err(|e| e.to_string())?;
        Ok(AttachmentUpload {
            id,
            name: clean_attachment_name(name),
            mime_type: clean_mime_type(mime_type),
            layout,
            buffer: Vec::new(),
            next_index: 0,
            received: 0,
        })
    }

    fn write_upload_chunk(&self, upload: &mut AttachmentUpload, plaintext: &[u8]) -> Result<(), String> {
        let aad = chunk_aad(&upload.id, upload.next_index, &upload.layout);
        let path = self.attachment_chunk_path(&upload.id, upload.next_index as usize)?;
        write_file_atomic(&path, &encrypt_with_aad(plaintext, &self.key, &aad)?)?;
        upload.next_index += 1;
        Ok(())
    }

    /// Adds the next bytes. Every full chunk is encrypted and written at once; at most one
    /// chunk's worth stays in memory. Refuses more bytes than were declared.
    pub fn append_attachment_upload(&self, upload: &mut AttachmentUpload, bytes: &[u8]) -> Result<(), String> {
        if upload.received + bytes.len() as u64 > upload.layout.size {
            return Err("More data arrived than the attachment's declared size".into());
        }
        upload.received += bytes.len() as u64;
        upload.buffer.extend_from_slice(bytes);
        let chunk_size = upload.layout.chunk_size as usize;
        while upload.buffer.len() >= chunk_size {
            let rest = upload.buffer.split_off(chunk_size);
            let chunk = std::mem::replace(&mut upload.buffer, rest);
            self.write_upload_chunk(upload, &chunk)?;
        }
        Ok(())
    }

    /// Writes the last chunk and records the attachment. Fails, and removes what was
    /// written, unless exactly the declared number of bytes arrived.
    pub fn finish_attachment_upload(&mut self, mut upload: AttachmentUpload) -> Result<Value, String> {
        let outcome = (|| -> Result<Value, String> {
            if !upload.buffer.is_empty() {
                let last = std::mem::take(&mut upload.buffer);
                self.write_upload_chunk(&mut upload, &last)?;
            }
            if upload.received != upload.layout.size || upload.next_index != upload.layout.count {
                return Err("The attachment ended before all of its data arrived".into());
            }
            Ok(json!({
                "id": upload.id,
                "name": upload.name,
                "mimeType": upload.mime_type,
                "size": upload.layout.size,
                "createdAt": now_ms(),
                "chunkSize": upload.layout.chunk_size,
                "chunkCount": upload.layout.count,
                "chunkFormat": ATTACHMENT_CHUNK_FORMAT_BOUND,
            }))
        })();
        let meta = match outcome {
            Ok(meta) => meta,
            Err(error) => {
                self.abort_attachment_upload(&upload);
                return Err(error);
            }
        };
        self.attachments_mut().push(meta.clone());
        // Never deferred by an import's batch (see add_attachment).
        if let Err(error) = self.write_manifest_now() {
            self.attachments_mut().retain(|item| item["id"] != upload.id.as_str());
            self.abort_attachment_upload(&upload);
            return Err(error);
        }
        Ok(meta)
    }

    /// Removes the chunks of an upload that will not be finished. Best effort.
    pub fn abort_attachment_upload(&self, upload: &AttachmentUpload) {
        if let Ok(directory) = self.attachment_chunk_directory(&upload.id) {
            let _ = fs::remove_dir_all(directory);
        }
    }

    /// The manifest record of one attachment, without reading its bytes.
    pub fn attachment_meta(&self, id: &str) -> Result<Value, String> {
        self.attachments()
            .iter()
            .find(|item| item["id"] == id)
            .cloned()
            .ok_or_else(|| "Attachment not found".to_string())
    }

    /// Decrypts an attachment into `out` one piece at a time, so a 512 MB attachment is never
    /// held whole. Returns its manifest record. On error `out` may hold a partial copy.
    pub fn write_attachment_to(&self, id: &str, out: &mut dyn std::io::Write) -> Result<Value, String> {
        let meta = self.attachment_meta(id)?;
        for_each_attachment_piece(&self.root, &self.key, &meta, |piece| {
            out.write_all(piece).map_err(|error| error.to_string())
        })?;
        Ok(meta)
    }

    /// Mirrors readAttachment(): the manifest record and the decrypted bytes.
    pub fn read_attachment(&self, id: &str) -> Result<(Value, Vec<u8>), String> {
        let meta = self
            .attachments()
            .iter()
            .find(|item| item["id"] == id)
            .cloned()
            .ok_or("Attachment not found")?;
        let capacity = meta["size"].as_u64().unwrap_or(0).min(ATTACHMENT_MAX_BYTES as u64) as usize;
        let mut data = Vec::with_capacity(capacity);
        for_each_attachment_piece(&self.root, &self.key, &meta, |piece| {
            data.extend_from_slice(piece);
            Ok(())
        })?;
        Ok((meta, data))
    }

    /// Mirrors findUnusedAttachments(): attachments no note refers to. Trashed notes count
    /// as referring (restoring one must bring its images back with it), so do the saved
    /// versions of every note (restoring a version must too), and anything added
    /// within ATTACHMENT_UNUSED_GRACE_MS of `now_ms` is never reported. If any note cannot
    /// be read this fails rather than guess: treating an unreadable note as "refers to
    /// nothing" could delete its attachments.
    pub fn find_unused_attachments(&self, now_ms: u64) -> Result<Vec<Value>, String> {
        let attachments = self.attachments();
        if attachments.is_empty() {
            return Ok(Vec::new());
        }
        let mut referenced: HashSet<String> = HashSet::new();
        let live_notes = self.manifest["notes"].as_array().into_iter().flatten();
        let trashed_notes = self
            .trash()
            .iter()
            .filter(|entry| entry["kind"] == "note")
            .map(|entry| &entry["meta"]);
        for meta in live_notes.chain(trashed_notes) {
            let content = self
                .note_path(meta["id"].as_str().unwrap_or(""))
                .ok()
                .and_then(|path| fs::read(path).ok())
                .and_then(|bytes| decrypt(&bytes, &self.key).ok())
                .ok_or_else(|| {
                    format!(
                        "Could not read \"{}\", so unused attachments cannot be worked out safely",
                        meta["title"].as_str().unwrap_or("")
                    )
                })?;
            for found in attachment_reference().captures_iter(&content) {
                referenced.insert(String::from_utf8_lossy(&found[1]).to_ascii_lowercase());
            }
            // Saved versions refer to attachments too: removing one would leave a restored
            // version with a broken image. A version that no longer decrypts cannot be
            // restored, so it protects nothing; any other read failure stops the cleanup.
            let Ok(history) = self.note_history_path(meta["id"].as_str().unwrap_or("")) else {
                continue;
            };
            let versions = match fs::read_dir(&history) {
                Ok(entries) => entries,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error.to_string()),
            };
            for entry in versions.flatten() {
                if !entry.file_type().is_ok_and(|kind| kind.is_file())
                    || !entry.file_name().to_string_lossy().ends_with(".enc")
                {
                    continue;
                }
                let bytes = fs::read(entry.path()).map_err(|error| error.to_string())?;
                let Ok(version) = decrypt(&bytes, &self.key) else { continue };
                for found in attachment_reference().captures_iter(&version) {
                    referenced.insert(String::from_utf8_lossy(&found[1]).to_ascii_lowercase());
                }
            }
        }
        let now = now_ms as f64;
        Ok(attachments
            .iter()
            .filter(|item| {
                !referenced.contains(&item["id"].as_str().unwrap_or("").to_ascii_lowercase())
                    && number(&item["createdAt"]) + ATTACHMENT_UNUSED_GRACE_MS as f64 <= now
            })
            .cloned()
            .collect())
    }

    /// Mirrors listAttachmentUsage(): every attachment with the notes that refer to it, as
    /// `{ ...meta, usedBy: [{ id, title, folderPath, trashed }] }`, newest first. This is a
    /// listing, not a safety decision, so a note that cannot be read is simply skipped.
    pub fn attachment_usage(&self) -> Value {
        let mut used_by: std::collections::HashMap<String, Vec<Value>> = std::collections::HashMap::new();
        let live = self.manifest["notes"].as_array().into_iter().flatten().map(|meta| (meta, false));
        let trashed = self
            .trash()
            .iter()
            .filter(|entry| entry["kind"] == "note")
            .map(|entry| (&entry["meta"], true));
        for (meta, is_trashed) in live.chain(trashed) {
            let Some(content) = self
                .note_path(meta["id"].as_str().unwrap_or(""))
                .ok()
                .and_then(|path| fs::read(path).ok())
                .and_then(|bytes| decrypt(&bytes, &self.key).ok())
            else {
                continue;
            };
            let mut seen: HashSet<String> = HashSet::new();
            for found in attachment_reference().captures_iter(&content) {
                let id = String::from_utf8_lossy(&found[1]).to_ascii_lowercase();
                if seen.insert(id.clone()) {
                    used_by.entry(id).or_default().push(json!({
                        "id": meta["id"],
                        "title": meta["title"],
                        "folderPath": meta["folderPath"],
                        "trashed": is_trashed,
                    }));
                }
            }
        }
        let mut items: Vec<Value> = self
            .attachments()
            .iter()
            .map(|item| {
                let mut entry = item.clone();
                let id = item["id"].as_str().unwrap_or("").to_ascii_lowercase();
                entry["usedBy"] = Value::Array(used_by.remove(&id).unwrap_or_default());
                entry
            })
            .collect();
        items.sort_by(|a, b| {
            number(&b["createdAt"]).partial_cmp(&number(&a["createdAt"])).unwrap_or(std::cmp::Ordering::Equal)
        });
        Value::Array(items)
    }

    /// Deletes the half-written temporary files a crash or a full disk leaves in the
    /// attachments folder (`write_file_atomic` stages every file as `.<name>.tmp-<random>`
    /// and renames it into place, so a temp file is never part of an attachment). Anything
    /// younger than ATTACHMENT_UNUSED_GRACE_MS may belong to a write in progress and stays.
    ///
    /// Only these are removed. Ciphertext that no manifest entry points to is left alone and
    /// stays a health-check warning: after a damaged manifest has been rebuilt it can be the
    /// only copy of an attachment. Best effort: returns how many files were removed.
    pub fn remove_stale_attachment_temp_files(&self, now_ms: u64) -> usize {
        fn sweep(directory: &Path, now_ms: u64, removed: &mut usize) {
            let Ok(entries) = fs::read_dir(directory) else { return };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                let Ok(kind) = entry.file_type() else { continue };
                if kind.is_dir() {
                    if name.ends_with(".chunks") {
                        sweep(&entry.path(), now_ms, removed);
                    }
                } else if kind.is_file() && name.starts_with('.') && name.contains(".tmp-") {
                    let modified = entry
                        .metadata()
                        .and_then(|metadata| metadata.modified())
                        .ok()
                        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|age| age.as_millis() as u64);
                    // An unreadable timestamp is treated as recent: never guess towards deleting.
                    if modified.is_some_and(|at| now_ms.saturating_sub(at) >= ATTACHMENT_UNUSED_GRACE_MS)
                        && fs::remove_file(entry.path()).is_ok()
                    {
                        *removed += 1;
                    }
                }
            }
        }
        let mut removed = 0;
        sweep(&attachments_directory(&self.root), now_ms, &mut removed);
        removed
    }

    /// Encrypted attachment data that no manifest entry points to: a `<id>.enc` file or an
    /// `<id>.chunks` directory whose id is not in the attachment list. This is what a failed
    /// upload, a crash between writing the data and saving the manifest, or an entry lost to
    /// manifest damage leaves behind. Returns `(path, bytes)` for each.
    ///
    /// Never automatic (see `remove_stale_attachment_temp_files`): after a manifest has been
    /// rebuilt this can be the only copy of an attachment, so a person looks at the count
    /// first. Left out: anything in `in_progress` (uploads still being received), anything
    /// modified within ATTACHMENT_UNUSED_GRACE_MS or with an unreadable timestamp, temp
    /// files, and names that are not an attachment id.
    pub fn find_orphan_attachment_data(
        &self,
        now_ms: u64,
        in_progress: &HashSet<String>,
    ) -> Vec<(PathBuf, u64)> {
        fn modified_ms(metadata: &fs::Metadata) -> Option<u64> {
            metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|age| age.as_millis() as u64)
        }
        let known: HashSet<String> = self
            .attachments()
            .iter()
            .filter_map(|item| item["id"].as_str().map(str::to_lowercase))
            .collect();
        let Ok(entries) = fs::read_dir(attachments_directory(&self.root)) else {
            return Vec::new();
        };
        let mut orphans = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let Ok(kind) = entry.file_type() else { continue };
            let id = if kind.is_file() {
                name.strip_suffix(".enc")
            } else if kind.is_dir() {
                name.strip_suffix(".chunks")
            } else {
                None
            };
            let Some(id) = id.filter(|id| valid_id(id)) else { continue };
            let id = id.to_lowercase();
            if known.contains(&id) || in_progress.iter().any(|open| open.to_lowercase() == id) {
                continue;
            }
            let Ok(metadata) = entry.metadata() else { continue };
            let mut newest = modified_ms(&metadata);
            let mut bytes = if kind.is_file() { metadata.len() } else { 0 };
            if kind.is_dir() {
                let Ok(inner) = fs::read_dir(entry.path()) else { continue };
                for file in inner.flatten() {
                    let Ok(file_metadata) = file.metadata() else {
                        newest = None;
                        break;
                    };
                    bytes += file_metadata.len();
                    newest = match (newest, modified_ms(&file_metadata)) {
                        (Some(a), Some(b)) => Some(a.max(b)),
                        _ => None,
                    };
                }
            }
            if newest.is_some_and(|at| now_ms.saturating_sub(at) >= ATTACHMENT_UNUSED_GRACE_MS) {
                orphans.push((entry.path(), bytes));
            }
        }
        orphans
    }

    /// Deletes what `find_orphan_attachment_data` reports and returns `{ removed, bytes }`.
    /// The list is found again here, so only what is still orphaned at this moment goes.
    pub fn remove_orphan_attachment_data(
        &self,
        now_ms: u64,
        in_progress: &HashSet<String>,
    ) -> Result<Value, String> {
        let mut removed = 0u64;
        let mut bytes = 0u64;
        let mut first_error = None;
        for (path, size) in self.find_orphan_attachment_data(now_ms, in_progress) {
            let result = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
            match result {
                Ok(()) => {
                    removed += 1;
                    bytes += size;
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    first_error.get_or_insert(err.to_string());
                }
            }
        }
        match first_error {
            Some(err) => Err(err),
            None => Ok(json!({ "removed": removed, "bytes": bytes })),
        }
    }

    /// Mirrors removeAttachment(): deletes one attachment the user chose, whether or not a
    /// note still refers to it (the caller has warned them). The manifest forgets it first,
    /// then the file is removed.
    pub fn remove_attachment(&mut self, id: &str) -> Result<(), String> {
        let meta = self
            .attachments()
            .iter()
            .find(|item| item["id"] == id)
            .cloned();
        if meta.is_none() {
            return Err("Attachment not found".into());
        }
        let previous = self.manifest["attachments"].clone();
        self.attachments_mut().retain(|item| item["id"] != id);
        if let Err(err) = self.write_manifest() {
            self.manifest["attachments"] = previous;
            return Err(err);
        }
        match fs::remove_file(self.attachment_path(id).map_err(|_| "Attachment not found".to_string())?) {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err.to_string()),
            _ => Ok(()),
        }?;
        if meta.as_ref().is_some_and(|item| item["chunkCount"].as_u64().unwrap_or(0) > 0) {
            match fs::remove_dir_all(self.attachment_chunk_directory(id)?) {
                Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err.to_string()),
                _ => Ok(()),
            }?;
        }
        Ok(())
    }

    /// Mirrors removeUnusedAttachments(): the manifest forgets them first, then the files
    /// are removed. Returns `{ removed, bytes }`.
    pub fn remove_unused_attachments(&mut self, now_ms: u64) -> Result<Value, String> {
        let unused = self.find_unused_attachments(now_ms)?;
        if unused.is_empty() {
            return Ok(json!({ "removed": 0, "bytes": 0 }));
        }
        let unused_ids: HashSet<&str> = unused.iter().filter_map(|item| item["id"].as_str()).collect();
        let previous = self.manifest["attachments"].clone();
        self.attachments_mut()
            .retain(|item| !item["id"].as_str().is_some_and(|id| unused_ids.contains(id)));
        if let Err(err) = self.write_manifest() {
            self.manifest["attachments"] = previous;
            return Err(err);
        }
        let mut first_error = None;
        for id in &unused_ids {
            let removed = (|| {
                match fs::remove_file(self.attachment_path(id)?) {
                    Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
                        return Err(err.to_string());
                    }
                    _ => {}
                }
                if let Some(meta) = unused.iter().find(|item| item["id"].as_str() == Some(id)) {
                    if meta["chunkCount"].as_u64().unwrap_or(0) > 0 {
                        match fs::remove_dir_all(self.attachment_chunk_directory(id)?) {
                            Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
                                return Err(err.to_string());
                            }
                            _ => {}
                        }
                    }
                }
                Ok(())
            })();
            if let Err(err) = removed {
                first_error.get_or_insert(err);
            }
        }
        if let Some(err) = first_error {
            return Err(err);
        }
        let bytes = unused.iter().fold(0u64, |total, item| {
            total + item["size"].as_u64().unwrap_or_else(|| number(&item["size"]) as u64)
        });
        Ok(json!({ "removed": unused.len(), "bytes": bytes }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{random_hex, test_support::legacy_key_branch};

    fn temp_root(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!("driftleaf-attachment-unit-{label}-{}", random_hex(8)))
    }

    fn id_of(meta: &Value) -> String {
        meta["id"].as_str().unwrap().to_string()
    }

    #[test]
    fn names_are_reduced_to_a_safe_display_name() {
        assert_eq!(clean_attachment_name("photo.png"), "photo.png");
        assert_eq!(clean_attachment_name("/home/me/photo.png"), "photo.png");
        assert_eq!(clean_attachment_name("C:\\Users\\me\\a<b>:\"c|?*.png"), "abc.png");
        assert_eq!(clean_attachment_name("mixed/sep\\last one.pdf"), "last one.pdf");
        assert_eq!(clean_attachment_name("  spaced.txt\u{FEFF} "), "spaced.txt");
        assert_eq!(clean_attachment_name("line\nbreak\t.txt"), "linebreak.txt");
        for empty in ["", "   ", ".", "..", "dir/", "a/..", "\u{0001}\u{001f}", "???"] {
            assert_eq!(clean_attachment_name(empty), "attachment", "{empty:?}");
        }
        // Only the control range U+0000..U+001F is stripped; DEL and beyond are kept.
        assert_eq!(clean_attachment_name("a\u{007f}b"), "a\u{007f}b");
        assert_eq!(clean_attachment_name("日本語 🌿.png"), "日本語 🌿.png");
    }

    #[test]
    fn names_are_cut_at_200_utf16_units() {
        assert_eq!(clean_attachment_name(&"a".repeat(300)), "a".repeat(200));
        // Each 🌿 is two UTF-16 units, so 100 of them fill the limit exactly.
        assert_eq!(clean_attachment_name(&"🌿".repeat(150)), "🌿".repeat(100));
        // Trimming happens before the cut, so a space left at the cut point survives.
        let cut_on_space = format!("{} tail", "a".repeat(199));
        assert_eq!(clean_attachment_name(&cut_on_space), format!("{} ", "a".repeat(199)));
    }

    #[test]
    fn mime_types_are_validated_and_lower_cased() {
        assert_eq!(clean_mime_type("image/png"), "image/png");
        assert_eq!(clean_mime_type("Image/SVG+XML"), "image/svg+xml");
        assert_eq!(
            clean_mime_type("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        );
        for bad in [
            "",
            "png",
            "image/",
            "/png",
            "image/png; charset=utf-8",
            "image/png/extra",
            "image /png",
            ".image/png",
            "image/+png",
            "imagé/png",
            "text/html\n",
        ] {
            assert_eq!(clean_mime_type(bad), "application/octet-stream", "{bad:?}");
        }
        // One leading character plus at most 60 more on each side.
        let longest = format!("{}/{}", "a".repeat(61), "b".repeat(61));
        assert_eq!(clean_mime_type(&longest), longest);
        assert_eq!(
            clean_mime_type(&format!("{}/b", "a".repeat(62))),
            "application/octet-stream"
        );
    }

    #[test]
    fn attachments_round_trip_encrypted_and_are_bounded() {
        let root = temp_root("roundtrip");
        let mut branch = legacy_key_branch(&root);
        let data: Vec<u8> = (0..=255u8).cycle().take(5000).collect();
        let meta = branch.add_attachment("../../etc/Photo.PNG", "IMAGE/PNG", &data).unwrap();
        let id = id_of(&meta);
        assert_eq!(meta["name"], "Photo.PNG");
        assert_eq!(meta["mimeType"], "image/png");
        assert_eq!(meta["size"], 5000);
        assert_eq!(
            meta.as_object().unwrap().keys().collect::<Vec<_>>(),
            ["id", "name", "mimeType", "size", "createdAt"]
        );

        let on_disk = fs::read(branch.attachment_path(&id).unwrap()).unwrap();
        assert_eq!(on_disk.len(), 12 + 16 + data.len());
        assert!(!on_disk.windows(16).any(|window| window == &data[..16]));
        let (read_meta, read_data) = branch.read_attachment(&id).unwrap();
        assert_eq!(read_meta, meta);
        assert_eq!(read_data, data);

        // Recorded in the manifest on disk, not just in memory.
        let reopened = Branch::open(&root, "").unwrap();
        assert_eq!(reopened.list_attachments().as_array().unwrap().len(), 1);
        assert_eq!(reopened.read_attachment(&id).unwrap().1, data);

        assert_eq!(branch.add_attachment("empty", "text/plain", &[]).err(), Some("That file is empty".into()));
        let too_big = vec![0u8; ATTACHMENT_MAX_BYTES + 1];
        assert_eq!(
            branch.add_attachment("big", "text/plain", &too_big).err(),
            Some("Attachments can be at most 512 MB".into())
        );
        let chunked = vec![42u8; ATTACHMENT_CHUNK_BYTES + 123];
        let chunked_meta = branch
            .add_attachment("chunked.bin", "application/octet-stream", &chunked)
            .unwrap();
        assert_eq!(chunked_meta["chunkSize"], json!(ATTACHMENT_CHUNK_BYTES));
        assert_eq!(chunked_meta["chunkCount"], json!(2));
        assert_eq!(
            branch.read_attachment(&id_of(&chunked_meta)).unwrap().1,
            chunked
        );
        assert_eq!(branch.attachments().len(), 2);
        assert_eq!(
            branch.read_attachment("11111111-1111-1111-1111-111111111111").err(),
            Some("Attachment not found".into())
        );

        let file = branch.attachment_path(&id).unwrap();
        let mut damaged = on_disk.clone();
        damaged[30] ^= 1;
        fs::write(&file, damaged).unwrap();
        assert_eq!(
            branch.read_attachment(&id).err(),
            Some("Attachment is corrupted and cannot be decrypted".into())
        );
        fs::remove_file(&file).unwrap();
        assert_eq!(
            branch.read_attachment(&id).err(),
            Some("This attachment's encrypted file is missing".into())
        );

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn unused_cleanup_spares_referenced_trashed_and_recent_attachments() {
        let root = temp_root("unused");
        let mut branch = legacy_key_branch(&root);
        let live = id_of(&branch.add_attachment("live.png", "image/png", b"live").unwrap());
        let trashed = id_of(&branch.add_attachment("trashed.png", "image/png", b"trashed").unwrap());
        let unused = id_of(&branch.add_attachment("unused.png", "image/png", b"unused!").unwrap());
        let recent = id_of(&branch.add_attachment("recent.png", "image/png", b"recent").unwrap());

        let keeper = id_of(&branch.create_note("", "Keeper").unwrap());
        // References are matched case-insensitively.
        branch
            .write_note(&keeper, &format!("![a](ATTACHMENT:{})", live.to_uppercase()))
            .unwrap();
        let gone = id_of(&branch.create_note("", "Gone").unwrap());
        branch.write_note(&gone, &format!("[b](attachment:{trashed})")).unwrap();
        branch.delete_note(&gone).unwrap();

        let now = 100 * ATTACHMENT_UNUSED_GRACE_MS;
        for item in branch.manifest["attachments"].as_array_mut().unwrap() {
            let fresh = item["id"] == recent.as_str();
            item["createdAt"] = json!(if fresh { now - 1 } else { now - ATTACHMENT_UNUSED_GRACE_MS });
        }

        let found = branch.find_unused_attachments(now).unwrap();
        assert_eq!(found.iter().map(id_of).collect::<Vec<_>>(), [unused.clone()]);
        assert_eq!(
            branch.remove_unused_attachments(now).unwrap(),
            json!({ "removed": 1, "bytes": 7 })
        );
        assert!(!branch.attachment_path(&unused).unwrap().exists());
        for kept in [&live, &trashed, &recent] {
            assert!(branch.attachment_path(kept).unwrap().exists());
        }
        assert_eq!(Branch::open(&root, "").unwrap().attachments().len(), 3);
        assert_eq!(
            branch.remove_unused_attachments(now).unwrap(),
            json!({ "removed": 0, "bytes": 0 })
        );

        // An unreadable note (live or trashed) stops the cleanup instead of guessing.
        let note_file = branch.note_path(&gone).unwrap();
        let mut bytes = fs::read(&note_file).unwrap();
        bytes[20] ^= 1;
        fs::write(&note_file, bytes).unwrap();
        let far_future = now + 10 * ATTACHMENT_UNUSED_GRACE_MS;
        assert_eq!(
            branch.find_unused_attachments(far_future).err(),
            Some("Could not read \"Gone\", so unused attachments cannot be worked out safely".into())
        );
        assert!(branch.remove_unused_attachments(far_future).is_err());
        assert_eq!(branch.attachments().len(), 3);

        fs::remove_dir_all(&root).ok();
    }
    fn three_chunk_attachment(branch: &mut Branch) -> (String, Vec<u8>) {
        // Distinct bytes per chunk, so a swapped chunk cannot go unnoticed by the data check.
        let mut data = Vec::with_capacity(2 * ATTACHMENT_CHUNK_BYTES + 10);
        data.extend(std::iter::repeat(1u8).take(ATTACHMENT_CHUNK_BYTES));
        data.extend(std::iter::repeat(2u8).take(ATTACHMENT_CHUNK_BYTES));
        data.extend(std::iter::repeat(3u8).take(10));
        let meta = branch.add_attachment("three.bin", "application/octet-stream", &data).unwrap();
        (id_of(&meta), data)
    }

    #[test]
    fn new_chunked_attachments_bind_each_chunk_to_its_position() {
        let root = temp_root("bound-chunks");
        let mut branch = legacy_key_branch(&root);
        let (id, data) = three_chunk_attachment(&mut branch);
        assert_eq!(branch.attachments()[0]["chunkFormat"], json!(ATTACHMENT_CHUNK_FORMAT_BOUND));
        assert_eq!(branch.read_attachment(&id).unwrap().1, data);

        let paths: Vec<PathBuf> = (0..3).map(|index| branch.attachment_chunk_path(&id, index).unwrap()).collect();
        let chunk = |index: usize| paths[index].clone();
        let (first, second) = (fs::read(chunk(0)).unwrap(), fs::read(chunk(1)).unwrap());
        assert_eq!(first.len(), second.len());

        // Two full-size chunks swapped: same sizes, valid ciphertexts, wrong places.
        fs::write(chunk(0), &second).unwrap();
        fs::write(chunk(1), &first).unwrap();
        assert_eq!(
            branch.read_attachment(&id).err(),
            Some("Attachment is corrupted and cannot be decrypted".into())
        );
        // A chunk repeated in place of another is refused as well.
        fs::write(chunk(1), &second).unwrap();
        fs::write(chunk(0), &second).unwrap();
        assert!(branch.read_attachment(&id).is_err());

        // A chunk taken from another attachment of the same shape does not authenticate here.
        let (other, _) = three_chunk_attachment(&mut branch);
        fs::write(chunk(0), &first).unwrap();
        fs::write(chunk(1), &second).unwrap();
        assert_eq!(branch.read_attachment(&id).unwrap().1, data);
        fs::copy(branch.attachment_chunk_path(&other, 0).unwrap(), chunk(0)).unwrap();
        assert!(branch.read_attachment(&id).is_err());
        fs::write(chunk(0), &first).unwrap();

        // Missing and truncated chunks are reported, not read as shorter data.
        fs::remove_file(chunk(2)).unwrap();
        assert_eq!(
            branch.read_attachment(&id).err(),
            Some("This attachment's encrypted chunk is missing".into())
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn chunked_attachments_without_a_format_still_read_with_empty_associated_data() {
        let root = temp_root("legacy-chunks");
        let mut branch = legacy_key_branch(&root);
        let (id, data) = three_chunk_attachment(&mut branch);
        // Rewrite the attachment the way 0.8.5 wrote it: no chunkFormat, empty AAD.
        for index in 0..3usize {
            let start = index * ATTACHMENT_CHUNK_BYTES;
            let end = (start + ATTACHMENT_CHUNK_BYTES).min(data.len());
            let legacy = encrypt_with_aad(&data[start..end], &branch.key, b"").unwrap();
            fs::write(branch.attachment_chunk_path(&id, index).unwrap(), legacy).unwrap();
        }
        branch.attachments_mut()[0].as_object_mut().unwrap().remove("chunkFormat");
        assert_eq!(branch.read_attachment(&id).unwrap().1, data);

        // A format from the future is refused rather than read wrongly.
        branch.attachments_mut()[0]["chunkFormat"] = json!(3);
        assert_eq!(
            branch.read_attachment(&id).err(),
            Some("This attachment was saved by a newer version of Driftleaf".into())
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn chunk_metadata_must_match_the_size_exactly() {
        let meta = |count: u64, size: u64| {
            json!({ "chunkCount": count, "chunkSize": 4, "size": size })
        };
        assert!(chunk_layout(&meta(3, 10)).unwrap().is_some());
        assert!(chunk_layout(&json!({ "size": 10 })).unwrap().is_none());
        for (count, size) in [(2, 10), (4, 10), (1, 0)] {
            assert!(chunk_layout(&meta(count, size)).is_err(), "{count} chunks for {size} bytes");
        }
        assert!(chunk_layout(&meta(1, ATTACHMENT_MAX_BYTES as u64 * 2)).is_err());
        assert!(chunk_layout(&json!({ "chunkCount": 1, "chunkSize": 0, "size": 1 })).is_err());
        assert!(chunk_layout(&json!({ "chunkCount": 1, "size": 1 })).is_err());
    }
    #[test]
    fn cleanup_keeps_attachments_that_only_a_saved_version_refers_to() {
        let root = temp_root("history-references");
        let mut branch = legacy_key_branch(&root);
        let attachment = id_of(&branch.add_attachment("a.png", "image/png", b"bytes").unwrap());
        let note = id_of(&branch.create_note("", "Note").unwrap());
        branch.write_note(&note, &format!("![](attachment:{attachment})")).unwrap();
        // The image is edited out; the first save stays in the note's history.
        branch.write_note(&note, "no image any more").unwrap();
        let later = now_ms() + 10 * ATTACHMENT_UNUSED_GRACE_MS;
        assert!(branch.find_unused_attachments(later).unwrap().is_empty());

        // Once the history is gone nothing refers to it, so it is reported again.
        branch.write_note_with_history(&note, "still no image", 0).unwrap();
        assert_eq!(branch.find_unused_attachments(later).unwrap().len(), 1);
        fs::remove_dir_all(&root).ok();
    }
    #[test]
    fn only_stale_temporary_files_are_swept_and_real_attachment_data_never_is() {
        let root = temp_root("temp-sweep");
        let mut branch = legacy_key_branch(&root);
        let chunked = branch
            .add_attachment("big.bin", "application/octet-stream", &vec![1u8; ATTACHMENT_CHUNK_BYTES + 1])
            .unwrap();
        let single = branch.add_attachment("small.bin", "application/octet-stream", b"x").unwrap();
        let directory = attachments_directory(&root);
        let chunk_directory = directory.join(format!("{}.chunks", id_of(&chunked)));
        // A ciphertext file no manifest entry points to: possibly the only copy, so it stays.
        let unindexed = directory.join("11111111-1111-1111-1111-111111111111.enc");
        fs::write(&unindexed, b"unindexed").unwrap();

        let stale = [directory.join(".a.enc.tmp-0001"), chunk_directory.join(".1.enc.tmp-0002")];
        let fresh = directory.join(".b.enc.tmp-0003");
        let unrelated = directory.join(".keep-me");
        for file in stale.iter().chain([&fresh, &unrelated]) {
            fs::write(file, b"partial").unwrap();
        }
        let long_ago = std::time::SystemTime::now() - std::time::Duration::from_millis(2 * ATTACHMENT_UNUSED_GRACE_MS);
        for file in stale.iter().chain([&unrelated]) {
            fs::File::options().write(true).open(file).unwrap().set_modified(long_ago).unwrap();
        }

        assert_eq!(branch.remove_stale_attachment_temp_files(now_ms()), 2);
        assert!(stale.iter().all(|file| !file.exists()));
        assert!(fresh.exists() && unrelated.exists() && unindexed.exists());
        assert!(branch.attachment_path(&id_of(&single)).unwrap().exists());
        assert_eq!(branch.read_attachment(&id_of(&chunked)).unwrap().1.len(), ATTACHMENT_CHUNK_BYTES + 1);
        fs::remove_dir_all(&root).ok();
    }
    #[test]
    fn orphaned_attachment_data_is_counted_and_removed_only_when_old_unindexed_and_idle() {
        let root = temp_root("orphans");
        let mut branch = legacy_key_branch(&root);
        let chunked = branch
            .add_attachment("big.bin", "application/octet-stream", &vec![1u8; ATTACHMENT_CHUNK_BYTES + 1])
            .unwrap();
        let single = branch.add_attachment("small.bin", "application/octet-stream", b"x").unwrap();
        let directory = attachments_directory(&root);
        let long_ago = std::time::SystemTime::now() - std::time::Duration::from_millis(2 * ATTACHMENT_UNUSED_GRACE_MS);
        let age = |path: &Path| {
            let mut options = fs::OpenOptions::new();
            if path.is_dir() {
                // A directory cannot be opened for writing. Setting its times needs only
                // ownership on Unix; Windows needs backup semantics and attribute access.
                #[cfg(windows)]
                {
                    use std::os::windows::fs::OpenOptionsExt;
                    options
                        .access_mode(0x0100) // FILE_WRITE_ATTRIBUTES
                        .custom_flags(0x0200_0000); // FILE_FLAG_BACKUP_SEMANTICS
                }
                #[cfg(not(windows))]
                options.read(true);
            } else {
                options.write(true);
            }
            options.open(path).unwrap().set_modified(long_ago).unwrap();
        };

        // An old unindexed file, an old unindexed chunk directory, a recent unindexed file,
        // an old file belonging to an upload still in progress, and files that are not
        // attachment data at all.
        let old_file = directory.join("11111111-1111-4111-8111-111111111111.enc");
        fs::write(&old_file, vec![0u8; 100]).unwrap();
        age(&old_file);
        let old_chunks = directory.join("22222222-2222-4222-8222-222222222222.chunks");
        fs::create_dir_all(&old_chunks).unwrap();
        for (index, size) in [(0, 300usize), (1, 50)] {
            let chunk = old_chunks.join(format!("{index}.enc"));
            fs::write(&chunk, vec![0u8; size]).unwrap();
            age(&chunk);
        }
        age(&old_chunks);
        let recent = directory.join("33333333-3333-4333-8333-333333333333.enc");
        fs::write(&recent, b"recent").unwrap();
        let in_progress_id = "44444444-4444-4444-8444-444444444444";
        let in_progress_file = directory.join(format!("{in_progress_id}.enc"));
        fs::write(&in_progress_file, b"uploading").unwrap();
        age(&in_progress_file);
        let stranger = directory.join("notes.txt");
        fs::write(&stranger, b"hello").unwrap();
        age(&stranger);
        let temp = directory.join(".55555555-5555-4555-8555-555555555555.enc.tmp-1");
        fs::write(&temp, b"partial").unwrap();
        age(&temp);

        let open: HashSet<String> = [in_progress_id.to_string()].into_iter().collect();
        let mut found = branch.find_orphan_attachment_data(now_ms(), &open);
        found.sort();
        assert_eq!(found.len(), 2, "{found:?}");
        assert_eq!(found.iter().map(|(_, bytes)| bytes).sum::<u64>(), 450);

        let removed = branch.remove_orphan_attachment_data(now_ms(), &open).unwrap();
        assert_eq!(removed, json!({ "removed": 2, "bytes": 450 }));
        assert!(!old_file.exists() && !old_chunks.exists());
        assert!(recent.exists() && in_progress_file.exists() && stranger.exists() && temp.exists());
        // Indexed attachments, single-file and chunked, are untouched and still read.
        assert_eq!(branch.read_attachment(&id_of(&single)).unwrap().1, b"x");
        assert_eq!(branch.read_attachment(&id_of(&chunked)).unwrap().1.len(), ATTACHMENT_CHUNK_BYTES + 1);
        assert!(branch.find_orphan_attachment_data(now_ms(), &open).is_empty());
        fs::remove_dir_all(&root).ok();
    }

    fn pattern(length: usize) -> Vec<u8> {
        (0..length).map(|index| (index % 251) as u8).collect()
    }

    #[test]
    fn streamed_uploads_equal_what_add_attachment_stores_for_any_piece_size() {
        let root = temp_root("streamed");
        let mut branch = legacy_key_branch(&root);
        // An odd size, and an exact multiple of the chunk size (whose last chunk is full).
        for size in [2 * ATTACHMENT_CHUNK_BYTES + 10, 2 * ATTACHMENT_CHUNK_BYTES] {
            let data = pattern(size);
            let mut upload = branch.begin_attachment_upload("../big file.bin", "Application/Octet-Stream", size as u64).unwrap();
            // Pieces that straddle chunk boundaries, as a browser's slices need not match them.
            let mut offset: usize = 0;
            for piece_size in [1_000_000, 3_500_000, 123, ATTACHMENT_CHUNK_BYTES, usize::MAX] {
                let end = offset.saturating_add(piece_size).min(size);
                branch.append_attachment_upload(&mut upload, &data[offset..end]).unwrap();
                offset = end;
            }
            let meta = branch.finish_attachment_upload(upload).unwrap();
            assert_eq!(meta["name"], "big file.bin");
            assert_eq!(meta["mimeType"], "application/octet-stream");
            assert_eq!(meta["chunkFormat"], json!(ATTACHMENT_CHUNK_FORMAT_BOUND));
            assert_eq!(meta["chunkCount"], json!(size.div_ceil(ATTACHMENT_CHUNK_BYTES)));
            assert_eq!(branch.read_attachment(&id_of(&meta)).unwrap().1, data);

            // Streamed out, it is the same bytes without ever being held whole.
            let mut written = Vec::new();
            branch.write_attachment_to(&id_of(&meta), &mut written).unwrap();
            assert_eq!(written, data);
        }
        // The index on disk has both.
        assert_eq!(Branch::open(&root, "").unwrap().attachments().len(), 2);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn an_upload_that_is_short_long_or_abandoned_leaves_nothing_behind() {
        let root = temp_root("bad-uploads");
        let mut branch = legacy_key_branch(&root);
        let size = ATTACHMENT_CHUNK_BYTES + 100;
        let leftovers = |branch: &Branch| {
            fs::read_dir(attachments_directory(&branch.root)).map(|entries| entries.count()).unwrap_or(0)
        };

        let mut short = branch.begin_attachment_upload("a", "text/plain", size as u64).unwrap();
        branch.append_attachment_upload(&mut short, &pattern(size - 1)).unwrap();
        assert!(branch.finish_attachment_upload(short).is_err());
        assert_eq!(leftovers(&branch), 0);

        let mut long = branch.begin_attachment_upload("a", "text/plain", size as u64).unwrap();
        assert!(branch.append_attachment_upload(&mut long, &pattern(size + 1)).is_err());
        branch.abort_attachment_upload(&long);
        assert_eq!(leftovers(&branch), 0);

        let abandoned = branch.begin_attachment_upload("a", "text/plain", size as u64).unwrap();
        assert_eq!(leftovers(&branch), 1);
        branch.abort_attachment_upload(&abandoned);
        assert_eq!(leftovers(&branch), 0);

        assert!(branch.attachments().is_empty());
        // Sizes that are empty, over the limit, or small enough for one piece are refused.
        for bad in [0, ATTACHMENT_MAX_BYTES as u64 + 1, ATTACHMENT_CHUNK_BYTES as u64] {
            assert!(branch.begin_attachment_upload("a", "text/plain", bad).is_err(), "{bad}");
        }
        fs::remove_dir_all(&root).ok();
    }
}
