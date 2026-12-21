package __PACKAGE__

// Teknik Core on the phone (docs/plans/android-core.md, docs/contracts.md section 47). desktop/scripts/android-setup.mjs
// copies this file next to MainActivity.kt, filling in the package, and declares the service in its own process
// (android:process=":core", a foreground service of type specialUse).
// - Start: shows the ongoing notification ("Teknik Core is running", with Stop), unpacks the Core bundle from the
//   APK's assets when it changed (assets/teknik-core.json sha256), then starts Node (libnode.so, through the JNI shim
//   libteknikcore.so) with packages/core-runtime/main.js --bin <native library folder> --ready-file ... --no-stdin.
//   The runtime writes files/core-ready.json ({control, token, core, pid}) when it is ready.
// - Stop: asks the runtime to quit (POST /quit with the token, so the database closes cleanly), then ends this
//   process. Node can start only once per process, so Stop and Restart always end the :core process; a crash in Node
//   never takes the app's window with it.
// - Supervision: files/core-state.json says what this process is doing (starting, ready, stopping) and when it began;
//   CoreBridge.kt (in the app's own process) compares it with the processes that run to tell "off", "starting",
//   "ready" and "stopped unexpectedly" apart. Node's output goes to files/core.log and the Android log (TeknikCore).
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.Process
import android.os.SystemClock
import android.system.Os
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.zip.ZipInputStream
import org.json.JSONObject

class CoreService : Service() {
  @Volatile private var running = false
  @Volatile private var stopping = false

  private external fun startNode(args: Array<String>, logPath: String): Int

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // A foreground service must show its notification at once, whatever it was asked to do.
    foreground(if (intent?.action == ACTION_STOP) "Stopping Teknik Core" else if (running) "Teknik Core is running" else "Starting Teknik Core")
    if (intent?.action == ACTION_STOP) stop() else start()
    return START_NOT_STICKY // never restarted by Android on its own: the person starts it
  }

  private fun start() {
    if (running) return
    running = true
    stopping = false
    // Node needs a bigger stack than a default thread has.
    Thread(null, Runnable { runCore() }, "teknik-core", 16L * 1024 * 1024).start()
  }

  private fun runCore() {
    var message: String? = null
    try {
      writeState(this, "starting", null)
      val root = unpack()
      val bin = applicationInfo.nativeLibraryDir
      val data = File(filesDir, "core").apply { mkdirs() }
      val home = File(filesDir, "home").apply { mkdirs() }
      Os.setenv("HOME", home.path, true)
      Os.setenv("TMPDIR", cacheDir.path, true)
      // llama-swap starts llama-server from the same folder; it finds its libraries there.
      Os.setenv("LD_LIBRARY_PATH", bin, true)
      Os.setenv("TEKNIK_DEVICE_NAME", (Build.MODEL ?: "Phone").take(60), true)
      Os.setenv("TEKNIK_CORE_DATA", data.path, true)
      File(filesDir, READY).delete()
      watchReady()
      System.loadLibrary("node")
      System.loadLibrary("teknikcore")
      val main = File(root, "teknik/packages/core-runtime/main.js")
      val args = arrayOf("node", main.path, "--data", data.path, "--resources", File(root, "teknik").path,
        "--bin", bin, "--ready-file", File(filesDir, READY).path, "--no-stdin")
      val code = startNode(args, File(filesDir, LOG).path)
      // Node returned without ending the process (a fatal error before the runtime started, mostly).
      if (!stopping) message = "Teknik Core stopped (exit code $code)."
    } catch (e: Throwable) {
      message = "Teknik Core could not start: ${e.message ?: e.javaClass.simpleName}"
    }
    writeState(this, if (message == null) "off" else "failed", message)
    end()
  }

  private fun stop() {
    if (!running) { writeState(this, "off", null); end(); return }
    if (stopping) return
    stopping = true
    writeState(this, "stopping", null)
    Thread {
      try {
        val ready = JSONObject(File(filesDir, READY).readText())
        val c = URL(ready.getString("control") + "/quit").openConnection() as HttpURLConnection
        c.requestMethod = "POST"
        c.setRequestProperty("x-teknik-control", ready.getString("token"))
        c.connectTimeout = 3000
        c.readTimeout = 5000
        c.responseCode // the runtime answers, closes the database, then ends this process
        c.disconnect()
      } catch (e: Exception) {
        // not ready yet, or already gone: end the process below
      }
      SystemClock.sleep(10_000) // a runtime that did not end by now is ended
      writeState(this, "off", null)
      end()
    }.start()
  }

  private fun end() {
    try { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) } catch (e: Exception) { /* not in the foreground */ }
    stopSelf()
    Process.killProcess(Process.myPid())
  }

  // The ready file appears: the notification says so and the state is "ready".
  private fun watchReady() {
    Thread {
      val f = File(filesDir, READY)
      while (running && !stopping) {
        if (f.exists()) {
          writeState(this, "ready", null)
          foreground("Teknik Core is running")
          return@Thread
        }
        SystemClock.sleep(300)
      }
    }.start()
  }

  // assets/teknik-core.zip -> files/teknik-core, only when its sha256 differs from the one unpacked last.
  private fun unpack(): File {
    val root = File(filesDir, "teknik-core")
    val want = JSONObject(assets.open(ASSET_JSON).bufferedReader().use { it.readText() }).getString("sha256")
    val stamp = File(root, ".stamp")
    if (stamp.exists() && stamp.readText().trim() == want) return root
    root.deleteRecursively()
    root.mkdirs()
    val base = root.canonicalPath + File.separator
    val digest = MessageDigest.getInstance("SHA-256")
    assets.open(ASSET_ZIP).use { raw ->
      val counted = java.security.DigestInputStream(raw, digest)
      ZipInputStream(counted.buffered()).use { zip ->
        while (true) {
          val e = zip.nextEntry ?: break
          val out = File(root, e.name)
          if (!out.canonicalPath.startsWith(base)) throw IllegalStateException("bad path in the Core bundle: ${e.name}")
          if (e.isDirectory) { out.mkdirs(); continue }
          out.parentFile?.mkdirs()
          out.outputStream().use { zip.copyTo(it) }
        }
        while (counted.read() >= 0) { /* the rest, for the digest */ }
      }
    }
    val got = digest.digest().joinToString("") { "%02x".format(it) }
    if (got != want) { root.deleteRecursively(); throw IllegalStateException("the Core bundle in this app is damaged (sha256 $got)") }
    stamp.writeText(want)
    return root
  }

  private fun foreground(text: String) {
    val mgr = getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= 26 && mgr.getNotificationChannel(CHANNEL) == null) {
      mgr.createNotificationChannel(NotificationChannel(CHANNEL, "Teknik Core", NotificationManager.IMPORTANCE_LOW).apply {
        description = "Shows while Teknik Core runs on this phone"
      })
    }
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 1, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
    val stopIntent = PendingIntent.getService(this, 2, Intent(this, CoreService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    val n: Notification = NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle(text)
      .setContentText("Your AI runs on this phone. Stop it when you do not need it.")
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setContentIntent(open)
      .addAction(0, "Stop", stopIntent)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .build()
    val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
    ServiceCompat.startForeground(this, NOTIFICATION_ID, n, type)
  }

  companion object {
    const val ACTION_START = "sh.teknik.app.CORE_START"
    const val ACTION_STOP = "sh.teknik.app.CORE_STOP"
    const val READY = "core-ready.json"
    const val STATE = "core-state.json"
    const val LOG = "core.log"
    const val ASSET_ZIP = "teknik-core.zip"
    const val ASSET_JSON = "teknik-core.json"
    private const val CHANNEL = "teknik-core"
    private const val NOTIFICATION_ID = 7401

    // When this phone last started (so a state written before a restart of the phone is not taken for now).
    fun bootTime(): Long = System.currentTimeMillis() - SystemClock.elapsedRealtime()

    fun writeState(ctx: Context, state: String, message: String?) {
      val j = JSONObject().put("state", state).put("pid", Process.myPid()).put("boot", bootTime()).put("at", System.currentTimeMillis())
      if (message != null) j.put("message", message.take(500))
      val tmp = File(ctx.filesDir, "$STATE.tmp")
      tmp.writeText(j.toString())
      tmp.renameTo(File(ctx.filesDir, STATE))
      android.util.Log.i("TeknikCore", "state: $state${if (message != null) " ($message)" else ""}") // no secrets: the smoke test reads these
    }
  }
}
