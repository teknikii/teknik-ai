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
// - Notifications while Teknik is in the background (no push service: Android may pause the app after a while):
//   the page sends {"notify": {kind, title, body, url}} and the activity shows it only when it is not in front.
//   Tapping one opens Teknik at `url` (a path in the app). Android 13 and later ask first, only when the person turns
//   notifications on in Settings ({"notifyPermission": true}).
// - Phone link (contracts section 46): a teknik://link?... link (the code the computer shows, opened from the
//   camera app or another app) is handed to the page as {link: "<the link>"}, so it links with no typing.
// - The camera: Teknik's own scanner asks for it only when the person taps Scan the code (WebView permission).
// - The phone link key (contracts section 46.8): {"vault": {id, op: put|get|delete, name, value}} keeps a small
//   secret encrypted with an AES key that lives in the Android Keystore and never leaves it; the answer is
//   {"vault": {id, ok, value?, error?}}. Only the app's own pages (http://tauri.localhost) may use it.
// Pages talk to it through one message channel, `teknikAndroid` (androidx.webkit WebMessageListener), in the top
// frame only. A page posts "hello" when it loads (it gets the fold state, whether something was shared, whether it
// may notify and a tapped notification's path) and "share" when its composer is ready (it gets the shared items,
// once). Nothing else is offered.

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.view.View
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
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
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private var webView: WebView? = null
  private var page: JavaScriptReplyProxy? = null
  private var shared: JSONObject? = null
  private var layout: WindowLayoutInfo? = null
  private var tracker: WindowInfoTrackerCallbackAdapter? = null
  private var inFront = false
  private var openPath: String? = null // a tapped notification's path, until the page takes it
  private var openLink: String? = null // a teknik://link?... link, until the page takes it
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
    if (savedInstanceState == null) { readShare(intent); readOpen(intent); readLink(intent) }
    CoreBridge.onIntent(this, intent) // Teknik Core on the phone (CoreBridge.kt): the smoke test's start only
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    readShare(intent)
    readOpen(intent)
    readLink(intent)
    CoreBridge.onIntent(this, intent) // Teknik Core on the phone (CoreBridge.kt)
  }

  override fun onResume() {
    super.onResume()
    inFront = true
  }

  override fun onPause() {
    inFront = false
    super.onPause()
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
    // An app, not a web page: no pinch or double-tap zoom (Android's font size setting still applies).
    webView.settings.setSupportZoom(false)
    webView.settings.builtInZoomControls = false
    webView.settings.displayZoomControls = false
    CoreBridge.install(this, webView) // Teknik Core on the phone: its own channel, app page only (CoreBridge.kt)
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
    WebViewCompat.addWebMessageListener(webView, "teknikAndroid", setOf("*")) { _, message, sourceOrigin, isMainFrame, reply ->
      if (isMainFrame) {
        page = reply
        val data = message.data ?: ""
        when {
          data == "hello" -> {
            val hello = JSONObject().put("fold", foldJson()).put("share", shared != null).put("notify", notifyState())
            openPath?.let { hello.put("open", it) }
            openLink?.let { hello.put("link", it) }
            if (send(hello)) { openPath = null; openLink = null }
          }
          data == "share" -> shared?.let { s ->
            shared = null
            send(JSONObject().put("shared", s))
          }
          data.startsWith("{") -> try {
            val m = JSONObject(data)
            m.optJSONObject("notify")?.let { notify(it) }
            m.optJSONObject("vault")?.let { if (sourceOrigin.host == "tauri.localhost") vault(it) }
            if (m.optBoolean("notifyPermission")) askNotify()
          } catch (e: Exception) {
            // not a message for us
          }
        }
      }
    }
  }

  private fun send(msg: JSONObject): Boolean {
    val p = page ?: return false
    return try {
      p.postMessage(msg.toString())
      true
    } catch (e: Exception) {
      false // the page that asked has gone; the next page says hello again
    }
  }

  // ---------- notifications ----------
  // "granted", "default" (not asked yet) or "denied" (asked and refused, or turned off in Android's settings).
  private fun notifyState(): String {
    if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
      return if (getPreferences(MODE_PRIVATE).getBoolean("notifyAsked", false)) "denied" else "default"
    }
    return if (NotificationManagerCompat.from(this).areNotificationsEnabled()) "granted" else "denied"
  }

  private fun askNotify() {
    if (Build.VERSION.SDK_INT < 33 || notifyState() == "granted") {
      send(JSONObject().put("notifyPermission", notifyState()))
      return
    }
    getPreferences(MODE_PRIVATE).edit().putBoolean("notifyAsked", true).apply()
    ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFY_REQUEST)
  }

  override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode == NOTIFY_REQUEST) send(JSONObject().put("notifyPermission", notifyState()))
  }

  private fun notify(n: JSONObject) {
    if (inFront || notifyState() != "granted") return // the page is on screen: it shows things itself
    val mgr = getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= 26 && mgr.getNotificationChannel(CHANNEL) == null) {
      mgr.createNotificationChannel(NotificationChannel(CHANNEL, "Waiting for you", NotificationManager.IMPORTANCE_HIGH).apply {
        description = "Approvals waiting and answers ready while Teknik is in the background"
      })
    }
    val path = n.optString("url", "/").let { if (it.startsWith("/") && !it.startsWith("//")) it.take(300) else "/" }
    val title = n.optString("title", "Teknik").take(80)
    val body = n.optString("body", "").take(240)
    val tap = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      putExtra(OPEN_EXTRA, path)
    }
    val pending = PendingIntent.getActivity(this, path.hashCode(), tap, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    val built = NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setContentIntent(pending)
      .setAutoCancel(true)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .build()
    try {
      NotificationManagerCompat.from(this).notify(path.hashCode(), built)
    } catch (e: SecurityException) {
      // the permission was taken away a moment ago
    }
  }

  // A tapped notification: the page opens its path (now, or when it says hello).
  private fun readOpen(intent: Intent?) {
    if (intent == null) return
    val path = intent.getStringExtra(OPEN_EXTRA) ?: return
    intent.removeExtra(OPEN_EXTRA)
    if (!path.startsWith("/") || path.startsWith("//")) return
    openPath = path
    if (send(JSONObject().put("open", path))) openPath = null
  }

  private fun readLink(intent: Intent?) {
    if (intent == null || intent.action != Intent.ACTION_VIEW) return
    val d = intent.data ?: return
    if (d.scheme != "teknik" || d.host != "link") return
    val text = d.toString()
    if (text.length > 4096) return
    intent.data = null
    openLink = text
    if (send(JSONObject().put("link", text))) openLink = null
  }

  // ---------- the phone link key (Android Keystore) ----------
  private fun vault(v: JSONObject) {
    val out = JSONObject().put("id", v.optString("id"))
    try {
      val name = v.optString("name")
      require(Regex("^[A-Za-z0-9._-]{1,80}$").matches(name))
      val prefs = getSharedPreferences(VAULT_PREFS, MODE_PRIVATE)
      when (v.optString("op")) {
        "put" -> {
          val value = v.getString("value")
          require(value.length <= 16384)
          prefs.edit().putString(name, seal(value)).apply()
        }
        // A value this Keystore key cannot open (restored from a backup onto another phone) counts as missing.
        "get" -> prefs.getString(name, null)?.let {
          try { out.put("value", unseal(it)) } catch (e: java.security.GeneralSecurityException) { prefs.edit().remove(name).apply() }
        }
        "delete" -> prefs.edit().remove(name).apply()
        else -> throw IllegalArgumentException("op")
      }
      out.put("ok", true)
    } catch (e: Exception) {
      out.put("ok", false).put("error", e.javaClass.simpleName)
    }
    send(JSONObject().put("vault", out))
  }

  private fun vaultKey(): SecretKey {
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (ks.getKey(VAULT_KEY, null) as? SecretKey)?.let { return it }
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    gen.init(KeyGenParameterSpec.Builder(VAULT_KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .build())
    return gen.generateKey()
  }

  private fun seal(text: String): String {
    val c = Cipher.getInstance("AES/GCM/NoPadding")
    c.init(Cipher.ENCRYPT_MODE, vaultKey())
    return Base64.encodeToString(c.iv + c.doFinal(text.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
  }

  private fun unseal(s: String): String {
    val b = Base64.decode(s, Base64.NO_WRAP)
    val c = Cipher.getInstance("AES/GCM/NoPadding")
    c.init(Cipher.DECRYPT_MODE, vaultKey(), GCMParameterSpec(128, b, 0, 12))
    return String(c.doFinal(b, 12, b.size - 12), Charsets.UTF_8)
  }

  companion object {
    private const val VAULT_KEY = "teknik-phone-link"
    private const val VAULT_PREFS = "teknik-vault"
    private const val CHANNEL = "teknik-waiting"
    private const val OPEN_EXTRA = "sh.teknik.app.OPEN"
    private const val NOTIFY_REQUEST = 7301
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
