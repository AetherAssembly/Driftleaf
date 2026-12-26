//! Branches kept in one app-owned folder, and branches moved in and out as .zip files.
//!
//! Android has no folder paths for the user to pick, so the Android build keeps every
//! branch in a folder of its own under one `branches` directory in the app's private
//! storage. A branch reaches the phone as a .zip of its folder (a desktop backup folder,
//! zipped, or a backup made on another phone), and leaves it the same way. The archive
//! holds the branch exactly as it is on disk, so it stays encrypted throughout.

use crate::DRIFTLEAF_DIR;
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

// Upper bounds for one archive, well above any real branch (a branch's attachments are
// limited to 512 MB each), so a crafted .zip cannot fill the phone's storage.
const MAX_ENTRIES: usize = 200_000;
const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024 * 1024;

fn is_branch(folder: &Path) -> bool {
    folder.join(DRIFTLEAF_DIR).is_dir()
}

/// The branches under `branches_dir`, sorted by name: `[{ name, path }]`. Folders that do
/// not hold a branch (one whose creation was abandoned, say) are left out.
pub fn list_branches(branches_dir: &Path) -> Result<Value, String> {
    let Ok(entries) = fs::read_dir(branches_dir) else {
        return Ok(json!([]));
    };
    let mut branches: Vec<(String, PathBuf)> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| is_branch(path))
        .filter_map(|path| {
            let name = path.file_name()?.to_string_lossy().into_owned();
            (!name.starts_with('.')).then_some((name, path))
        })
        .collect();
    branches.sort_by_key(|(name, _)| name.to_lowercase());
    Ok(Value::Array(
        branches
            .into_iter()
            .map(|(name, path)| json!({ "name": name, "path": path.to_string_lossy() }))
            .collect(),
    ))
}

// A folder name from what the user typed: letters, digits, spaces, dashes, underscores and
// dots, trimmed, never starting with a dot, at most 64 characters.
fn folder_name(requested: &str) -> String {
    let cleaned: String = requested
        .chars()
        .map(|c| if c.is_alphanumeric() || " -_.".contains(c) { c } else { '-' })
        .take(64)
        .collect();
    let trimmed = cleaned.trim_start_matches(|c: char| c == '.' || c.is_whitespace()).trim_end();
    if trimmed.is_empty() { "Branch".into() } else { trimmed.into() }
}

fn unused_folder(branches_dir: &Path, requested: &str) -> PathBuf {
    let base = folder_name(requested);
    let mut candidate = branches_dir.join(&base);
    let mut suffix = 2;
    while candidate.exists() {
        candidate = branches_dir.join(format!("{base} {suffix}"));
        suffix += 1;
    }
    candidate
}

/// Creates an empty folder for a new branch named after `requested`, adding a number if
/// that name is taken, and returns its path.
pub fn new_branch_folder(branches_dir: &Path, requested: &str) -> Result<PathBuf, String> {
    fs::create_dir_all(branches_dir).map_err(|e| e.to_string())?;
    let folder = unused_folder(branches_dir, requested);
    fs::create_dir(&folder).map_err(|e| e.to_string())?;
    Ok(folder)
}

/// Writes `folder` (a branch, or a backup of one) to `zip_path` as one top-level folder of
/// the same name.
pub fn archive_folder(folder: &Path, zip_path: &Path) -> Result<(), String> {
    let top = folder
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .ok_or("The folder to archive has no name")?;
    crate::branch_export::zip_directory(folder, &top, zip_path)
}

// Unpacks `zip_path` into the new folder `destination`. Entries whose names would land
// outside it, links, and archives over the limits above are refused.
fn extract(zip_path: &Path, destination: &Path) -> Result<(), String> {
    let file = fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|_| "This file is not a readable .zip archive.".to_string())?;
    if archive.len() > MAX_ENTRIES {
        return Err("This archive has too many files to be a Driftleaf branch.".into());
    }
    fs::create_dir(destination).map_err(|e| e.to_string())?;
    let mut total: u64 = 0;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|e| e.to_string())?;
        if entry.is_symlink() {
            return Err("This archive contains links, which a Driftleaf branch never has.".into());
        }
        let relative = entry
            .enclosed_name()
            .ok_or("This archive contains a file path that points outside it.")?;
        let target = destination.join(relative);
        if entry.is_dir() {
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let budget = MAX_TOTAL_BYTES.saturating_sub(total);
        let mut output = fs::File::create(&target).map_err(|e| e.to_string())?;
        let written = std::io::copy(&mut (&mut entry).take(budget + 1), &mut output)
            .map_err(|e| e.to_string())?;
        total += written;
        if total > MAX_TOTAL_BYTES {
            return Err("This archive is too large to be a Driftleaf branch.".into());
        }
    }
    Ok(())
}

// The branch inside an unpacked archive: the archive's root itself, or its only top-level
// folder.
fn find_branch_root(unpacked: &Path) -> Option<PathBuf> {
    if is_branch(unpacked) {
        return Some(unpacked.to_path_buf());
    }
    let children: Vec<PathBuf> = fs::read_dir(unpacked)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name().is_some_and(|name| !name.to_string_lossy().starts_with("__MACOSX"))
        })
        .collect();
    match children.as_slice() {
        [only] if is_branch(only) => Some(only.clone()),
        _ => None,
    }
}

/// Imports the branch in `zip_path` as a new folder under `branches_dir`, named after the
/// archive's folder (or `fallback_name`), and returns its path. Nothing is left behind if
/// the archive does not hold a branch.
pub fn import_branch_archive(
    zip_path: &Path,
    branches_dir: &Path,
    fallback_name: &str,
) -> Result<PathBuf, String> {
    fs::create_dir_all(branches_dir).map_err(|e| e.to_string())?;
    let work = branches_dir.join(format!(".import-{}", crate::random_hex(8)));
    let result = extract(zip_path, &work).and_then(|()| {
        let root = find_branch_root(&work).ok_or(
            "This .zip does not contain a Driftleaf branch. It should hold one branch folder, \
             the one with a hidden .driftleaf folder inside.",
        )?;
        let name = if root == work {
            fallback_name.to_string()
        } else {
            root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
        };
        let destination = unused_folder(branches_dir, &name);
        // A writer lock held by the device that made the archive means nothing here.
        let _ = fs::remove_file(root.join(".driftleaf-writer.sqlite"));
        fs::rename(&root, &destination).map_err(|e| e.to_string())?;
        Ok(destination)
    });
    let _ = fs::remove_dir_all(&work);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("driftleaf-archive-{name}-{}", crate::random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fake_branch(at: &Path) {
        fs::create_dir_all(at.join(DRIFTLEAF_DIR).join("notes")).unwrap();
        fs::write(at.join(DRIFTLEAF_DIR).join("vault.json"), b"{}").unwrap();
        fs::write(at.join(DRIFTLEAF_DIR).join("notes").join("a.enc"), b"ciphertext").unwrap();
    }

    #[test]
    fn branch_round_trips_through_an_archive() {
        let root = scratch("round");
        let source = root.join("Journal");
        fake_branch(&source);
        let zip_path = root.join("Journal.zip");
        archive_folder(&source, &zip_path).unwrap();

        let branches = root.join("branches");
        let imported = import_branch_archive(&zip_path, &branches, "Imported").unwrap();
        assert_eq!(imported.file_name().unwrap(), "Journal");
        assert_eq!(
            fs::read(imported.join(DRIFTLEAF_DIR).join("notes").join("a.enc")).unwrap(),
            b"ciphertext"
        );
        // A second import of the same archive gets its own folder.
        let again = import_branch_archive(&zip_path, &branches, "Imported").unwrap();
        assert_eq!(again.file_name().unwrap(), "Journal 2");

        let listed = list_branches(&branches).unwrap();
        let names: Vec<&str> = listed.as_array().unwrap().iter().map(|b| b["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["Journal", "Journal 2"]);
        assert!(fs::read_dir(&branches).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().starts_with(".import")));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn archives_without_a_branch_or_with_escaping_paths_are_refused() {
        let root = scratch("refuse");
        let plain = root.join("plain");
        fs::create_dir_all(&plain).unwrap();
        fs::write(plain.join("note.md"), b"hello").unwrap();
        let zip_path = root.join("plain.zip");
        archive_folder(&plain, &zip_path).unwrap();
        let branches = root.join("branches");
        assert!(import_branch_archive(&zip_path, &branches, "x").unwrap_err().contains("does not contain"));

        let evil = root.join("evil.zip");
        {
            let mut writer = zip::ZipWriter::new(fs::File::create(&evil).unwrap());
            writer.start_file("../escape.txt", zip::write::SimpleFileOptions::default()).unwrap();
            std::io::Write::write_all(&mut writer, b"x").unwrap();
            writer.finish().unwrap();
        }
        assert!(import_branch_archive(&evil, &branches, "x").unwrap_err().contains("outside"));
        assert!(!root.join("escape.txt").exists());
        assert_eq!(list_branches(&branches).unwrap(), json!([]));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn new_folders_get_safe_unique_names() {
        let root = scratch("names");
        let first = new_branch_folder(&root, "../My: Notes").unwrap();
        assert_eq!(first.parent().unwrap(), root);
        assert_eq!(first.file_name().unwrap(), "-My- Notes");
        let blank = new_branch_folder(&root, "  ").unwrap();
        assert_eq!(blank.file_name().unwrap(), "Branch");
        let again = new_branch_folder(&root, "  ").unwrap();
        assert_eq!(again.file_name().unwrap(), "Branch 2");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_new_branch_never_gets_a_hidden_folder_name() {
        for requested in [". .foo", " . . foo", "...foo", " .foo "] {
            assert_eq!(folder_name(requested), "foo", "{requested:?}");
        }
        assert_eq!(folder_name(". ."), "Branch");
    }
}
