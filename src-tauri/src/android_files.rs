// Android file handling. Android's pickers return content:// URIs rather than paths, and
// its folder picker grants access through a document tree the Rust core cannot walk. So:
//
// - a picked file is copied into the app's cache (by FilesPlugin.kt) and the core reads that
//   copy, which is deleted once the command using it is done;
// - an export or backup is written into the cache first and then copied to the file the
//   user named in the system's save dialog;
// - branches live in folders of their own under `branches` in the app's private storage,
//   and move between devices as .zip archives (crates/driftleaf-core/src/branch_archive.rs).
use serde::Deserialize;
use serde_json::json;
use std::path::{Path, PathBuf};
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tokio::sync::oneshot;

#[cfg(target_os = "android")]
struct Files(tauri::plugin::PluginHandle<Wry>);

// The screen extensions run in on Android (ExtensionHost.kt).
#[cfg(target_os = "android")]
pub struct ExtensionHost(pub tauri::plugin::PluginHandle<Wry>);

pub fn init() -> TauriPlugin<Wry> {
    Builder::new("driftleaf-files")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin("org.aetherassembly.driftleaf", "FilesPlugin")?;
                _app.manage(Files(handle));
            }
            Ok(())
        })
        .build()
}

// A Tauri plugin of its own: each one wraps exactly one native plugin.
pub fn init_extension_host() -> TauriPlugin<Wry> {
    Builder::new("driftleaf-extensions")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let host = _api.register_android_plugin("org.aetherassembly.driftleaf", "ExtensionHostPlugin")?;
                _app.manage(ExtensionHost(host));
            }
            Ok(())
        })
        .build()
}

#[derive(Deserialize)]
struct CopiedIn {
    path: String,
}

#[derive(Deserialize)]
struct CopiedOut {
    name: String,
}

pub fn branches_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("branches"))
}

// A new, empty folder under the cache for one command's files.
pub fn work_dir(app: &AppHandle, kind: &str) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join(kind)
        .join(super::uuid_like_suffix());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

// Leftovers from a command the system interrupted. Called at startup.
pub fn clear_work_dirs(app: &AppHandle) {
    if let Ok(cache) = app.path().app_cache_dir() {
        for kind in ["incoming", "outgoing"] {
            let _ = std::fs::remove_dir_all(cache.join(kind));
        }
    }
}

pub fn remove_work_dir(dir: &Path) {
    let _ = std::fs::remove_dir_all(dir);
}

// Removes its work folder when dropped, on every return path of the command holding it.
pub struct WorkDir(pub PathBuf);

impl Drop for WorkDir {
    fn drop(&mut self) {
        remove_work_dir(&self.0);
    }
}

// A local path for something a picker returned, copying it into `into` when it is a
// content:// URI. The copy keeps the provider's file name, so the extension still tells the
// importer what kind of file it is.
pub async fn local_copy(app: &AppHandle, file: FilePath, into: &Path) -> Result<PathBuf, String> {
    match file {
        FilePath::Path(path) => Ok(path),
        FilePath::Url(url) if url.scheme() == "file" => {
            url.to_file_path().map_err(|_| "The chosen file could not be read".to_string())
        }
        FilePath::Url(url) => {
            #[cfg(target_os = "android")]
            {
                let copied: CopiedIn = app
                    .state::<Files>()
                    .0
                    .run_mobile_plugin_async(
                        "copyIn",
                        json!({ "uri": url.as_str(), "directory": into.to_string_lossy() }),
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(PathBuf::from(copied.path))
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = (app, into, url);
                Err("This kind of file location is only supported on Android".into())
            }
        }
    }
}

// Copies the finished file at `source` to where the save dialog pointed, and returns the
// name the user sees for it.
pub async fn deliver(app: &AppHandle, source: &Path, destination: FilePath) -> Result<String, String> {
    match destination {
        FilePath::Path(path) => {
            tokio::fs::copy(source, &path).await.map_err(|e| e.to_string())?;
            Ok(path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
        }
        FilePath::Url(url) => {
            #[cfg(target_os = "android")]
            {
                let saved: CopiedOut = app
                    .state::<Files>()
                    .0
                    .run_mobile_plugin_async(
                        "copyOut",
                        json!({ "path": source.to_string_lossy(), "uri": url.as_str() }),
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(saved.name)
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = (app, source, url);
                Err("This kind of file location is only supported on Android".into())
            }
        }
    }
}

// The system save dialog, suggesting `file_name`. None if the user cancelled.
pub async fn ask_save_location(
    app: &AppHandle,
    title: &str,
    file_name: &str,
) -> Result<Option<FilePath>, String> {
    let (tx, rx) = oneshot::channel();
    app.dialog()
        .file()
        .set_title(title)
        .set_file_name(file_name)
        .save_file(move |file| {
            let _ = tx.send(file);
        });
    rx.await.map_err(|_| "The save dialog closed unexpectedly".to_string())
}

// One file from the system picker, copied into a fresh work folder. Returns the copy and
// the folder (to remove afterwards), or None if the user cancelled.
pub async fn pick_one(
    app: &AppHandle,
    title: &str,
    kind: &str,
) -> Result<Option<(PathBuf, PathBuf)>, String> {
    let (tx, rx) = oneshot::channel();
    app.dialog().file().set_title(title).pick_file(move |file| {
        let _ = tx.send(file);
    });
    let Some(file) = rx.await.map_err(|_| "The file picker closed unexpectedly".to_string())? else {
        return Ok(None);
    };
    let dir = work_dir(app, kind)?;
    match local_copy(app, file, &dir).await {
        Ok(path) => Ok(Some((path, dir))),
        Err(error) => {
            remove_work_dir(&dir);
            Err(error)
        }
    }
}
