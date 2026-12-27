package org.aetherassembly.driftleaf

import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject

// Driftleaf's Android activity. The app draws edge to edge, so this reports the system bar,
// display cutout and keyboard insets to the page (which pads itself), sends the back button
// to the page first (closing a dialog or the sidebar before leaving the app), tells the page
// when the app is paused or resumed (to save drafts and apply auto-lock), and keeps note
// contents out of screenshots and the recent-apps preview unless the user allows it. It also
// passes on the "Quick capture" app shortcut and text shared to Driftleaf from other apps.
class MainActivity : TauriActivity() {
  private var webView: WebView? = null
  @Volatile private var insetsJson = "{\"top\":0,\"right\":0,\"bottom\":0,\"left\":0,\"keyboard\":0}"
  // A capture request from the shortcut or a share, waiting for the page to take it.
  @Volatile private var pendingCapture: String? = null

  // The page handles back itself; the generated default would only walk WebView history,
  // which Driftleaf never uses.
  override val handleBackNavigation: Boolean = false

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
    // Only for a fresh start. A recreated activity, or one reopened from Recents, still has
    // the intent it was first started with, whose text was already captured.
    val fromHistory = ((intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
    if (savedInstanceState == null && !fromHistory) takeCapture(intent)
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val view = webView
        if (view == null) {
          leave()
          return
        }
        view.evaluateJavascript("(window.__driftleafBack ? window.__driftleafBack() : false)") { handled ->
          if (handled != "true") leave()
        }
      }

      private fun leave() {
        isEnabled = false
        onBackPressedDispatcher.onBackPressed()
        isEnabled = true
      }
    })
  }

  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView
    // Only insets, a switch, and text the user chose to share cross this bridge: nothing
    // from a branch.
    webView.addJavascriptInterface(Bridge(), "DriftleafAndroid")
    ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
      val density = resources.displayMetrics.density
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime())
      val json = JSONObject()
        .put("top", bars.top / density)
        .put("right", bars.right / density)
        .put("bottom", bars.bottom / density)
        .put("left", bars.left / density)
        .put("keyboard", maxOf(0f, (keyboard.bottom - bars.bottom) / density))
        .toString()
      insetsJson = json
      dispatch("driftleaf:insets", json)
      ViewCompat.onApplyWindowInsets(view, insets)
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    if (takeCapture(intent)) dispatch("driftleaf:capture", "null")
  }

  // Shared text is capped well below a note's size limit; the user sees it before saving.
  private fun takeCapture(intent: Intent?): Boolean {
    val text = when (intent?.action) {
      "org.aetherassembly.driftleaf.QUICK_CAPTURE" -> ""
      Intent.ACTION_SEND -> {
        if (intent.type?.startsWith("text/") != true) return false
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
        val body = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString() ?: ""
        listOfNotNull(subject?.takeIf { it.isNotBlank() && !body.contains(it) }, body)
          .joinToString("\n\n")
          .take(100_000)
      }
      else -> return false
    }
    pendingCapture = JSONObject().put("text", text).toString()
    return true
  }

  override fun onPause() {
    dispatch("driftleaf:pause", "null")
    super.onPause()
  }

  override fun onResume() {
    super.onResume()
    dispatch("driftleaf:resume", "null")
  }

  private fun dispatch(name: String, detailJson: String) {
    webView?.post {
      webView?.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('$name', { detail: $detailJson }))",
        null
      )
    }
  }

  private inner class Bridge {
    @JavascriptInterface
    fun insets(): String = insetsJson

    // The waiting capture request as {"text": ...}, or "" if there is none. Taken once.
    @JavascriptInterface
    fun takeCapture(): String = synchronized(this@MainActivity) {
      val capture = pendingCapture ?: ""
      pendingCapture = null
      capture
    }

    @JavascriptInterface
    fun setScreenshotsAllowed(allowed: Boolean) {
      runOnUiThread {
        if (allowed) {
          window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        } else {
          window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        }
      }
    }
  }
}
