package org.aetherassembly.driftleaf

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.widget.FrameLayout
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.io.ByteArrayInputStream

// Extensions on Android. The desktop app runs each extension in a window of its own; Android
// has one window per app, and an iframe in the main page is not a boundary there (Android's
// WebView gives every frame the page's command bridge). So each extension gets a screen of
// its own with a plain WebView that has no Tauri bridge, no network, no storage, and no way to
// navigate. Its only way out is the five read-only calls below, which Rust checks again
// (src-tauri/src/extensions.rs) before the branch answers them.

@InvokeArg
class OpenExtensionArgs {
  lateinit var label: String
  lateinit var name: String
  lateinit var source: String
  lateinit var channel: Channel
}

@InvokeArg
class ExtensionReplyArgs {
  lateinit var label: String
  var requestId: Int = 0
  var ok: Boolean = false
  // The result or error message, as JSON text.
  lateinit var value: String
}

private class ExtensionSession(
  val name: String,
  var source: String?,
  val secure: Boolean,
  val channel: Channel,
) {
  var activity: ExtensionActivity? = null
}

private object ExtensionSessions {
  val sessions = HashMap<String, ExtensionSession>()
}

@TauriPlugin
class ExtensionHostPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun open(invoke: Invoke) {
    val args = invoke.parseArgs(OpenExtensionArgs::class.java)
    // The extension's screen follows the main screen's choice about screenshots.
    val secure = (activity.window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE) != 0
    synchronized(ExtensionSessions) {
      ExtensionSessions.sessions[args.label] =
        ExtensionSession(args.name, args.source, secure, args.channel)
    }
    activity.runOnUiThread {
      activity.startActivity(
        Intent(activity, ExtensionActivity::class.java).putExtra(ExtensionActivity.LABEL, args.label)
      )
    }
    invoke.resolve()
  }

  @Command
  fun reply(invoke: Invoke) {
    val args = invoke.parseArgs(ExtensionReplyArgs::class.java)
    val target = synchronized(ExtensionSessions) { ExtensionSessions.sessions[args.label]?.activity }
    target?.deliver(args.requestId, args.ok, args.value)
    invoke.resolve()
  }

  // Locking the branch closes every extension, as it does on the desktop.
  @Command
  fun closeAll(invoke: Invoke) {
    val open = synchronized(ExtensionSessions) {
      // One whose screen has not been created yet is dropped, so that screen closes itself.
      ExtensionSessions.sessions.values.removeAll { it.activity == null }
      ExtensionSessions.sessions.values.mapNotNull { it.activity }
    }
    activity.runOnUiThread { open.forEach { it.finish() } }
    invoke.resolve()
  }
}

class ExtensionActivity : ComponentActivity() {
  companion object {
    const val LABEL = "label"
    private const val BASE_URL = "https://extension.driftleaf.invalid/"
  }

  private var label: String? = null
  private var webView: WebView? = null

  @SuppressLint("SetJavaScriptEnabled")
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    val label = intent.getStringExtra(LABEL)
    // The source is handed over once: a recreated screen (after rotation, say) cannot
    // fetch it again, which matches the desktop's single-use bootstrap.
    val session = label?.let { synchronized(ExtensionSessions) { ExtensionSessions.sessions[it] } }
    val source = session?.let { synchronized(ExtensionSessions) { it.source.also { _ -> it.source = null } } }
    if (session == null || source == null) {
      finish()
      return
    }
    this.label = label
    session.activity = this
    title = "${session.name} — Driftleaf extension"
    if (session.secure) {
      window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
    }

    val view = WebView(this)
    view.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = false
      allowFileAccess = false
      allowContentAccess = false
      blockNetworkLoads = true
      cacheMode = WebSettings.LOAD_NO_CACHE
      setSupportMultipleWindows(false)
      javaScriptCanOpenWindowsAutomatically = false
      setGeolocationEnabled(false)
    }
    view.webViewClient = object : WebViewClient() {
      // Nothing loads except the page itself (handed over as data, below) and data: URLs,
      // which hold nothing from outside.
      override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
        if (request.url.scheme == "data") null
        else WebResourceResponse("text/plain", "utf-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(ByteArray(0)))

      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true
    }
    view.addJavascriptInterface(Host(), "DriftleafExtensionHost")
    // A WebView ignores its own padding, so a frame around it keeps the page clear of the
    // system bars and the keyboard.
    val frame = FrameLayout(this)
    frame.setBackgroundColor(android.graphics.Color.WHITE)
    frame.addView(view, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
    ViewCompat.setOnApplyWindowInsetsListener(frame) { v, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
      v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      WindowInsetsCompat.CONSUMED
    }
    setContentView(frame)
    webView = view
    view.loadDataWithBaseURL(BASE_URL, page(source), "text/html", "utf-8", null)
  }

  private fun page(source: String): String {
    // The same contract as public/extension.html, carried over a JavaScript interface
    // instead of Tauri's bridge. The source goes in as a JSON string, so nothing in it can
    // end the script early.
    val quoted = JSONObject.quote(source).replace("</", "<\\/")
    return """<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Driftleaf extension</title></head><body>
<script>
(() => {
  const host = window.DriftleafExtensionHost;
  delete window.DriftleafExtensionHost;
  const pending = new Map();
  let next = 1;
  Object.defineProperty(window, '__driftleafReply', { value: (id, ok, value) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    ok ? entry.resolve(value) : entry.reject(new Error(String(value)));
  } });
  const call = (method, args = []) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    host.call(id, method, JSON.stringify(args));
  });
  Object.defineProperty(window, 'driftleafExtension', { value: Object.freeze({
    listNotes: () => call('listNotes'), readNote: id => call('readNote', [id]),
    graph: () => call('graph'), listDatabases: () => call('listDatabases'),
    readDatabase: id => call('readDatabase', [id])
  }) });
  const script = document.createElement('script');
  script.textContent = $quoted;
  document.body.appendChild(script);
})();
</script></body></html>"""
  }

  fun deliver(requestId: Int, ok: Boolean, valueJson: String) {
    runOnUiThread {
      webView?.evaluateJavascript("window.__driftleafReply && window.__driftleafReply($requestId, $ok, $valueJson)", null)
    }
  }

  private inner class Host {
    @JavascriptInterface
    fun call(requestId: Int, method: String, argsJson: String) {
      val label = label ?: return
      val session = synchronized(ExtensionSessions) { ExtensionSessions.sessions[label] } ?: return
      session.channel.send(
        JSObject()
          .put("requestId", requestId)
          .put("method", method)
          .put("args", argsJson)
      )
    }
  }

  override fun onDestroy() {
    webView?.destroy()
    webView = null
    val label = label
    // Rotation recreates the screen, but the extension cannot restart without its source,
    // so the session ends whenever this screen does.
    if (label != null) {
      val session = synchronized(ExtensionSessions) { ExtensionSessions.sessions.remove(label) }
      session?.channel?.send(JSObject().put("closed", true))
    }
    super.onDestroy()
  }
}
