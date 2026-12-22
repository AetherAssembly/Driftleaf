package org.aetherassembly.driftleaf

import android.app.Activity
import android.net.Uri
import android.provider.OpenableColumns
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class CopyInArgs {
  lateinit var uri: String
  lateinit var directory: String
}

@InvokeArg
class CopyOutArgs {
  lateinit var path: String
  lateinit var uri: String
}

// Android's file pickers return content:// URIs, not paths. Driftleaf's Rust core works on
// paths, so the shell (src-tauri/src/android_files.rs) copies a picked file into the app's
// cache before reading it, and copies a finished export from the cache to the location the
// user chose. Called from Rust only; the page has no access to this plugin.
@TauriPlugin
class FilesPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun copyIn(invoke: Invoke) {
    val args = invoke.parseArgs(CopyInArgs::class.java)
    Thread {
      try {
        val uri = Uri.parse(args.uri)
        val name = safeName(displayName(uri))
        val directory = File(args.directory)
        directory.mkdirs()
        val target = File(directory, name)
        val input = activity.contentResolver.openInputStream(uri)
          ?: throw IllegalStateException("The chosen file could not be opened")
        input.use { source -> target.outputStream().use { source.copyTo(it, 1 shl 16) } }
        invoke.resolve(JSObject().put("path", target.absolutePath).put("name", name))
      } catch (error: Exception) {
        invoke.reject(error.message ?: "The chosen file could not be read")
      }
    }.start()
  }

  @Command
  fun copyOut(invoke: Invoke) {
    val args = invoke.parseArgs(CopyOutArgs::class.java)
    Thread {
      try {
        val output = activity.contentResolver.openOutputStream(Uri.parse(args.uri), "wt")
          ?: throw IllegalStateException("The chosen location could not be written")
        File(args.path).inputStream().use { source -> output.use { source.copyTo(it, 1 shl 16) } }
        invoke.resolve(JSObject().put("name", displayName(Uri.parse(args.uri))))
      } catch (error: Exception) {
        invoke.reject(error.message ?: "The file could not be saved")
      }
    }.start()
  }

  private fun displayName(uri: Uri): String {
    activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
      if (cursor.moveToFirst()) {
        val name = cursor.getString(0)
        if (!name.isNullOrBlank()) return name
      }
    }
    return uri.lastPathSegment ?: "file"
  }

  // The provider supplies the name, so keep only its last path segment and drop anything
  // that would leave the cache folder it is written into.
  private fun safeName(name: String): String {
    val base = name.substringAfterLast('/').substringAfterLast('\\').trim()
    return if (base.isEmpty() || base == "." || base == "..") "file" else base.take(200)
  }
}
