package attendance.stanza.tablet

import android.Manifest
import android.annotation.SuppressLint
import android.app.ActivityManager
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.hardware.display.DisplayManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.util.Size
import android.view.KeyEvent
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.core.UseCase
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import org.json.JSONObject
import java.time.LocalTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.Executors

/** The only screen of the app. It is also the tablet's home screen, so switching the tablet on leads here. */
class MainActivity : ComponentActivity(), Ui, Menu.Actions {
    private val store by lazy { Store(applicationContext) }; private val lock by lazy { Lock(applicationContext) }; private val voice by lazy { Voice(applicationContext, store) }
    private val link by lazy { Link(store, ::about) { runOnUiThread(::connected) } }
    private lateinit var screen: Screen; private lateinit var root: FrameLayout; private var menu: Menu? = null
    private var preview: PreviewView? = null; private var cases = listOf<UseCase>(); private val frames = Frames(); private val filler = Executors.newSingleThreadExecutor()
    private var scanner: Scanner? = null; private var started = false; @Volatile private var paused = true; @Volatile private var ready = false; @Volatile private var quiet = 0L; private var lastFace = SystemClock.elapsedRealtime()
    private lateinit var eye: Eye
    override val busy get() = paused || menu != null || SystemClock.elapsedRealtime() < quiet

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true) }
        root = FrameLayout(this); screen = Screen(this, store, ::openMenu); setContentView(root)
        val own = Extra.eye(this, root) // only in the version for testing
        if (own == null) preview = PreviewView(this).also(root::addView); eye = own ?: frames
        root.addView(screen, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        root.addOnLayoutChangeListener { _, _, top, _, bottom, _, _, _, _ -> for (i in 0 until root.childCount - 1) root.getChildAt(i).takeIf { it !== menu && it !== screen }?.let { v -> val h = ((bottom - top) * (1 - Screen.OPEN)).toInt(); if (v.layoutParams.height != h) root.post { v.layoutParams = FrameLayout.LayoutParams(MATCH_PARENT, h) } } }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) { override fun handleOnBackPressed() = closeMenu() })
        registerReceiver(wake, IntentFilter(Intent.ACTION_SCREEN_OFF))
        getSystemService(DisplayManager::class.java).registerDisplayListener(turned, null)
        code(intent); connected()
        screen.wait("Starting", "")
        link.start(); root.postDelayed(watchdog, 20_000)
        if (lock.full) bindService(Intent(this, Guard::class.java), guard, BIND_AUTO_CREATE)
    }
    private val guard = object : ServiceConnection { override fun onServiceConnected(name: ComponentName, sign: IBinder) = Unit; override fun onServiceDisconnected(name: ComponentName) = Unit }
    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); code(intent) }
    /** Scans for as long as this screen is in front. */
    private fun scan() = Thread {
        try { val vision = models(applicationContext); runOnUiThread { ready = true; if (!paused && scanner == null) scanner = Scanner(vision, eye, store, this) { link.ring() }.also { it.start() } } }
        catch (e: Throwable) { Log.e("Stanza", "models did not load", e); runOnUiThread { screen.wait("This tablet cannot run the app", "${e.message}") } }
    }.start()
    /** The setup by cable hands over the pairing code. A tablet that is connected already ignores it. Telling ping back shows the computer that this is the tablet on the cable. */
    private fun code(intent: Intent?) { val text = intent?.getStringExtra("code") ?: return; store["ping"] = intent.getStringExtra("ping"); if (store["host"] == null && Link.parse(text) != null) store["code"] = text; link.ring() }

    override fun onResume() {
        super.onResume(); paused = false; front = true; away = false; if (store["closed"] != null) store["closed"] = null; root.removeCallbacks(back); closeMenu(); hideBars()
        runCatching { lock.shut() }.onFailure { Log.e("Stanza", "not locked", it) }
        if (getSystemService(ActivityManager::class.java).lockTaskModeState == ActivityManager.LOCK_TASK_MODE_NONE && (lock.full || store["host"] != null)) runCatching { startLockTask() }
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) startCamera() else if (!started) { started = true; permission.launch(Manifest.permission.CAMERA) }
        scan(); link.ring(); root.postDelayed({ link.ring() }, 1500) // by then the tablet is locked, which Admin wants to know
    }
    override fun onPause() { paused = true; front = false; scanner?.finish(); scanner = null; super.onPause() }
    companion object {
        /** The models are big. They are loaded once and stay, even when Android builds this screen anew. */
        @Synchronized private fun models(context: Context) = loaded ?: Vision(context).also { loaded = it }
        private var loaded: Vision? = null
        /** True while this screen is the one people see. */
        @Volatile var front = false
        /** True while someone with the password has left it. Otherwise nothing else may stay in front. */
        @Volatile var away = false
    }
    private val back = Runnable { if (paused && lock.full) startActivity(screen(this)) }
    override fun onStop() { super.onStop(); if (!away) root.postDelayed(back, 500) }
    private val shut get() = getSystemService(ActivityManager::class.java).lockTaskModeState == ActivityManager.LOCK_TASK_MODE_LOCKED
    override fun onDestroy() { runCatching { unbindService(guard) }; scanner?.finish(); link.finish(); voice.close(); unregisterReceiver(wake); getSystemService(DisplayManager::class.java).unregisterDisplayListener(turned); root.removeCallbacks(watchdog); super.onDestroy() }
    override fun onWindowFocusChanged(has: Boolean) { super.onWindowFocusChanged(has); if (has) hideBars() }
    override fun onConfigurationChanged(c: Configuration) { super.onConfigurationChanged(c); menu?.let { closeMenu() } }
    /** The keys on the side do nothing, so nobody can turn the voice off in passing. */
    override fun dispatchKeyEvent(e: KeyEvent) = e.keyCode in intArrayOf(KeyEvent.KEYCODE_VOLUME_UP, KeyEvent.KEYCODE_VOLUME_DOWN, KeyEvent.KEYCODE_VOLUME_MUTE) || super.dispatchKeyEvent(e)
    @Suppress("DEPRECATION")
    private fun hideBars() { if (Build.VERSION.SDK_INT >= 30) { window.setDecorFitsSystemWindows(false); window.insetsController?.apply { hide(WindowInsets.Type.systemBars()); systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE } } else window.decorView.systemUiVisibility = 0x1706 }

    // Always on: after the power key the screen comes back by itself.
    @Suppress("DEPRECATION")
    private val wake = object : BroadcastReceiver() { override fun onReceive(c: Context, i: Intent) { if (!paused || lock.full) getSystemService(PowerManager::class.java).newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP, "stanza:on").acquire(3000) } }

    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok -> if (ok) startCamera() else screen.wait("The camera is not allowed", "Open Settings, Apps, Stanza attendance, Permissions, and allow the camera.") }
    @SuppressLint("RestrictedApi")
    private fun startCamera() {
        val view = preview ?: return; val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            try {
                val provider = future.get(); val turn = display.rotation
                val shape = ResolutionSelector.Builder().setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY).setResolutionStrategy(ResolutionStrategy(Size(1280, 720), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER)).build()
                val seen = Preview.Builder().setResolutionSelector(shape).setTargetRotation(turn).build().also { it.surfaceProvider = view.surfaceProvider }
                val read = ImageAnalysis.Builder().setResolutionSelector(shape).setTargetRotation(turn).setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_RGBA_8888).setOutputImageRotationEnabled(true).setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
                read.setAnalyzer(filler) { image -> image.use(frames::put) }
                val camera = listOf(CameraSelector.DEFAULT_FRONT_CAMERA, CameraSelector.DEFAULT_BACK_CAMERA).firstOrNull(provider::hasCamera) ?: CameraSelector.Builder().build()
                provider.unbindAll(); provider.bindToLifecycle(this, camera, seen, read); cases = listOf(seen, read)
            } catch (e: Exception) { Log.e("Stanza", "camera did not start", e); screen.wait("The camera does not start", "Switch the tablet off and on again.") }
        }, mainExecutor)
    }
    private val turned = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(id: Int) = Unit
        override fun onDisplayRemoved(id: Int) = Unit
        override fun onDisplayChanged(id: Int) { val turn = root.display?.rotation ?: return; for (c in cases) when (c) { is Preview -> c.targetRotation = turn; is ImageAnalysis -> c.targetRotation = turn } }
    }
    /** Without new pictures for a while the camera is started again, and if that does not help, the whole app is. */
    private val watchdog = object : Runnable {
        var dead = 0
        override fun run() {
            if (!paused && preview != null && cases.isNotEmpty() && frames.age() > 15_000) { Log.w("Stanza", "no pictures"); if (++dead > 3) android.os.Process.killProcess(android.os.Process.myPid()) else startCamera() } else dead = 0
            root.postDelayed(this, 10_000)
        }
    }

    // What the scanner wants to show. It calls from its own thread.
    private fun show(work: () -> Unit) = runOnUiThread { if (menu == null) work() }
    override fun waiting(closer: Boolean) = show {
        val still = SystemClock.elapsedRealtime() - lastFace > 120_000 && !closer; light(!still)
        screen.clock(when { store.students().isEmpty() -> "No students yet. Add them in Admin."; closer -> "Come closer"; else -> "Look at the tablet to mark attendance" })
    }
    override fun checking(text: String, progress: Double, box: Box?, picture: Picture) { val w = picture.width; val h = picture.height; show { awake(); screen.check(text, progress, box, w, h) } }
    override fun marked(name: String) = show { awake(); screen.name(name); voice.say(name) }
    override fun sorry(title: String, detail: String, sound: Boolean) = show { awake(); screen.sorry(title, detail); if (sound) voice.no() }
    override fun connect(title: String, detail: String) = show { awake(); screen.note(title, detail) }
    override fun code(text: String) { store["code"] = text; link.ring() }
    private fun awake() { lastFace = SystemClock.elapsedRealtime(); light(true) }
    private fun light(on: Boolean) { screen.night = !on; val b = if (on) WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE else 0.06f; if (window.attributes.screenBrightness != b) window.attributes = window.attributes.apply { screenBrightness = b } }
    /** The computer has answered for the first time, or the students have changed. */
    private fun connected() { if (store["host"] != null && store["greeted"] == null) { store["greeted"] = "1"; quiet = SystemClock.elapsedRealtime() + 2500; screen.note("Connected", store["company"] ?: ""); if (!paused) runCatching { if (getSystemService(ActivityManager::class.java).lockTaskModeState == ActivityManager.LOCK_TASK_MODE_NONE) startLockTask() } } }

    private fun openMenu() { if (menu == null) menu = Menu(this, Password(store), voice, ::status, ::closeMenu, this).also { root.addView(it, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT)) }; light(true) }
    private fun closeMenu() { menu?.let(root::removeView); menu = null; lastFace = SystemClock.elapsedRealtime() }
    private fun status() = listOfNotNull(
        store["host"]?.let { "Connected to ${store["company"].orEmpty().ifEmpty { "the computer" }}, last contact ${store["latest"]?.toLongOrNull()?.let { t -> java.time.Instant.ofEpochMilli(t).atZone(store.zone()).format(DateTimeFormatter.ofPattern("d MMM, h:mm a", Locale.ENGLISH)) }}" } ?: "Not connected to a computer",
        store.waitingCount().takeIf { it > 0 }?.let { "$it not sent yet. They are sent as soon as there is a connection." },
        if (lock.full) "Locked: this app cannot be closed or removed without the password" else "Not fully locked. In Admin, look under Tablet.",
        "${store.students().size} students, version ${packageManager.getPackageInfo(packageName, 0).versionName}",
    )
    /** What Admin on the computer shows about this tablet. */
    private fun about(): JSONObject {
        val battery = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)); val i = { key: String -> battery?.getIntExtra(key, -1) ?: -1 }
        return JSONObject().put("name", "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}").put("version", packageManager.getPackageInfo(packageName, 0).versionName).put("locked", lock.full && shut).put("pin", getSystemService(KeyguardManager::class.java).isDeviceSecure)
            .put("battery", 100 * i(BatteryManager.EXTRA_LEVEL) / maxOf(1, i(BatteryManager.EXTRA_SCALE))).put("power", i(BatteryManager.EXTRA_PLUGGED) > 0).put("ready", ready).put("students", store.students().size).put("ping", store["ping"]).put("gone", gone)
    }

    // Behind the password.
    override fun wifi() { away = true; lock.allowSettings(true); startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)); root.postDelayed(back, 180_000) } // nobody leaves the settings open for others
    override fun reconnect() = part { closeMenu() }
    @Volatile private var gone = false
    /** Tells the computer that this tablet leaves, if it answers within a few seconds. Otherwise Admin would go on waiting for it. */
    private fun part(then: () -> Unit) { if (gone) return; gone = true; Thread { Thread { link.last() }.apply { start(); join(5000) }; runOnUiThread { store.forget(); gone = false; then() } }.start() }
    override fun leave() { away = true; store["closed"] = "1"; lock.open(); runCatching { stopLockTask() }; lock.others.firstOrNull()?.let { startActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME).setComponent(if (lock.full) null else it).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }; root.postDelayed({ link.ring() }, 500); root.postDelayed(::finishAndRemoveTask, 3000) } // tells Admin first
    override fun remove() { away = true; part { lock.giveUp(); runCatching { stopLockTask() }; startActivity(Intent(Intent.ACTION_DELETE, Uri.parse("package:$packageName"))) } }
}
