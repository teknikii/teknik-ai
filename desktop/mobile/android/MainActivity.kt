package __PACKAGE__

// Teknik's Android activity (WP-M1). desktop/scripts/android-setup.mjs copies this file over the one
// `tauri android init` generates, filling in the package. What it adds to Tauri's default activity:
// - Safe areas: the app draws edge to edge, so the page is kept clear of the status bar, the navigation bar, a
//   camera cutout and the keyboard by padding the content view (the page itself needs no env() values).
// - Folding and unfolding, split screen and rotation never restart the activity (android:configChanges in the
//   manifest), so the WebView, the draft, the scroll position and the open conversation stay as they are.
// - Fold awareness: Jetpack WindowManager reports a hinge (book or tabletop posture). The page gets it as
//   {fold: {orientation, state, separating, x, y, width, height}} in CSS pixels of the page, or {fold: null}.
// - Share to Teknik: text, pictures and text files shared from another app start a new conversation with them in
//   the composer (nothing is sent until the person sends it).
// Pages talk to it through one message channel, `teknikAndroid` (androidx.webkit WebMessageListener), in the top
// frame only. A page posts "hello" when it loads (it gets the fold state and whether something was shared) and
// "share" when its composer is ready (it gets the shared items, once). Nothing else is offered.

import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.util.Base64
import android.view.View
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.core.util.Consumer
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.window.java.layout.WindowInfoTrackerCallbackAdapter
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import androidx.window.layout.WindowLayoutInfo
import java.io.ByteArrayOutputStream
import java.io.InputStream
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private var webView: WebView? = null
  private var page: JavaScriptReplyProxy? = null
  private var shared: JSONObject? = null
  private var layout: WindowLayoutInfo? = null
  private var tracker: WindowInfoTrackerCallbackAdapter? = null
  private val onLayout = Consumer<WindowLayoutInfo> { info ->
    layout = info
    send(JSONObject().put("fold", foldJson()))
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    paintBehindBars()
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { v, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      v.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
      v.post { send(JSONObject().put("fold", foldJson())) } // the page moved inside the window
      WindowInsetsCompat.CONSUMED
    }
    if (savedInstanceState == null) readShare(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    readShare(intent)
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    paintBehindBars() // light or dark changed; folding and resizing need nothing else here
  }

  override fun onStart() {
    super.onStart()
    try {
      val t = WindowInfoTrackerCallbackAdapter(WindowInfoTracker.getOrCreate(this))
      t.addWindowLayoutInfoListener(this, ContextCompat.getMainExecutor(this), onLayout)
      tracker = t
    } catch (e: Exception) {
      tracker = null // no WindowManager extensions on this device: the page uses the window size only
    }
  }

  override fun onStop() {
    tracker?.removeWindowLayoutInfoListener(onLayout)
    tracker = null
    super.onStop()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    this.webView = webView
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
    WebViewCompat.addWebMessageListener(webView, "teknikAndroid", setOf("*")) { _, message, _, isMainFrame, reply ->
      if (isMainFrame) {
        page = reply
        when (message.data) {
          "hello" -> send(JSONObject().put("fold", foldJson()).put("share", shared != null))
          "share" -> shared?.let { s ->
            shared = null
            send(JSONObject().put("shared", s))
          }
        }
      }
    }
  }

  private fun send(msg: JSONObject) {
    try {
      page?.postMessage(msg.toString())
    } catch (e: Exception) {
      // the page that asked has gone; the next page says hello again
    }
  }

  // The colour behind the status and navigation bars: the app's own background (app/tokens.css).
  private fun paintBehindBars() {
    val night = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    window.decorView.setBackgroundColor(if (night) Color.rgb(0x0d, 0x1f, 0x1c) else Color.rgb(0xf4, 0xf7, 0xf6))
  }

  // The hinge in CSS pixels of the page, or null when there is none (or it does not split the screen).
  private fun foldJson(): Any {
    val info = layout ?: return JSONObject.NULL
    val view = webView ?: return JSONObject.NULL
    val f = info.displayFeatures.filterIsInstance<FoldingFeature>().firstOrNull() ?: return JSONObject.NULL
    val at = IntArray(2)
    view.getLocationInWindow(at)
    val d = resources.displayMetrics.density
    val b = f.bounds
    return JSONObject()
      .put("orientation", if (f.orientation == FoldingFeature.Orientation.VERTICAL) "vertical" else "horizontal")
      .put("state", if (f.state == FoldingFeature.State.HALF_OPENED) "half-opened" else "flat")
      .put("separating", f.isSeparating)
      .put("x", ((b.left - at[0]) / d).toDouble())
      .put("y", ((b.top - at[1]) / d).toDouble())
      .put("width", (b.width() / d).toDouble())
      .put("height", (b.height() / d).toDouble())
  }

  // Share to Teknik (ACTION_SEND, ACTION_SEND_MULTIPLE): text, and up to 10 files (20 MB together).
  private fun readShare(intent: Intent?) {
    if (intent == null) return
    val action = intent.action
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return
    val out = JSONObject()
    intent.getStringExtra(Intent.EXTRA_SUBJECT)?.let { out.put("subject", it.take(500)) }
    intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.let { out.put("text", it.toString().take(100_000)) }
    val uris = ArrayList<Uri>()
    if (action == Intent.ACTION_SEND) {
      IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.let { uris.add(it) }
    } else {
      IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.let { uris.addAll(it) }
    }
    val files = JSONArray()
    var left = 20L * 1024 * 1024
    for (uri in uris.take(10)) {
      val name = displayName(uri)
      val type = contentResolver.getType(uri) ?: "application/octet-stream"
      val item = JSONObject().put("name", name).put("type", type)
      // The same limits as "Open in Teknik" on the desktop (app/js/native-os.js): pictures up to 10 MB, text files
      // up to 512 KB.
      val image = type.startsWith("image/")
      val text = type.startsWith("text/") || type == "application/json"
      try {
        if (!image && !text) {
          item.put("error", "not_supported")
        } else {
          val bytes = contentResolver.openInputStream(uri)?.use { readAtMost(it, minOf(left, if (image) 10L * 1024 * 1024 else 512L * 1024)) }
          when {
            bytes == null -> item.put("error", "too_big")
            image -> item.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP))
            else -> item.put("text", String(bytes, Charsets.UTF_8))
          }
          if (bytes != null) left -= bytes.size
        }
      } catch (e: Exception) {
        item.put("error", "unreadable")
      }
      files.put(item)
    }
    if (files.length() > 0) out.put("files", files)
    if (out.length() == 0) return
    shared = out
    send(JSONObject().put("share", true)) // a page already open asks for it when its composer is ready
  }

  private fun displayName(uri: Uri): String {
    try {
      contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
        if (c.moveToFirst()) {
          val n = c.getString(0)
          if (!n.isNullOrBlank()) return n.take(200)
        }
      }
    } catch (e: Exception) {
      // fall through
    }
    return uri.lastPathSegment?.substringAfterLast('/')?.take(200) ?: "shared file"
  }

  // The stream's bytes, or null when it is longer than `max`.
  private fun readAtMost(input: InputStream, max: Long): ByteArray? {
    val out = ByteArrayOutputStream()
    val buf = ByteArray(64 * 1024)
    var total = 0L
    while (true) {
      val n = input.read(buf)
      if (n < 0) break
      total += n
      if (total > max) return null
      out.write(buf, 0, n)
    }
    return out.toByteArray()
  }
}
