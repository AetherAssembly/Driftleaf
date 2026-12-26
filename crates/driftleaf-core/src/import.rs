//! Ports importFiles()/importZipArchive()/importTemplateArchive()/importZipEntries() from
//! src/main/vault.ts. Unlike vault.ts (which receives bare file paths from an Electron
//! picker), this runs *inside* Rust, which already owns the native file dialog in the
//! Tauri shell — so there is no separate "trusted" picker-allowlist step to reproduce here,
//! only the import logic itself.
use crate::database_import::{parse_csv_database, parse_json_database};
use crate::mutation::Branch;
use base64::{engine::general_purpose::STANDARD, Engine};
use md5::{Digest, Md5};
use quick_xml::{events::Event, Reader};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    io::Read,
    path::Path,
    sync::OnceLock,
};

// Same zip-bomb guards as vault.ts: reject by entry count, and by each entry's *uncompressed*
// size (available from the zip central directory without decompressing) before reading it.
const MAX_IMPORT_ENTRIES: usize = 20_000;
const MAX_IMPORT_ENTRY_BYTES: u64 = 20 * 1024 * 1024;
const MAX_ENEX_FILE_BYTES: u64 = 100 * 1024 * 1024;
const MAX_KEEP_ATTACHMENT_BYTES: u64 = 512 * 1024 * 1024;
// Everything one import may store as attachments. Without it a small archive could name one
// highly compressible 512 MiB entry from thousands of notes and fill the disk.
const MAX_IMPORT_ATTACHMENT_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_TEMPLATE_ARCHIVE_BYTES: usize = 25 * 1024 * 1024;

pub struct ImportResult {
    pub imported: Vec<Value>,         // note metas
    pub imported_databases: Vec<Value>, // database metas
    pub skipped: Vec<String>,
}

impl ImportResult {
    fn to_json(&self) -> Value {
        json!({
            "imported": self.imported,
            "importedDatabases": self.imported_databases,
            "skipped": self.skipped,
        })
    }
}

fn decode_strict_utf8(bytes: Vec<u8>) -> Result<String, String> {
    String::from_utf8(bytes).map_err(|_| "not valid UTF-8 text".to_string())
}

fn import_table(branch: &mut Branch, ext: &str, content: &str, title: &str, folder_path: &str) -> Result<Value, String> {
    let parsed = if ext == "csv" { parse_csv_database(content, title) } else { parse_json_database(content, title) }?;
    branch.create_database(&parsed.title, folder_path, parsed.properties, parsed.rows, None, None)
}

#[derive(Default)]
struct EnexResource {
    data: String,
    mime_type: String,
    name: String,
}

#[derive(Default)]
struct EnexNote {
    title: String,
    content: String,
    resources: Vec<EnexResource>,
}

fn xml_tag_name(name: &str) -> String {
    name.to_ascii_lowercase()
}

fn parse_enex(source: &str) -> Result<Vec<EnexNote>, String> {
    let mut reader = Reader::from_str(source);
    reader.config_mut().trim_text(false);
    let mut stack = Vec::new();
    let mut note: Option<EnexNote> = None;
    let mut resource: Option<EnexResource> = None;
    let mut notes = Vec::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(event)) => {
                let tag = xml_tag_name(event.local_name().as_ref());
                if tag == "note" {
                    note = Some(EnexNote::default());
                } else if tag == "resource" {
                    resource = Some(EnexResource::default());
                }
                stack.push(tag);
            }
            Ok(Event::Empty(event)) => {
                let tag = xml_tag_name(event.local_name().as_ref());
                if tag == "resource" {
                    if let (Some(note), Some(resource)) = (note.as_mut(), resource.take()) {
                        note.resources.push(resource);
                    }
                }
            }
            Ok(Event::Text(event)) => {
                // Content is already UTF-8. `into_inner` skips the line-ending normalization
                // that `xml_content` applies, keeping text byte-for-byte as written (as before).
                let decoded = event.into_inner();
                let text = quick_xml::escape::unescape(&decoded)
                    .map_err(|error| format!("invalid ENEX XML: {error}"))?;
                if let Some(tag) = stack.last().map(String::as_str) {
                    if let Some(resource) = resource.as_mut() {
                        match tag {
                            "data" => resource.data.push_str(&text),
                            "mime" => resource.mime_type.push_str(&text),
                            "file-name" => resource.name.push_str(&text),
                            _ => {}
                        }
                    } else if let Some(note) = note.as_mut() {
                        match tag {
                            "title" => note.title.push_str(&text),
                            "content" => note.content.push_str(&text),
                            _ => {}
                        }
                    }
                }
            }
            Ok(Event::GeneralRef(event)) => {
                let entity = event.borrow().into_inner();
                let text = event
                    .resolve_char_ref()
                    .map_err(|error| format!("invalid ENEX XML: {error}"))?
                    .map(|character| character.to_string())
                    .or_else(|| {
                        quick_xml::escape::resolve_predefined_entity(&entity).map(str::to_string)
                    })
                    .ok_or_else(|| format!("unsupported XML entity: &{entity};"))?;
                if let Some(tag) = stack.last().map(String::as_str) {
                    if let Some(resource) = resource.as_mut() {
                        match tag {
                            "data" => resource.data.push_str(&text),
                            "mime" => resource.mime_type.push_str(&text),
                            "file-name" => resource.name.push_str(&text),
                            _ => {}
                        }
                    } else if let Some(note) = note.as_mut() {
                        match tag {
                            "title" => note.title.push_str(&text),
                            "content" => note.content.push_str(&text),
                            _ => {}
                        }
                    }
                }
            }
            Ok(Event::CData(event)) => {
                let text: &str = event.as_ref();
                if stack.last().is_some_and(|tag| tag == "content") {
                    if let Some(note) = note.as_mut() {
                        note.content.push_str(&text);
                    }
                } else if stack.last().is_some_and(|tag| tag == "data") {
                    if let Some(resource) = resource.as_mut() {
                        resource.data.push_str(&text);
                    }
                }
            }
            Ok(Event::End(event)) => {
                let tag = xml_tag_name(event.local_name().as_ref());
                if tag == "resource" {
                    if let (Some(note), Some(resource)) = (note.as_mut(), resource.take()) {
                        note.resources.push(resource);
                    }
                } else if tag == "note" {
                    if let Some(note) = note.take() {
                        notes.push(note);
                    }
                }
                stack.pop();
            }
            Ok(Event::Eof) => break,
            Err(error) => return Err(format!("invalid ENEX XML: {error}")),
            _ => {}
        }
    }

    if notes.is_empty() {
        return Err("file does not contain any Evernote notes".into());
    }
    Ok(notes)
}

fn enex_body(content: &str) -> &str {
    static BODY: OnceLock<Regex> = OnceLock::new();
    let body = BODY
        .get_or_init(|| Regex::new(r"(?is)<en-note\b[^>]*>(.*?)</en-note\s*>").unwrap());
    body.captures(content)
        .and_then(|captures| captures.get(1))
        .map_or(content, |capture| capture.as_str())
}

fn enex_markdown(content: &str, resources: &std::collections::HashMap<String, Value>) -> String {
    static MEDIA: OnceLock<Regex> = OnceLock::new();
    static HASH: OnceLock<Regex> = OnceLock::new();
    static TODO: OnceLock<Regex> = OnceLock::new();
    static CHECKED: OnceLock<Regex> = OnceLock::new();
    let media = MEDIA.get_or_init(|| Regex::new(r"(?is)<en-media\b([^>]*)/?>").unwrap());
    let hash_attribute =
        HASH.get_or_init(|| Regex::new(r#"(?i)(?:^|\s)hash\s*=\s*["']([^"']*)["']"#).unwrap());
    let todo = TODO.get_or_init(|| Regex::new(r#"(?i)<en-todo\b([^>]*)/?>"#).unwrap());
    let checked =
        CHECKED.get_or_init(|| Regex::new(r#"(?i)\bchecked\s*=\s*["']true["']"#).unwrap());
    let body = enex_body(content);
    let with_media = media.replace_all(body, |captures: &regex::Captures<'_>| {
        let hash = hash_attribute
            .captures(&captures[1])
            .and_then(|attribute| attribute.get(1))
            .map(|value| value.as_str().to_ascii_lowercase());
        let Some(attachment) = hash.and_then(|hash| resources.get(&hash)) else {
            return "[Evernote attachment unavailable]".to_string();
        };
        let name = attachment["name"].as_str().unwrap_or("attachment");
        let name = name
            .replace('\\', "\\\\")
            .replace('[', "\\[")
            .replace(']', "\\]");
        let reference = format!("attachment:{}", attachment["id"].as_str().unwrap_or(""));
        if attachment["mimeType"]
            .as_str()
            .is_some_and(|mime| mime.starts_with("image/"))
        {
            format!("![{name}]({reference})")
        } else {
            format!("[{name}]({reference})")
        }
    });
    todo.replace_all(&with_media, |captures: &regex::Captures<'_>| {
        if checked.is_match(&captures[1]) {
            "[x]"
        } else {
            "[ ]"
        }
    })
    .into_owned()
}

fn google_keep_note(value: &Value) -> bool {
    value.is_object()
        && (value["textContent"].is_string() || value["listContent"].is_array())
}

fn markdown_label(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('[', "\\[")
        .replace(']', "\\]")
}

fn google_keep_content(
    note: &Value,
    attachments: &std::collections::HashMap<String, Value>,
) -> String {
    let mut parts = Vec::new();
    if let Some(text) = note["textContent"].as_str().filter(|text| !text.is_empty()) {
        parts.push(text.to_string());
    }
    if let Some(items) = note["listContent"].as_array() {
        let checklist = items
            .iter()
            .map(|item| {
                let text = item["text"].as_str().unwrap_or("");
                let checked = if item["isChecked"].as_bool().unwrap_or(false) {
                    "x"
                } else {
                    " "
                };
                format!("- [{checked}] {}", text.replace('\n', "\n  "))
            })
            .collect::<Vec<_>>()
            .join("\n");
        if !checklist.is_empty() {
            parts.push(checklist);
        }
    }
    if let Some(note_attachments) = note["attachments"].as_array() {
        let lines = note_attachments
            .iter()
            .map(|source| {
                let file_path = source["filePath"].as_str().unwrap_or("");
                let name = file_path
                    .rsplit(['/', '\\'])
                    .next()
                    .filter(|name| !name.is_empty())
                    .unwrap_or_else(|| if file_path.is_empty() { "Attachment" } else { file_path });
                let label = markdown_label(name);
                let Some(meta) = attachments.get(file_path) else {
                    return format!("- [Attachment unavailable: {label}]");
                };
                let id = meta["id"].as_str().unwrap_or("");
                let mime_type = meta["mimeType"].as_str().unwrap_or("");
                if mime_type.starts_with("image/") {
                    format!("- ![{label}](attachment:{id})")
                } else {
                    format!("- [{label}](attachment:{id})")
                }
            })
            .collect::<Vec<_>>();
        if !lines.is_empty() {
            parts.push(format!("Attachments:\n{}", lines.join("\n")));
        }
    }
    if let Some(labels) = note["labels"].as_array() {
        let labels = labels
            .iter()
            .filter_map(|label| label["name"].as_str())
            .filter(|label| !label.trim().is_empty())
            .collect::<Vec<_>>();
        if !labels.is_empty() {
            parts.push(format!("Labels: {}", labels.join(", ")));
        }
    }
    let mut flags = Vec::new();
    if note["isArchived"].as_bool().unwrap_or(false) {
        flags.push("Archived");
    }
    if note["isPinned"].as_bool().unwrap_or(false) {
        flags.push("Pinned");
    }
    if !flags.is_empty() {
        parts.push(format!("Google Keep status: {}", flags.join(", ")));
    }
    parts.join("\n\n")
}

fn safe_keep_archive_path(value: &str) -> Result<String, String> {
    let path = value.replace('\\', "/");
    if path.starts_with('/')
        || path
            .split('/')
            .any(|segment| segment == "..")
        || (path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
            && path.as_bytes().get(1) == Some(&b':'))
    {
        return Err("unsafe attachment path in Takeout archive".into());
    }
    let normalized = path
        .split('/')
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect::<Vec<_>>()
        .join("/");
    if normalized.is_empty() {
        return Err("invalid attachment path in Takeout archive".into());
    }
    Ok(normalized)
}

/// Every file in a Takeout archive as `(normalized path, name as stored)`. Built once per
/// import: looking attachments up used to rescan the whole archive for each one.
type KeepArchiveIndex = Vec<(String, String)>;

fn index_keep_archive<R: Read + std::io::Seek>(archive: &mut zip::ZipArchive<R>) -> Result<KeepArchiveIndex, String> {
    let mut entry_names = Vec::new();
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|error| error.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let original_name = entry
            .name()
            .map_err(|error| error.to_string())?
            .to_string();
        if let Ok(name) = safe_keep_archive_path(&original_name) {
            entry_names.push((name, original_name));
        }
    }
    Ok(entry_names)
}

/// The stored name of the archive entry a note's `filePath` refers to, if any.
fn find_keep_archive_entry(
    entry_names: &KeepArchiveIndex,
    note_path: &str,
    reference: &str,
) -> Result<Option<String>, String> {
    let reference = safe_keep_archive_path(reference)?;
    let note_path = safe_keep_archive_path(note_path)?;
    let relative_path = note_path
        .rsplit_once('/')
        .map(|(directory, _)| format!("{directory}/{reference}"))
        .unwrap_or_else(|| reference.clone());
    let candidates = [reference, relative_path];
    let mut matched = candidates
        .iter()
        .find_map(|candidate| {
            entry_names
                .iter()
                .find(|(name, _)| name == candidate)
                .map(|(_, original)| original.clone())
        });
    if matched.is_none() {
        for candidate in &candidates {
            let suffix = format!("/{candidate}");
            let suffix_matches = entry_names
                .iter()
                .filter(|(name, _)| name.ends_with(&suffix))
                .map(|(_, original)| original.clone())
                .collect::<Vec<_>>();
            if suffix_matches.len() == 1 {
                matched = suffix_matches.into_iter().next();
                break;
            }
            if suffix_matches.len() > 1 {
                return Err("ambiguous attachment path in Takeout archive".into());
            }
        }
    }
    Ok(matched)
}

/// The attachments one archive import has stored. Each archive entry is stored once however
/// many notes refer to it, and what the whole import stores is capped.
struct KeepArchiveAttachments {
    /// Template archives come from the network; they never get to store attachments.
    enabled: bool,
    index: Option<KeepArchiveIndex>,
    stored: std::collections::HashMap<String, Result<Value, String>>,
    bytes: u64,
}

impl KeepArchiveAttachments {
    fn new(enabled: bool) -> Self {
        Self { enabled, index: None, stored: std::collections::HashMap::new(), bytes: 0 }
    }

    /// `Ok(None)`: the archive has no such file.
    fn import<R: Read + std::io::Seek>(
        &mut self,
        branch: &mut Branch,
        archive: &mut zip::ZipArchive<R>,
        note_path: &str,
        reference: &str,
        name: &str,
        mime_type: &str,
    ) -> Result<Option<Value>, String> {
        if !self.enabled {
            return Err("attachments are not imported from template archives".into());
        }
        if self.index.is_none() {
            self.index = Some(index_keep_archive(archive)?);
        }
        let Some(entry_name) = find_keep_archive_entry(self.index.as_ref().unwrap(), note_path, reference)? else {
            return Ok(None);
        };
        if let Some(done) = self.stored.get(&entry_name) {
            return done.clone().map(Some);
        }
        let outcome = self.store(branch, archive, &entry_name, name, mime_type);
        self.stored.insert(entry_name, outcome.clone());
        outcome.map(Some)
    }

    fn store<R: Read + std::io::Seek>(
        &mut self,
        branch: &mut Branch,
        archive: &mut zip::ZipArchive<R>,
        entry_name: &str,
        name: &str,
        mime_type: &str,
    ) -> Result<Value, String> {
        let mut entry = archive.by_name(entry_name).map_err(|error| error.to_string())?;
        let size = entry.size();
        if size > MAX_KEEP_ATTACHMENT_BYTES {
            return Err("attachment exceeds the 512 MiB size limit".into());
        }
        if self.bytes.saturating_add(size) > MAX_IMPORT_ATTACHMENT_TOTAL_BYTES {
            return Err("this import has reached its attachment size limit (2 GiB)".into());
        }
        let mut bytes = Vec::new();
        // The declared size is only trusted as far as the limit: read one byte past it so a
        // lying entry cannot allocate more than that.
        (&mut entry)
            .take(MAX_KEEP_ATTACHMENT_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        drop(entry);
        if bytes.len() as u64 > MAX_KEEP_ATTACHMENT_BYTES {
            return Err("attachment exceeds the 512 MiB size limit".into());
        }
        let meta = branch.add_attachment(name, mime_type, &bytes)?;
        self.bytes += bytes.len() as u64;
        Ok(meta)
    }
}

impl Branch {
    fn import_google_keep_note(
        &mut self,
        note: &Value,
        fallback_title: &str,
        target_folder: &str,
        attachments: &std::collections::HashMap<String, Value>,
    ) -> Result<Value, String> {
        if note["isTrashed"].as_bool().unwrap_or(false) {
            return Err("trashed Google Keep notes are not imported".into());
        }
        let title = note["title"]
            .as_str()
            .filter(|title| !title.trim().is_empty())
            .unwrap_or(fallback_title);
        let title = if title.trim().is_empty() {
            "Untitled Google Keep note"
        } else {
            title.trim()
        };
        self.ensure_folder_chain(target_folder)?;
        let meta = self.create_note(target_folder, title)?;
        self.write_note(
            meta["id"].as_str().unwrap(),
            &google_keep_content(note, attachments),
        )?;
        Ok(meta)
    }

    /// Imports real files from disk: Markdown, ENEX, and Google Keep notes become notes,
    /// `.zip` archives are expanded, and `.csv`/other `.json` files become databases.
    /// One bad file never aborts the rest of the batch.
    pub fn import_files(&mut self, file_paths: &[impl AsRef<Path>], target_folder: &str) -> ImportResult {
        let (mut result, saved) =
            self.in_manifest_batch(|branch| branch.import_each_file(file_paths, target_folder));
        if let Err(error) = saved {
            // The notes are on disk and in memory; the next change saves the index again,
            // and unlocking recovers any that this left out.
            result.skipped.push(format!("The branch index could not be saved ({error})"));
        }
        result
    }

    fn import_each_file(&mut self, file_paths: &[impl AsRef<Path>], target_folder: &str) -> ImportResult {
        let mut result = ImportResult { imported: Vec::new(), imported_databases: Vec::new(), skipped: Vec::new() };
        for file_path in file_paths {
            let file_path = file_path.as_ref();
            let base_name = file_path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            let ext = file_path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
            let outcome: Result<(), String> = (|| {
                if ext == "md" {
                    if std::fs::metadata(file_path).map_err(|e| e.to_string())?.len() > MAX_IMPORT_ENTRY_BYTES {
                        return Err(format!("file too large to import (over {}MB)", MAX_IMPORT_ENTRY_BYTES / (1024 * 1024)));
                    }
                    let content = decode_strict_utf8(std::fs::read(file_path).map_err(|e| e.to_string())?)?;
                    let title = file_path.file_stem().map(|s| s.to_string_lossy().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| "Untitled".into());
                    self.ensure_folder_chain(target_folder)?;
                    let meta = self.create_note(target_folder, &title)?;
                    self.write_note(meta["id"].as_str().unwrap(), &content)?;
                    result.imported.push(meta);
                } else if ext == "enex" {
                    let metadata = std::fs::metadata(file_path).map_err(|e| e.to_string())?;
                    if metadata.len() > MAX_ENEX_FILE_BYTES {
                        return Err("file too large to import (over 100 MB)".into());
                    }
                    let bytes = std::fs::read(file_path).map_err(|e| e.to_string())?;
                    if bytes.len() as u64 > MAX_ENEX_FILE_BYTES {
                        return Err("file too large to import (over 100 MB)".into());
                    }
                    let source = decode_strict_utf8(bytes)?;
                    let notes = parse_enex(&source)?;
                    let mut imported_resources: std::collections::HashMap<String, Value> =
                        std::collections::HashMap::new();
                    for note in notes {
                        let title = if note.title.trim().is_empty() {
                            "Untitled Evernote note"
                        } else {
                            note.title.trim()
                        };
                        let mut resources: std::collections::HashMap<String, Value> =
                            std::collections::HashMap::new();
                        for (resource_index, resource) in note.resources.into_iter().enumerate() {
                            let name = if resource.name.trim().is_empty() {
                                format!("Evernote attachment {}", resource_index + 1)
                            } else {
                                resource.name.trim().to_string()
                            };
                            let encoded = resource.data.split_whitespace().collect::<String>();
                            if encoded.len()
                                > (crate::attachments::ATTACHMENT_MAX_BYTES.div_ceil(3) * 4 + 4)
                            {
                                result.skipped.push(format!(
                                    "{title} / {name} (resource exceeds the attachment size limit)"
                                ));
                                continue;
                            }
                            let data = match STANDARD.decode(encoded.as_bytes()) {
                                Ok(data) => data,
                                Err(_) => {
                                    result.skipped.push(format!(
                                        "{title} / {name} (invalid base64 resource data)"
                                    ));
                                    continue;
                                }
                            };
                            let hash = hex::encode(Md5::digest(&data));
                            let attachment =
                                if let Some(existing) = imported_resources.get(&hash) {
                                    existing.clone()
                                } else {
                                    match self.add_attachment(&name, &resource.mime_type, &data) {
                                        Ok(attachment) => {
                                            imported_resources
                                                .insert(hash.clone(), attachment.clone());
                                            attachment
                                        }
                                        Err(error) => {
                                            result
                                                .skipped
                                                .push(format!("{title} / {name} ({error})"));
                                            continue;
                                        }
                                    }
                                };
                            resources.insert(hash, attachment);
                        }
                        self.ensure_folder_chain(target_folder)?;
                        let meta = self.create_note(target_folder, title)?;
                        let content = enex_markdown(&note.content, &resources);
                        self.write_note(meta["id"].as_str().unwrap(), &content)?;
                        result.imported.push(meta);
                    }
                } else if ext == "zip" {
                    // Read from the file, not into memory: a Takeout with media is gigabytes.
                    let file = std::fs::File::open(file_path).map_err(|e| e.to_string())?;
                    let sub = self.import_zip_reader(std::io::BufReader::new(file), &base_name, target_folder);
                    result.imported.extend(sub.imported);
                    result.imported_databases.extend(sub.imported_databases);
                    result.skipped.extend(sub.skipped);
                } else if ext == "csv" || ext == "json" {
                    let metadata = std::fs::metadata(file_path).map_err(|e| e.to_string())?;
                    if metadata.len() > MAX_IMPORT_ENTRY_BYTES {
                        return Err(format!("file too large to import (over {}MB)", MAX_IMPORT_ENTRY_BYTES / (1024 * 1024)));
                    }
                    let bytes = std::fs::read(file_path).map_err(|e| e.to_string())?;
                    if bytes.len() as u64 > MAX_IMPORT_ENTRY_BYTES {
                        return Err(format!("file too large to import (over {}MB)", MAX_IMPORT_ENTRY_BYTES / (1024 * 1024)));
                    }
                    let text = decode_strict_utf8(bytes)?;
                    let title = file_path.file_stem().map(|s| s.to_string_lossy().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| "Untitled database".into());
                    if ext == "json" {
                        if let Ok(note) = serde_json::from_str::<Value>(&text) {
                            if google_keep_note(&note) {
                                let attachments = std::collections::HashMap::new();
                                let meta = self.import_google_keep_note(
                                    &note,
                                    &title,
                                    target_folder,
                                    &attachments,
                                )?;
                                if let Some(note_attachments) = note["attachments"].as_array() {
                                    for attachment in note_attachments {
                                        let name = attachment["filePath"]
                                            .as_str()
                                            .unwrap_or("Attachment");
                                        result.skipped.push(format!(
                                            "{base_name} / {name} (attachment unavailable; import the Takeout ZIP to include it)"
                                        ));
                                    }
                                }
                                result.imported.push(meta);
                                return Ok(());
                            }
                        }
                    }
                    let meta = import_table(self, &ext, &text, &title, target_folder)?;
                    result.imported_databases.push(meta);
                } else {
                    result.skipped.push(format!("{base_name} (unsupported file type — only .md, .csv, .json, .zip, and .enex can be imported)"));
                }
                Ok(())
            })();
            if let Err(message) = outcome {
                result.skipped.push(format!("{base_name} ({message})"));
            }
        }
        result
    }

    fn import_zip_reader<R: Read + std::io::Seek>(&mut self, reader: R, archive_name: &str, target_folder: &str) -> ImportResult {
        let archive = match zip::ZipArchive::new(reader) {
            Ok(archive) => archive,
            Err(error) => {
                return ImportResult {
                    imported: Vec::new(),
                    imported_databases: Vec::new(),
                    skipped: vec![format!("{archive_name} ({error})")],
                };
            }
        };
        self.import_zip_entries(archive, archive_name, target_folder)
    }

    fn import_zip_entries<R: Read + std::io::Seek>(
        &mut self,
        archive: zip::ZipArchive<R>,
        archive_name: &str,
        target_folder: &str,
    ) -> ImportResult {
        self.import_zip_entries_with(archive, archive_name, target_folder, true)
    }

    fn import_zip_entries_with<R: Read + std::io::Seek>(
        &mut self,
        mut archive: zip::ZipArchive<R>,
        archive_name: &str,
        target_folder: &str,
        attachments_allowed: bool,
    ) -> ImportResult {
        let mut keep_attachments = KeepArchiveAttachments::new(attachments_allowed);
        let mut result = ImportResult { imported: Vec::new(), imported_databases: Vec::new(), skipped: Vec::new() };
        if archive.len() > MAX_IMPORT_ENTRIES {
            result.skipped.push(format!("{archive_name} (archive has too many entries — over {MAX_IMPORT_ENTRIES})"));
            return result;
        }
        for index in 0..archive.len() {
            let mut entry = match archive.by_index(index) {
                Ok(entry) => entry,
                Err(error) => {
                    result.skipped.push(format!("entry {index} ({error})"));
                    continue;
                }
            };
            if entry.is_dir() {
                continue;
            }
            let entry_name = match entry.name() {
                Ok(name) => name.to_string(),
                Err(error) => {
                    result.skipped.push(format!("entry {index} ({error})"));
                    continue;
                }
            };
            let ext = Path::new(&entry_name)
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if !["md", "csv", "json"].contains(&ext.as_str()) {
                continue;
            }
            if entry.size() > MAX_IMPORT_ENTRY_BYTES {
                result.skipped.push(format!(
                    "{entry_name} (file too large to import (over {}MB))",
                    MAX_IMPORT_ENTRY_BYTES / (1024 * 1024)
                ));
                continue;
            }
            // Zip entry names always use "/"; reject anything that could escape the
            // branch (zip-slip): ".." segments or an absolute-looking path.
            let rel_path = entry_name.replace('\\', "/");
            if rel_path.contains("..") || rel_path.starts_with('/') {
                result
                    .skipped
                    .push(format!("{entry_name} (unsafe path in archive)"));
                continue;
            }
            let (rel_dir, file_name) = match rel_path.rfind('/') {
                Some(i) => (&rel_path[..i], &rel_path[i + 1..]),
                None => ("", rel_path.as_str()),
            };
            let title = {
                let stripped = file_name
                    .strip_suffix(".md")
                    .or_else(|| file_name.strip_suffix(".csv"))
                    .or_else(|| file_name.strip_suffix(".json"))
                    .unwrap_or(file_name);
                if stripped.is_empty() {
                    "Untitled".to_string()
                } else {
                    stripped.to_string()
                }
            };
            let folder_path = if !target_folder.is_empty() {
                if !rel_dir.is_empty() {
                    format!("{target_folder}/{rel_dir}")
                } else {
                    target_folder.to_string()
                }
            } else {
                rel_dir.to_string()
            };
            if let Err(error) = crate::mutation::validate_folder_path(&folder_path) {
                result.skipped.push(format!("{entry_name} ({error})"));
                continue;
            }

            let mut bytes = Vec::new();
            if let Err(error) = entry.read_to_end(&mut bytes) {
                result
                    .skipped
                    .push(format!("{entry_name} ({error})"));
                continue;
            }
            drop(entry);
            let content = match decode_strict_utf8(bytes) {
                Ok(content) => content,
                Err(error) => {
                    result.skipped.push(format!("{entry_name} ({error})"));
                    continue;
                }
            };
            let outcome: Result<(), String> = (|| {
                if ext == "json" {
                    if let Ok(note) = serde_json::from_str::<Value>(&content) {
                        if google_keep_note(&note) {
                            if note["isTrashed"].as_bool().unwrap_or(false) {
                                return Err("trashed Google Keep notes are not imported".into());
                            }
                            let mut attachments = std::collections::HashMap::new();
                            let mut attachment_errors = std::collections::HashMap::new();
                            if let Some(note_attachments) = note["attachments"].as_array() {
                                for attachment in note_attachments {
                                    let Some(file_path) = attachment["filePath"].as_str() else {
                                        continue;
                                    };
                                    if attachments.contains_key(file_path) {
                                        continue;
                                    }
                                    let attachment_name = file_path
                                        .rsplit(['/', '\\'])
                                        .next()
                                        .filter(|name| !name.is_empty())
                                        .unwrap_or("Attachment");
                                    let mime_type = attachment["mimetype"]
                                        .as_str()
                                        .or_else(|| attachment["mimeType"].as_str())
                                        .unwrap_or("application/octet-stream");
                                    match keep_attachments.import(
                                        self,
                                        &mut archive,
                                        &rel_path,
                                        file_path,
                                        attachment_name,
                                        mime_type,
                                    ) {
                                        Ok(Some(meta)) => {
                                            attachments.insert(file_path.to_string(), meta);
                                        }
                                        Ok(None) => {}
                                        Err(error) => {
                                            attachment_errors.insert(file_path.to_string(), error);
                                        }
                                    }
                                }
                            }
                            let meta = self.import_google_keep_note(
                                &note,
                                &title,
                                target_folder,
                                &attachments,
                            )?;
                            if let Some(note_attachments) = note["attachments"].as_array() {
                                for attachment in note_attachments {
                                    let file_path = attachment["filePath"].as_str().unwrap_or("");
                                    if !attachments.contains_key(file_path) {
                                        let name = file_path
                                            .rsplit(['/', '\\'])
                                            .next()
                                            .filter(|name| !name.is_empty())
                                            .unwrap_or("Attachment");
                                        let reason = attachment_errors
                                            .get(file_path)
                                            .map(String::as_str)
                                            .unwrap_or("attachment unavailable");
                                        result.skipped.push(format!(
                                            "{entry_name} / {name} ({reason})"
                                        ));
                                    }
                                }
                            }
                            result.imported.push(meta);
                            return Ok(());
                        }
                    }
                }
                if ext == "md" {
                    self.ensure_folder_chain(&folder_path)?;
                    let meta = self.create_note(&folder_path, &title)?;
                    self.write_note(meta["id"].as_str().unwrap(), &content)?;
                    result.imported.push(meta);
                } else {
                    let meta = import_table(self, &ext, &content, &title, &folder_path)?;
                    result.imported_databases.push(meta);
                }
                Ok(())
            })();
            if let Err(message) = outcome {
                result.skipped.push(format!("{entry_name} ({message})"));
            }
        }
        result
    }

    /// Imports a community template archive (raw bytes, as received over the network —
    /// not a path on disk) under a sanitized `Community templates/<name>` folder.
    pub fn import_template_archive(&mut self, archive: &[u8], template_name: &str) -> Result<Value, String> {
        if archive.len() > MAX_TEMPLATE_ARCHIVE_BYTES {
            return Err("Templates must be smaller than 25 MB".into());
        }
        let zip_archive = zip::ZipArchive::new(std::io::Cursor::new(archive))
            .map_err(|error| format!("Could not read template archive: {error}"))?;
        let safe_name: String = template_name
            .chars()
            .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '-' } else { c })
            .collect::<String>()
            .trim()
            .to_string();
        if safe_name.is_empty() {
            return Err("Template name is invalid".into());
        }
        let (result, saved) = self.in_manifest_batch(|branch| {
            branch.import_zip_entries_with(
                zip_archive,
                &format!("{safe_name}.zip"),
                &format!("Community templates/{safe_name}"),
                false,
            )
        });
        saved?;
        Ok(result.to_json())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    // There is no Rust createVault() (vault *creation* isn't ported — only mutation of an
    // already-existing one), so this test needs its own minimal from-scratch branch layout:
    // just enough of vault.json/canary.enc/manifest.enc for Branch::open() to succeed.
    fn open_branch(root: &Path, passphrase: &str) -> Branch {
        use crate::{derive_key, encrypt};
        let private = root.join(crate::DRIFTLEAF_DIR);
        std::fs::create_dir_all(private.join("notes")).unwrap();
        let salt_hex = crate::random_hex(16);
        let salt = hex::decode(&salt_hex).unwrap();
        let key = derive_key(passphrase, &salt).unwrap();
        std::fs::write(
            private.join("vault.json"),
            format!(r#"{{"version":1,"kdf":"scrypt","saltHex":"{}"}}"#, salt_hex),
        )
        .unwrap();
        std::fs::write(private.join("canary.enc"), encrypt(b"driftleaf-vault-v1", &key).unwrap()).unwrap();
        let manifest = br#"{"notes":[],"folders":[],"databases":[],"extensions":[],"canvasItems":[]}"#;
        std::fs::write(private.join("manifest.enc"), encrypt(manifest, &key).unwrap()).unwrap();
        Branch::open(root, passphrase).unwrap()
    }

    // AdmZip (the Node reference implementation's zip library, used on the Node side of
    // the interop test) silently strips ".." from entry names on write, so a zip-slip
    // fixture can't survive a round trip through it — this builds a raw zip with the
    // literal entry name directly, the way a hand-crafted or non-AdmZip archive could.
    fn zip_with_raw_entry_names(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (name, content) in entries {
            writer.start_file(*name, options).unwrap();
            writer.write_all(content).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn zip_slip_entries_are_rejected_without_aborting_the_rest() {
        let temp = std::env::temp_dir().join(format!("driftleaf-import-unit-{}", crate::random_hex(8)));
        std::fs::create_dir_all(&temp).unwrap();
        let mut branch = open_branch(&temp, "Test fixture passphrase");

        let bytes = zip_with_raw_entry_names(&[
            ("../escape.md", b"must not escape"),
            ("safe.md", b"this one is fine"),
        ]);
        let archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let result = branch.import_zip_entries(archive, "archive.zip", "");
        assert_eq!(result.imported.len(), 1);
        assert_eq!(result.imported[0]["title"], "safe");
        assert_eq!(result.skipped.len(), 1);
        assert!(result.skipped[0].contains("unsafe path in archive"));

        std::fs::remove_dir_all(&temp).ok();
    }
    fn keep_archive() -> Vec<u8> {
        let note = |text: &str| {
            format!(
                r#"{{"textContent":"{text}","attachments":[{{"filePath":"shared.bin","mimetype":"application/octet-stream"}}]}}"#
            )
        };
        let (one, two) = (note("one"), note("two"));
        zip_with_raw_entry_names(&[
            ("Takeout/Keep/one.json", one.as_bytes()),
            ("Takeout/Keep/two.json", two.as_bytes()),
            ("Takeout/Keep/shared.bin", &[7u8; 64]),
        ])
    }

    #[test]
    fn notes_naming_one_archive_entry_share_a_single_stored_attachment() {
        let temp = std::env::temp_dir().join(format!("driftleaf-import-unit-{}", crate::random_hex(8)));
        std::fs::create_dir_all(&temp).unwrap();
        let mut branch = open_branch(&temp, "Test fixture passphrase");

        let archive = zip::ZipArchive::new(std::io::Cursor::new(keep_archive())).unwrap();
        let result = branch.import_zip_entries(archive, "keep.zip", "");
        assert_eq!(result.imported.len(), 2);
        assert!(result.skipped.is_empty(), "{:?}", result.skipped);
        assert_eq!(branch.attachments().len(), 1, "one entry, one stored attachment");

        std::fs::remove_dir_all(&temp).ok();
    }

    #[test]
    fn template_archives_never_store_attachments() {
        let temp = std::env::temp_dir().join(format!("driftleaf-import-unit-{}", crate::random_hex(8)));
        std::fs::create_dir_all(&temp).unwrap();
        let mut branch = open_branch(&temp, "Test fixture passphrase");

        let result = branch.import_template_archive(&keep_archive(), "Starter").unwrap();
        assert_eq!(result["imported"].as_array().unwrap().len(), 2);
        assert!(branch.attachments().is_empty());
        assert!(result["skipped"]
            .as_array()
            .unwrap()
            .iter()
            .any(|reason| reason.as_str().unwrap().contains("not imported from template archives")));

        std::fs::remove_dir_all(&temp).ok();
    }

    #[test]
    fn a_zip_on_disk_is_imported_without_reading_it_into_memory_first() {
        let temp = std::env::temp_dir().join(format!("driftleaf-import-unit-{}", crate::random_hex(8)));
        std::fs::create_dir_all(&temp).unwrap();
        let mut branch = open_branch(&temp, "Test fixture passphrase");
        let file = temp.join("keep.zip");
        std::fs::write(&file, keep_archive()).unwrap();

        let result = branch.import_files(&[file], "");
        assert_eq!(result.imported.len(), 2);
        assert_eq!(branch.attachments().len(), 1);

        std::fs::remove_dir_all(&temp).ok();
    }
    #[test]
    fn an_import_defers_manifest_writes_but_saves_every_note() {
        let temp = std::env::temp_dir().join(format!("driftleaf-import-unit-{}", crate::random_hex(8)));
        std::fs::create_dir_all(&temp).unwrap();
        let mut branch = open_branch(&temp, "Test fixture passphrase");

        // Inside a batch the manifest on disk lags behind the notes created...
        branch.begin_manifest_batch();
        for title in ["a", "b", "c"] {
            branch.create_note("", title).unwrap();
        }
        let on_disk = |root: &Path| Branch::open(root, "Test fixture passphrase").unwrap().manifest["notes"].as_array().unwrap().len();
        assert_eq!(on_disk(&temp), 0);
        // ...until the batch ends, or fills up and writes anyway.
        branch.end_manifest_batch().unwrap();
        assert_eq!(on_disk(&temp), 3);

        let files: Vec<_> = (0..120)
            .map(|index| {
                let file = temp.join(format!("note-{index}.md"));
                std::fs::write(&file, format!("body {index}")).unwrap();
                file
            })
            .collect();
        let result = branch.import_files(&files, "");
        assert_eq!(result.imported.len(), 120);
        assert!(result.skipped.is_empty(), "{:?}", result.skipped);
        assert_eq!(on_disk(&temp), 123);

        std::fs::remove_dir_all(&temp).ok();
    }

    #[test]
    fn a_batch_is_closed_and_saved_even_when_the_work_in_it_panics() {
        let root = std::env::temp_dir().join(format!("driftleaf-batch-panic-{}", crate::random_hex(8)));
        std::fs::create_dir_all(&root).unwrap();
        let mut branch = open_branch(&root, "pass");
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            branch.in_manifest_batch(|branch| {
                branch.create_note("", "Before the panic").unwrap();
                panic!("a bug in an importer");
            })
        }));
        assert!(panicked.is_err());
        branch.create_note("", "After the panic").unwrap();
        // Read back from disk: neither note may still be waiting for a batch to end.
        let reopened = Branch::open(&root, "pass").unwrap();
        assert_eq!(reopened.manifest["notes"].as_array().unwrap().len(), 2);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
