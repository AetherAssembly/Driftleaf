use super::{validate_main_window, Backend};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::Mutex as AsyncMutex;

#[derive(Default)]
pub struct ExtensionWindows {
    sources: Mutex<HashMap<String, Option<String>>>,
    next_id: AtomicU64,
    pub lifecycle: AsyncMutex<()>,
}

impl ExtensionWindows {
    pub fn close_all(&self, app: &AppHandle) {
        #[cfg(target_os = "android")]
        {
            self.sources.lock().unwrap().clear();
            let host = app.state::<crate::android_files::ExtensionHost>();
            let _ = host.0.run_mobile_plugin::<()>("closeAll", ());
            return;
        }
        #[allow(unreachable_code)]
        let labels: Vec<_> = self
            .sources
            .lock()
            .unwrap()
            .drain()
            .map(|(label, _)| label)
            .collect();
        for label in labels {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.destroy();
            }
        }
    }
    pub fn forget(&self, label: &str) {
        self.sources.lock().unwrap().remove(label);
    }
    fn contains(&self, label: &str) -> bool {
        self.sources.lock().unwrap().contains_key(label)
    }
}

#[tauri::command]
pub async fn run_extension(
    window: WebviewWindow,
    app: AppHandle,
    id: String,
    state: tauri::State<'_, Arc<ExtensionWindows>>,
    backend: tauri::State<'_, Arc<Backend>>,
) -> Result<(), String> {
    validate_main_window(window.label())?;
    let _guard = state.lifecycle.lock().await;
    let label = format!("extension-{}", state.next_id.fetch_add(1, Ordering::SeqCst));
    let extension = backend
        .call("extensions.trustedOpen", vec![json!(id), json!(label)])
        .await?;
    let source = extension
        .get("source")
        .and_then(Value::as_str)
        .ok_or("Invalid extension source")?;
    let name = extension
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("Extension");
    #[cfg(target_os = "android")]
    return open_on_android(&app, &label, name, source, state.inner().clone(), backend.inner().clone());
    #[allow(unreachable_code)]
    let allowed_url = window
        .url()
        .map_err(|e| e.to_string())?
        .join("extension.html")
        .map_err(|e| e.to_string())?;
    state
        .sources
        .lock()
        .unwrap()
        .insert(label.clone(), Some(source.to_owned()));
    let built = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("extension.html".into()))
        .title(format!("{name} — Driftleaf extension"))
        .inner_size(800.0, 600.0)
        .incognito(true)
        .devtools(false)
        .on_navigation(move |url| url == &allowed_url)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build();
    if let Err(error) = built {
        state.forget(&label);
        let _ = backend
            .call("extensions.trustedClose", vec![json!(label)])
            .await;
        return Err(error.to_string());
    }
    Ok(())
}

#[tauri::command]
pub fn extension_bootstrap(
    window: WebviewWindow,
    state: tauri::State<'_, Arc<ExtensionWindows>>,
) -> Result<String, String> {
    state
        .sources
        .lock()
        .unwrap()
        .get_mut(window.label())
        .and_then(Option::take)
        .ok_or_else(|| "This extension session is no longer available".into())
}

#[tauri::command]
pub async fn extension_call(
    window: WebviewWindow,
    method: String,
    args: Vec<Value>,
    state: tauri::State<'_, Arc<ExtensionWindows>>,
    backend: tauri::State<'_, Arc<Backend>>,
) -> Result<Value, String> {
    if !state.contains(window.label()) {
        return Err("This window is not an active extension".into());
    }
    validate_method(&method, &args)?;
    backend
        .call(
            "extensions.trustedCall",
            vec![json!(window.label()), json!(method), json!(args)],
        )
        .await
}

// Android: the extension runs on a screen of its own (ExtensionHost.kt). Its calls come back
// over a channel and get the same checks as a desktop extension window's, under its label.
#[cfg(target_os = "android")]
fn open_on_android(
    app: &AppHandle,
    label: &str,
    name: &str,
    source: &str,
    state: Arc<ExtensionWindows>,
    backend: Arc<Backend>,
) -> Result<(), String> {
    use tauri::ipc::{Channel, InvokeResponseBody};
    // Registered as open, with no source left to bootstrap: the screen gets it directly.
    state.sources.lock().unwrap().insert(label.to_owned(), None);
    let handle = app.clone();
    let session = label.to_owned();
    let channel_state = state.clone();
    let channel: Channel<Value> = Channel::new(move |body: InvokeResponseBody| {
        let InvokeResponseBody::Json(text) = body else { return Ok(()) };
        let Ok(message) = serde_json::from_str::<Value>(&text) else { return Ok(()) };
        let (app, label, state, backend) =
            (handle.clone(), session.clone(), channel_state.clone(), backend.clone());
        tauri::async_runtime::spawn(async move {
            if message.get("closed").is_some() {
                state.forget(&label);
                let _ = backend.call("extensions.trustedClose", vec![json!(label)]).await;
                return;
            }
            let request_id = message.get("requestId").and_then(Value::as_i64).unwrap_or(0);
            let method = message.get("method").and_then(Value::as_str).unwrap_or_default().to_owned();
            let args: Vec<Value> = message
                .get("args")
                .and_then(Value::as_str)
                .and_then(|text| serde_json::from_str(text).ok())
                .unwrap_or_default();
            let result = if !state.contains(&label) {
                Err("This extension session is no longer available".to_string())
            } else {
                match validate_method(&method, &args) {
                    Ok(()) => backend
                        .call("extensions.trustedCall", vec![json!(label), json!(method), json!(args)])
                        .await,
                    Err(error) => Err(error),
                }
            };
            let (ok, value) = match result {
                Ok(value) => (true, value),
                Err(error) => (false, json!(error)),
            };
            let host = app.state::<crate::android_files::ExtensionHost>();
            let _ = host.0.run_mobile_plugin::<()>(
                "reply",
                json!({ "label": label, "requestId": request_id, "ok": ok, "value": value.to_string() }),
            );
        });
        Ok(())
    });
    let host = app.state::<crate::android_files::ExtensionHost>();
    if let Err(error) = host.0.run_mobile_plugin::<()>(
        "open",
        json!({ "label": label, "name": name, "source": source, "channel": channel }),
    ) {
        state.forget(label);
        let backend_for_close = app.state::<Arc<Backend>>().inner().clone();
        let label = label.to_owned();
        tauri::async_runtime::spawn(async move {
            let _ = backend_for_close.call("extensions.trustedClose", vec![json!(label)]).await;
        });
        return Err(error.to_string());
    }
    Ok(())
}

fn validate_method(method: &str, args: &[Value]) -> Result<(), String> {
    let valid = match method {
        "listNotes" | "listDatabases" | "graph" => args.is_empty(),
        "readNote" | "readDatabase" => args.len() == 1 && args[0].is_string(),
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err("Unknown extension command or invalid arguments".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_read_contract_is_exposed() {
        assert!(validate_method("listNotes", &[]).is_ok());
        assert!(validate_method("readNote", &[json!("id")]).is_ok());
        for method in [
            "constructor",
            "__internal.requireVault",
            "notes.write",
            "vault.unlock",
        ] {
            assert!(validate_method(method, &[]).is_err());
        }
        assert!(validate_method("readNote", &[]).is_err());
        assert!(validate_method("listNotes", &[Value::Null]).is_err());
    }
}
