package __PACKAGE__

// The page's side of Teknik Core on the phone (docs/contracts.md section 47), in the app's own process.
// MainActivity.kt calls it from two places, one line each:
//   install(ctx, webView)  in onWebViewCreate:
//     - window.teknikAndroidCore = {supported, engine, abi} at document start on every page (no secrets: what this
//       build can do, so the setup sheet knows at once whether "On this phone" can be picked, and a Teknik Core's own
//       page knows to send the person back to the app's page for This phone)
//     - the `teknikCore` message channel, offered by the WebView to the app's own bundled page only
//       (http://tauri.localhost), main frame only. The answer to "status" holds the control token once Teknik Core is
//       ready, so no other page ever gets the channel.
//   onIntent(ctx, intent)  in onCreate and onNewIntent: the smoke test's start (only in a build made with
//     -PteknikSmoke=true, never in a release)
// Messages: {"do": "hello"|"status"|"start"|"stop"|"restart"|"log", "id": n} -> {"id": n, ...}
//   {"do": "note", "text": ...}  no answer: how far the page got opening Teknik Core, into the system log (tag
//                                TeknikCore, "page: ..."; the page never puts a token or sign-in address in it)
//   {"do": "smoke-done"}         no answer: the smoke test's page is on its way to Teknik Core (until then every
//                                page load is told "smoke", so a page that reloaded meanwhile starts again)
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File
import org.json.JSONArray
import org.json.JSONObject

object CoreBridge {
  @Volatile private var smoke = false

  /** True when this APK carries Teknik Core (Node, the JNI shim and the bundle). */
  fun supported(ctx: Context): Boolean {
    val lib = File(ctx.applicationInfo.nativeLibraryDir)
    if (!File(lib, "libnode.so").exists() || !File(lib, "libteknikcore.so").exists()) return false
    return try { ctx.assets.open(CoreService.ASSET_JSON).close(); true } catch (e: Exception) { false }
  }

  /** True when this APK also carries the model server (arm64 builds; the x86_64 emulator build has Node and Core only). */
  fun engine(ctx: Context): Boolean = File(ctx.applicationInfo.nativeLibraryDir, "libllama-server.so").exists()

  fun install(ctx: Context, webView: WebView) {
    val app = ctx.applicationContext
    // The emulator smoke test reads the page through DevTools (android-smoke.sh core-ready); release builds never.
    if (BuildConfig.TEKNIK_SMOKE) WebView.setWebContentsDebuggingEnabled(true)
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
      val caps = JSONObject().put("supported", supported(app)).put("engine", engine(app)).put("abi", Build.SUPPORTED_ABIS.firstOrNull() ?: "")
      WebViewCompat.addDocumentStartJavaScript(webView, "window.teknikAndroidCore = Object.freeze($caps);", setOf("*"))
    }
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
    WebViewCompat.addWebMessageListener(webView, CHANNEL, setOf(PAGE_ORIGIN)) { _, message, origin, isMainFrame, reply ->
      if (isMainFrame && trusted(origin)) {
        try { handle(app, JSONObject(message.data ?: "{}"), reply) } catch (e: Exception) { /* not a message for us */ }
      }
    }
  }

  fun onIntent(ctx: Context, intent: Intent?) {
    if (!BuildConfig.TEKNIK_SMOKE || intent == null) return
    if (intent.getStringExtra(SMOKE_EXTRA) == "core") { intent.removeExtra(SMOKE_EXTRA); smoke = true }
  }

  fun trusted(origin: Uri?): Boolean = origin != null && origin.host == "tauri.localhost" && (origin.scheme == "http" || origin.scheme == "https")

  private fun handle(app: Context, m: JSONObject, proxy: JavaScriptReplyProxy) {
    val id = m.opt("id")
    // Replies go out on the UI thread (the reply proxy is used only there).
    val ui = Handler(Looper.getMainLooper())
    val reply = { o: JSONObject -> ui.post { try { proxy.postMessage(o.put("id", id).toString()) } catch (e: Exception) { /* the page has gone */ } }; Unit }
    when (m.optString("do")) {
      "hello" -> { val o = JSONObject().put("hello", true); if (smoke) o.put("smoke", "core"); reply(o) }
      "smoke-done" -> { smoke = false }
      "note" -> android.util.Log.i("TeknikCore", "page: ${m.optString("text").replace(Regex("\\s+"), " ").take(300)}")
      "status" -> Thread { reply(status(app)) }.start()
      "log" -> Thread { reply(JSONObject().put("log", logTail(app))) }.start()
      "start" -> { start(app); Thread { reply(status(app)) }.start() }
      "stop" -> { stop(app); reply(JSONObject().put("state", "stopping")) }
      "restart" -> Thread {
        stop(app)
        val end = SystemClock.elapsedRealtime() + 20_000
        while (corePid(app) != null && SystemClock.elapsedRealtime() < end) SystemClock.sleep(250)
        start(app)
        reply(status(app))
      }.start()
      else -> reply(JSONObject().put("error", "unknown"))
    }
  }

  fun start(ctx: Context) {
    if (!supported(ctx)) return
    ContextCompat.startForegroundService(ctx, Intent(ctx, CoreService::class.java).setAction(CoreService.ACTION_START))
  }

  fun stop(ctx: Context) {
    if (corePid(ctx) == null) return // nothing runs: nothing to stop (and no process is started just for that)
    ctx.startService(Intent(ctx, CoreService::class.java).setAction(CoreService.ACTION_STOP))
  }

  /** The :core process, or null when it does not run. */
  fun corePid(ctx: Context): Int? {
    val am = ctx.getSystemService(ActivityManager::class.java) ?: return null
    val name = "${ctx.packageName}:core"
    return am.runningAppProcesses?.firstOrNull { it.processName == name }?.pid
  }

  private fun read(f: File): JSONObject? = try { if (f.exists()) JSONObject(f.readText()) else null } catch (e: Exception) { null }

  /**
   * {supported, engine, state, message?, control?, token?, core?}. state: off | starting | ready | stopping | failed.
   * A state file from before the phone restarted means off; one whose process is gone means it stopped (failed,
   * unless it was stopping).
   */
  fun status(ctx: Context): JSONObject {
    val out = JSONObject().put("supported", supported(ctx)).put("engine", engine(ctx))
    val st = read(File(ctx.filesDir, CoreService.STATE))
    val pid = corePid(ctx)
    val sameBoot = st != null && Math.abs(st.optLong("boot") - CoreService.bootTime()) < 60_000
    val said = if (sameBoot) st!!.optString("state", "off") else "off"
    if (pid == null || (sameBoot && st!!.optInt("pid") != pid)) {
      val state = when (said) {
        "starting", "ready" -> "failed"
        "failed" -> "failed"
        else -> "off"
      }
      out.put("state", state)
      if (state == "failed") out.put("message", st?.optString("message")?.takeIf { it.isNotEmpty() } ?: "Teknik Core stopped unexpectedly.")
      return out
    }
    val ready = read(File(ctx.filesDir, CoreService.READY))
    if (said == "stopping") return out.put("state", "stopping")
    if (ready != null && ready.optInt("pid") == pid && ready.optString("control").startsWith("http://127.0.0.1:")) {
      out.put("state", "ready").put("control", ready.getString("control")).put("token", ready.getString("token"))
      if (ready.optString("core").isNotEmpty()) out.put("core", ready.getString("core"))
      return out
    }
    return out.put("state", "starting")
  }

  /** The last lines Node wrote (files/core.log), for "stopped unexpectedly" and the Logs page while it starts. */
  fun logTail(ctx: Context, lines: Int = 200): JSONArray {
    val f = File(ctx.filesDir, CoreService.LOG)
    val out = JSONArray()
    if (!f.exists()) return out
    val all = try { f.readLines() } catch (e: Exception) { emptyList() }
    for (l in all.takeLast(lines)) out.put(l.take(2000))
    return out
  }

  const val SMOKE_EXTRA = "sh.teknik.app.SMOKE"
  private const val CHANNEL = "teknikCore"
  private const val PAGE_ORIGIN = "http://tauri.localhost"
}
