//! Branch-format primitives. The application remains on the reference backend
//! until the full storage and fault-recovery compatibility suite is satisfied.
use aes_gcm::{
    aead::{common::getrandom, AeadInOut, KeyInit},
    Aes256Gcm, Nonce, Tag,
};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

pub type Key = Zeroizing<[u8; 32]>;

pub(crate) const DRIFTLEAF_DIR: &str = ".driftleaf";

// Fills `bytes` from the operating system's CSPRNG. Panics if it is unavailable: carrying on
// would mean predictable nonces and salts.
fn fill_random(bytes: &mut [u8]) {
    getrandom::fill(bytes).expect("operating system random number generator failed");
}

pub(crate) fn random_hex(bytes_len: usize) -> String {
    let mut bytes = vec![0u8; bytes_len];
    fill_random(&mut bytes);
    hex::encode(bytes)
}

// Same 36-character `[0-9a-f-]` check as src/main/vault.ts's note/item ID validation.
pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

// Random RFC 4122 version-4 UUID, matching the shape (not the CSPRNG) of Node's
// `crypto.randomUUID()` well enough to satisfy `valid_id` and look like a real note ID.
pub(crate) fn random_uuid_v4() -> String {
    let mut bytes = [0u8; 16];
    fill_random(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex::encode(bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

// JS `String.prototype.trim()`: WhiteSpace + LineTerminator, which is not quite Rust's
// `str::trim()` (JS also strips U+FEFF and does not strip U+0085).
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| {
        matches!(
            c,
            '\u{0009}'..='\u{000D}'
                | '\u{0020}'
                | '\u{00A0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
        )
    })
}

// validManifestNote() in src/main/vault.ts.
pub(crate) fn valid_manifest_note(value: &Value) -> bool {
    value["id"].is_string()
        && value["title"].is_string()
        && value["folderPath"].is_string()
        && (value.get("fileName").is_none() || value["fileName"].is_string())
        && value["updatedAt"].is_number()
}

// validDatabaseMeta() in src/main/vault.ts.
pub(crate) fn valid_database_meta(value: &Value) -> bool {
    value["id"].as_str().is_some_and(valid_id)
        && value["title"].is_string()
        && value["folderPath"].is_string()
        && value["updatedAt"].is_number()
}

// validTrashEntry() in src/main/vault.ts. A JSON number is always finite, so the
// Number.isFinite() half of the deletedAt check has nothing left to reject here.
pub(crate) fn valid_trash_entry(value: &Value) -> bool {
    if !value["deletedAt"].is_number() {
        return false;
    }
    match value["kind"].as_str() {
        Some("note") => {
            valid_manifest_note(&value["meta"]) && value["meta"]["id"].as_str().is_some_and(valid_id)
        }
        Some("database") => valid_database_meta(&value["meta"]),
        _ => false,
    }
}

// validAttachmentMeta() in src/main/vault.ts.
pub(crate) fn valid_attachment_meta(value: &Value) -> bool {
    value["id"].as_str().is_some_and(valid_id)
        && value["name"].is_string()
        && value["mimeType"].is_string()
        && value["size"].is_number()
        && value["createdAt"].is_number()
}

/// The id of the canvas made from a branch's pre-canvas workspace (`canvasItems`). It is
/// fixed rather than random so that every read of an unmigrated manifest yields the same
/// canvas: a random id changed on each open until the first save, and a card layout the
/// renderer had already sent back would then name a canvas that no longer existed.
const MIGRATED_CANVAS_ID: &str = "00000000-0000-4000-8000-000000000000";

fn valid_canvas_item(item: &Value) -> bool {
    item["id"].as_str().is_some_and(valid_id)
        && matches!(item["kind"].as_str(), Some("note" | "database"))
        && item["targetId"].is_string()
        && ["x", "y"].iter().all(|axis| {
            item[*axis].as_f64().is_some_and(|value| value.is_finite() && (0.0..=10000.0).contains(&value))
        })
}

/// The usable items of a canvas: well formed, each id once (the first wins), at most 500.
fn clean_canvas_items(items: &Value) -> Vec<Value> {
    let mut seen = HashSet::new();
    items
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| valid_canvas_item(item) && seen.insert(item["id"].as_str().unwrap().to_string()))
        .take(500)
        .cloned()
        .collect()
}

/// Makes the canvas list safe to hand to the renderer, which sends the whole of it back on
/// every change. One damaged entry (a bad id, a duplicated or over-long name, an item with
/// a coordinate out of range) would otherwise make every later save fail validation. Damage
/// is repaired, never fatal: an unusable item is dropped, a name is replaced. What cannot be
/// checked here (whether an item's target still exists) is the reconcile pass's job.
fn sanitize_canvases(manifest: &mut Value) {
    let mut seen_ids = HashSet::new();
    let mut seen_names = HashSet::new();
    let mut canvases = Vec::new();
    for canvas in manifest["canvases"].as_array().cloned().unwrap_or_default() {
        let Some(id) = canvas["id"].as_str().filter(|id| valid_id(id)) else { continue };
        if canvases.len() >= 100 || !seen_ids.insert(id.to_string()) {
            continue;
        }
        let name = canvas["name"].as_str().map(js_trim).unwrap_or_default();
        let mut name = if name.is_empty() || name.encode_utf16().count() > 80 {
            "Canvas".to_string()
        } else {
            name.to_string()
        };
        let base = name.clone();
        let mut suffix = 1;
        while !seen_names.insert(name.to_lowercase()) {
            suffix += 1;
            name = format!("{base} {suffix}");
        }
        let items = clean_canvas_items(&canvas["items"]);
        canvases.push(json!({ "id": id, "name": name, "items": items }));
    }
    if canvases.is_empty() {
        let items = clean_canvas_items(&manifest["canvasItems"]);
        canvases.push(json!({ "id": MIGRATED_CANVAS_ID, "name": "Workspace", "items": items }));
    }
    let active = manifest["activeCanvasId"]
        .as_str()
        .filter(|active| canvases.iter().any(|canvas| canvas["id"].as_str() == Some(*active)))
        .unwrap_or_else(|| canvases[0]["id"].as_str().unwrap())
        .to_string();
    manifest["canvases"] = Value::Array(canvases);
    manifest["activeCanvasId"] = json!(active);
}

// The part of parseManifest() in src/main/vault.ts this crate applies on every read of a
// manifest: the notes/folders shape check, defaulting the optional lists, and silently
// dropping damaged Trash and attachment entries. A damaged entry must never stop a branch
// from opening; dropping it only forgets the bookkeeping, and the encrypted file is still
// on disk where Node's reconcile (notes) or the health check (databases, attachments)
// reports it.
pub(crate) fn parse_manifest(mut manifest: Value) -> Result<Value, String> {
    if !manifest.is_object() || !manifest["notes"].is_array() || !manifest["folders"].is_array() {
        return Err("Invalid branch manifest".into());
    }
    for key in ["databases", "extensions", "canvasItems", "canvases"] {
        if !manifest[key].is_array() {
            manifest[key] = json!([]);
        }
    }
    sanitize_canvases(&mut manifest);
    let object = manifest.as_object_mut().unwrap();
    for (key, valid) in [
        ("trash", valid_trash_entry as fn(&Value) -> bool),
        ("attachments", valid_attachment_meta as fn(&Value) -> bool),
    ] {
        match object.get_mut(key).and_then(Value::as_array_mut) {
            Some(items) => items.retain(valid),
            None => {
                object.insert(key.to_string(), Value::Array(Vec::new()));
            }
        }
    }
    Ok(manifest)
}

fn recover_manifest_from_databases(root: &Path, key: &Key) -> Result<Value, String> {
    let directory = root.join(DRIFTLEAF_DIR);
    let mut databases = Vec::new();
    let entries = match std::fs::read_dir(&directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return parse_manifest(json!({
                "notes": [], "folders": [], "databases": [], "extensions": [],
                "canvasItems": [], "trash": [], "attachments": [],
            }));
        }
        Err(error) => return Err(error.to_string()),
    };
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(id) = name.strip_suffix(".db.enc") else {
            continue;
        };
        if !valid_id(id) {
            continue;
        }
        let Ok(bytes) = std::fs::read(entry.path()) else {
            continue;
        };
        let Ok(plaintext) = decrypt(&bytes, key) else {
            continue;
        };
        let Ok(data) = serde_json::from_slice::<Value>(&plaintext) else {
            continue;
        };
        let header = &data["header"];
        let header_meta = (header["format"] == "driftleaf-database"
            && header["version"] == 1
            && header["id"].as_str() == Some(id))
        .then(|| header["meta"].clone());
        let meta = header_meta.unwrap_or_else(|| data["meta"].clone());
        if valid_database_meta(&meta) && meta["id"].as_str() == Some(id) {
            databases.push(meta);
        }
    }
    parse_manifest(json!({
        "notes": [], "folders": [], "databases": databases, "extensions": [],
        "canvasItems": [], "trash": [], "attachments": [],
    }))
}

// readManifest() in src/main/vault.ts: recover database metadata from encrypted database
// files when neither the encrypted nor legacy manifest can be read.
pub(crate) fn read_manifest(root: &Path, key: &Key) -> Result<Value, String> {
    let private = root.join(DRIFTLEAF_DIR);
    let encrypted = match std::fs::read(private.join("manifest.enc")) {
        Ok(bytes) => Some(bytes),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(error.to_string()),
    };
    if let Some(bytes) = encrypted {
        if let Ok(plaintext) = decrypt(&bytes, key) {
            if let Ok(raw) = serde_json::from_slice::<Value>(&plaintext) {
                if let Ok(manifest) = parse_manifest(raw) {
                    return Ok(manifest);
                }
            }
        }
        return recover_manifest_from_databases(root, key);
    }
    match std::fs::read(private.join("manifest.json")) {
        Ok(bytes) => {
            if let Ok(raw) = serde_json::from_slice::<Value>(&bytes) {
                if let Ok(manifest) = parse_manifest(raw) {
                    return Ok(manifest);
                }
            }
            recover_manifest_from_databases(root, key)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => recover_manifest_from_databases(root, key),
        Err(error) => Err(error.to_string()),
    }
}

// Shared by Snapshot::open (read-only) and mutation::Branch::open (read-write): parses
// vault.json (version 1 or 2, see vault_config.rs), obtains the data key, verifies it
// against canary.enc, and loads the manifest (current encrypted path, falling back to the
// legacy plaintext one). Neither caller runs reconciliation/migration or the Trash
// retention sweep here — see snapshot.rs's and mutation.rs's module comments.
pub(crate) fn open_branch(root: &Path, passphrase: &str) -> Result<(PathBuf, Key, Value), String> {
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let private = root.join(DRIFTLEAF_DIR);
    let config = vault_config::read_vault_config(&root, vault_config::Subject::Branch)?;
    let key = vault_config::data_key_from_config(&config, passphrase)?;
    let canary_bytes = std::fs::read(private.join("canary.enc")).map_err(|e| e.to_string())?;
    let canary = decrypt(&canary_bytes, &key).map_err(|_| "Incorrect passphrase".to_string())?;
    if canary.as_slice() != b"driftleaf-vault-v1" {
        return Err("Incorrect passphrase".into());
    }
    let manifest = read_manifest(&root, &key)?;
    Ok((root, key, manifest))
}

pub fn derive_key(passphrase: &str, salt: &[u8]) -> Result<Key, String> {
    if salt.len() != 16 {
        return Err("Invalid branch salt".into());
    }
    let parameters = scrypt::Params::new(17, 8, 1).map_err(|e| e.to_string())?;
    let mut key = Zeroizing::new([0u8; 32]);
    scrypt::scrypt(passphrase.as_bytes(), salt, &parameters, key.as_mut())
        .map_err(|e| e.to_string())?;
    Ok(key)
}

// Existing Node format: 12-byte nonce, 16-byte detached GCM tag, ciphertext.
pub fn encrypt(plaintext: &[u8], key: &Key) -> Result<Vec<u8>, String> {
    encrypt_with_aad(plaintext, key, b"")
}

/// Same framing as `encrypt`, with additional authenticated data. The data is not stored; the
/// reader must supply the identical bytes or authentication fails.
pub fn encrypt_with_aad(plaintext: &[u8], key: &Key, aad: &[u8]) -> Result<Vec<u8>, String> {
    let mut nonce = [0u8; 12];
    fill_random(&mut nonce);
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| "Invalid key")?;
    let mut ciphertext = plaintext.to_vec();
    let tag = cipher
        .encrypt_inout_detached(&Nonce::from(nonce), aad, ciphertext.as_mut_slice().into())
        .map_err(|_| "Encryption failed")?;
    let mut packed = Vec::with_capacity(28 + ciphertext.len());
    packed.extend_from_slice(&nonce);
    packed.extend_from_slice(&tag);
    packed.extend_from_slice(&ciphertext);
    Ok(packed)
}

pub fn decrypt(packed: &[u8], key: &Key) -> Result<Zeroizing<Vec<u8>>, String> {
    decrypt_with_aad(packed, key, b"")
}

pub fn decrypt_with_aad(packed: &[u8], key: &Key, aad: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
    if packed.len() < 28 {
        return Err("Encrypted file is truncated".into());
    }
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| "Invalid key")?;
    let nonce = <&Nonce<_>>::try_from(&packed[..12]).map_err(|_| "Encrypted file is truncated")?;
    let tag = <&Tag>::try_from(&packed[12..28]).map_err(|_| "Encrypted file is truncated")?;
    let mut plaintext = Zeroizing::new(packed[28..].to_vec());
    cipher
        .decrypt_inout_detached(nonce, aad, plaintext.as_mut_slice().into(), tag)
        .map_err(|_| "Encrypted file authentication failed")?;
    Ok(plaintext)
}

pub mod attachments;
pub mod backup;
pub mod branch_archive;
pub mod branch_export;
pub mod create;
pub mod database_export;
pub mod database_import;
pub mod date;
pub mod formula;
pub mod import;
pub mod locking;
pub mod note_links;
pub mod reconcile;
pub mod search;
pub mod service;
pub mod settings;
pub mod mutation;
pub mod snapshot;
pub mod trash;
pub mod vault_config;

#[cfg(test)]
pub(crate) mod test_support {
    use crate::{encrypt, mutation::Branch, Key, DRIFTLEAF_DIR};
    use std::path::Path;

    // There is no Rust createVault() (branch *creation* is not ported), so unit tests build
    // the minimal layout Branch::open() needs. This one uses the legacy `kdf: "none"` form
    // so tests that do not care about key derivation skip scrypt entirely.
    pub(crate) fn legacy_key_branch(root: &Path) -> Branch {
        let private = root.join(DRIFTLEAF_DIR);
        std::fs::create_dir_all(private.join("notes")).unwrap();
        let key: Key = zeroize::Zeroizing::new([0x42u8; 32]);
        std::fs::write(
            private.join("vault.json"),
            format!(r#"{{"version":1,"kdf":"none","keyHex":"{}"}}"#, hex::encode(key.as_ref())),
        )
        .unwrap();
        std::fs::write(private.join("canary.enc"), encrypt(b"driftleaf-vault-v1", &key).unwrap()).unwrap();
        let manifest = br#"{"notes":[],"folders":[],"databases":[],"extensions":[],"canvasItems":[]}"#;
        std::fs::write(private.join("manifest.enc"), encrypt(manifest, &key).unwrap()).unwrap();
        Branch::open(root, "").unwrap()
    }
}

#[cfg(test)]
mod manifest_tests {
    use super::*;
    use crate::{mutation::Branch, test_support::legacy_key_branch};
    use serde_json::json;

    const ID: &str = "11111111-1111-1111-1111-111111111111";

    #[test]
    fn js_trim_follows_javascript_whitespace_not_rusts() {
        assert_eq!(js_trim("\u{FEFF} \t a b \u{3000}\n"), "a b");
        // U+0085 is whitespace to Rust's trim() but not to JavaScript's.
        assert_eq!(js_trim("\u{0085}a\u{0085}"), "\u{0085}a\u{0085}");
    }

    #[test]
    fn a_manifest_without_canvases_migrates_to_the_same_canvas_on_every_read() {
        let item = |id: &str, x: f64| json!({ "id": id, "kind": "note", "targetId": ID, "x": x, "y": 5 });
        let manifest = json!({
            "notes": [], "folders": [],
            "canvasItems": [item(ID, 10.0), item(ID, 20.0), item("22222222-2222-2222-2222-222222222222", -1.0)],
        });
        let (first, second) = (parse_manifest(manifest.clone()).unwrap(), parse_manifest(manifest).unwrap());
        assert_eq!(first["canvases"], second["canvases"]);
        assert_eq!(first["canvases"][0]["name"], "Workspace");
        assert_eq!(first["activeCanvasId"], first["canvases"][0]["id"]);
        // A repeated id and an out-of-range coordinate are dropped; the first of each id stays.
        assert_eq!(first["canvases"][0]["items"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn damaged_canvas_entries_are_repaired_not_fatal_or_left_to_break_every_save() {
        let other = "33333333-3333-3333-3333-333333333333";
        let parsed = parse_manifest(json!({
            "notes": [], "folders": [],
            "canvases": [
                { "id": ID, "name": "  Plans  ", "items": [] },
                { "id": other, "name": "plans", "items": "not a list" },
                { "id": ID, "name": "Duplicate id", "items": [] },
                { "id": "bad", "name": "Bad id", "items": [] },
                { "id": "44444444-4444-4444-4444-444444444444", "name": "", "items": [] },
            ],
            "activeCanvasId": "missing",
        }))
        .unwrap();
        let canvases = parsed["canvases"].as_array().unwrap();
        let names: Vec<_> = canvases.iter().map(|canvas| canvas["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["Plans", "plans 2", "Canvas"]);
        assert!(canvases[1]["items"].as_array().unwrap().is_empty());
        assert_eq!(parsed["activeCanvasId"], ID);
    }

    #[test]
    fn manifests_without_trash_or_attachments_get_empty_lists() {
        let parsed = parse_manifest(json!({ "notes": [], "folders": [] })).unwrap();
        for key in ["databases", "extensions", "canvasItems", "trash", "attachments"] {
            assert_eq!(parsed[key], json!([]), "{key}");
        }
        let wrong_type =
            parse_manifest(json!({ "notes": [], "folders": [], "trash": "x", "attachments": {} })).unwrap();
        assert_eq!(wrong_type["trash"], json!([]));
        assert_eq!(wrong_type["attachments"], json!([]));
        assert!(parse_manifest(json!({ "notes": [] })).is_err());
        assert!(parse_manifest(json!([])).is_err());
    }

    #[test]
    fn damaged_trash_and_attachment_entries_are_dropped_not_fatal() {
        let note_meta = json!({ "id": ID, "title": "T", "folderPath": "", "fileName": "x.enc", "updatedAt": 1 });
        let database_meta = json!({ "id": ID, "title": "D", "folderPath": "", "updatedAt": 1 });
        let attachment = json!({ "id": ID, "name": "a.png", "mimeType": "image/png", "size": 3, "createdAt": 1 });
        let parsed = parse_manifest(json!({
            "notes": [],
            "folders": [],
            "trash": [
                { "kind": "note", "meta": note_meta, "deletedAt": 5 },
                { "kind": "database", "meta": database_meta, "deletedAt": 6 },
                { "kind": "note", "meta": { "id": "not-a-uuid" }, "deletedAt": "soon" },
                { "kind": "note", "meta": { "id": "not-a-uuid", "title": "T", "folderPath": "", "updatedAt": 1 }, "deletedAt": 7 },
                { "kind": "folder", "meta": note_meta, "deletedAt": 7 },
                { "kind": "note", "meta": note_meta },
                { "kind": "note", "meta": { "id": ID, "title": "T", "folderPath": "", "fileName": null, "updatedAt": 1 }, "deletedAt": 8 },
                null,
                "junk",
            ],
            "attachments": [
                attachment,
                { "id": "nope", "name": "a", "mimeType": "x/y", "size": 1, "createdAt": 1 },
                { "id": ID, "name": "a", "mimeType": "x/y", "size": "1", "createdAt": 1 },
                { "id": ID, "name": 4, "mimeType": "x/y", "size": 1, "createdAt": 1 },
                null,
            ],
        }))
        .unwrap();
        assert_eq!(
            parsed["trash"],
            json!([
                { "kind": "note", "meta": note_meta, "deletedAt": 5 },
                { "kind": "database", "meta": database_meta, "deletedAt": 6 },
            ])
        );
        assert_eq!(parsed["attachments"], json!([attachment]));
    }

    #[test]
    fn damaged_manifest_recovers_database_index_from_encrypted_header() {
        let root = std::env::temp_dir().join(format!("driftleaf-manifest-recovery-{}", random_hex(8)));
        let mut branch = legacy_key_branch(&root);
        let meta = branch
            .create_database(
                "Recoverable",
                "Projects",
                json!([{ "id": "p1", "name": "Name", "type": "title" }]),
                json!([]),
                None,
                None,
            )
            .unwrap();
        let database_file = root
            .join(DRIFTLEAF_DIR)
            .join(format!("{}.db.enc", meta["id"].as_str().unwrap()));
        let plaintext = decrypt(&std::fs::read(&database_file).unwrap(), &branch.key).unwrap();
        let header: Value = serde_json::from_slice(&plaintext).unwrap();
        assert_eq!(header["header"]["format"], "driftleaf-database");
        assert_eq!(header["header"]["meta"], meta);

        std::fs::write(root.join(DRIFTLEAF_DIR).join("manifest.enc"), b"damaged").unwrap();
        let recovered = Branch::open(&root, "").unwrap();
        assert_eq!(recovered.list_databases(None)[0], meta);
        assert_eq!(
            recovered.read_database(meta["id"].as_str().unwrap()).unwrap()["meta"],
            meta,
        );
        std::fs::remove_file(root.join(DRIFTLEAF_DIR).join("manifest.enc")).unwrap();
        let reindexed = Branch::open(&root, "").unwrap();
        assert_eq!(reindexed.list_databases(None)[0], meta);
        std::fs::remove_dir_all(&root).ok();
    }
}
