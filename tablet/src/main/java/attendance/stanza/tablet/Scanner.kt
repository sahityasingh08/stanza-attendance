package attendance.stanza.tablet

import android.os.SystemClock
import android.util.Log
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit

/** Where the pictures come from. next waits for a new one and gives null when none came for a while. */
interface Eye { fun next(): Picture? }

/** What the scanner wants to show. Called from its own thread. */
interface Ui {
    fun waiting(closer: Boolean)
    fun checking(text: String, progress: Double, box: Box?, picture: Picture)
    fun marked(name: String)
    fun sorry(title: String, detail: String, sound: Boolean = true)
    fun connect(title: String, detail: String)
    /** The camera has read a pairing code. */
    fun code(text: String)
    /** Nothing is scanned while this is true, for example while the menu is open. */
    val busy: Boolean
}

/** Watches the camera, person by person: is the face real, whose is it, one mark a day. The same rules as public/face.js and public/kiosk.js. */
class Scanner(private val vision: Vision, private val eye: Eye, private val store: Store, private val ui: Ui, private val now: () -> Long = SystemClock::elapsedRealtime, private val onMark: () -> Unit) : Thread("scanner") {
    /** verdict is real, photo, screen or unsure. numbers say whose face it is, if it was clear enough to read. */
    class Person(val verdict: String, val readings: Real.Readings, val numbers: FloatArray?)

    /** A heavy model that works in the background. It takes the next question only when it has answered the last one. */
    private class Helper<T>(name: String) {
        private val pool = Executors.newSingleThreadExecutor { Thread(it, name) }
        private var job: Future<T>? = null
        val free get() = job == null
        fun ask(work: () -> T) { job = pool.submit(work) }
        /** The answer, once there is one. */
        fun answer(): T? { val j = job?.takeIf { it.isDone } ?: return null; job = null; try { return j.get() } catch (e: ExecutionException) { throw e.cause ?: e } }
        fun close() { pool.shutdownNow(); runCatching { pool.awaitTermination(10, TimeUnit.SECONDS) } }
    }
    private class Read(val from: Any, val numbers: FloatArray, val straight: Boolean, val readings: Real.Readings?)

    private val reader = Helper<Read>("reader"); private val things = Helper<Unit>("things")
    private var copy: Picture? = null; private var fails = 0; private var failedAt = 0L; private var asked = now()
    @Volatile private var running = true

    override fun run() = synchronized(vision) { // the one before may still be busy with a model
        while (running) try { onePerson() } catch (e: InterruptedException) { break } catch (e: Exception) { Log.e("Stanza", "scan failed", e); SystemClock.sleep(500) }
        interrupted(); reader.close(); things.close()
    }
    fun finish() { running = false; interrupt() }

    /**
     * Watches one person until the check is sure. The first straight face says who this is, and only from then on does
     * anything count. All the while the face is read again and again and has to stay the same person. Otherwise a photo
     * could take over from a real face. Gives null when stop says so.
     */
    fun person(level: String, stop: (Look) -> Boolean): Person? {
        var watch: Real.Watch? = null; var odd = 0; var last = now(); val seen = ArrayList<FloatArray>(); val shots = ArrayList<FloatArray>()
        fun restart() { watch = null; odd = 0; seen.clear(); shots.clear() }
        while (running) {
            val p = eye.next() ?: return null; val l = vision.look(p)
            var upTo: Real.Readings? = null // the evidence up to a look that was just read and shows the same person
            reader.answer()?.takeIf { it.from === watch }?.let { r ->
                odd = if (seen.isNotEmpty() && seen.minOf { Vision.distance(it, r.numbers) } > (if (r.straight) SAME else TURNED)) odd + 1 else 0
                if (odd > 1) restart() // someone else stepped in
                if (odd == 0) { if (seen.size < 8) seen += r.numbers; if (r.straight && shots.size < 6) shots += r.numbers; if (seen.size >= WANT) upTo = r.readings }
            }
            if (stop(l)) return null
            if (l.state != Look.State.FACE) {
                if (l.state != Look.State.NONE || now() - last > 700) { restart(); ui.checking(HINTS[l.state] ?: LOOK, 0.0, l.box, p) }
                continue
            }
            last = now()
            if (watch == null) { if (!l.straight) { ui.checking(LOOK, 0.0, l.box, p); continue }; watch = Real.Watch(now) }
            val w = watch!!
            w.add(l.real, l.paper, l.screen, l.turn, l.nod, l.points, l.open)
            val readings = w.readings()
            if (reader.free && (if (seen.isEmpty()) l.straight else l.clear)) { val cut = vision.portrait(p, l); reader.ask { Read(w, vision.whose(cut), l.straight, readings) } }
            if (things.free) { val c = copy?.takeIf { it.width == p.width && it.height == p.height } ?: Picture(p.width, p.height).also { copy = it }; p.copyTo(c); val box = l.box!!; things.ask { w.device(Real.holder(vision.things(c), box)) } } else things.answer()

            fun result(verdict: String, r: Real.Readings) = Person(verdict, r, (shots.ifEmpty { seen }).takeIf { it.isNotEmpty() }?.let(Vision::mean))
            val v = Real.decide(readings, level)
            if (v.says == Real.Says.FAKE) return result(v.reason!!, readings)
            upTo?.let { u -> val all = Real.Readings(u.n, u.real, u.paper, u.screen, readings.device, u.move, u.seconds, u.lids, u.turn, u.size); if (Real.decide(all, level).says == Real.Says.REAL) return result("real", all) }
            if (readings.seconds > PATIENCE) return result("unsure", readings)
            ui.checking(if (!l.straight) LOOK else if (readings.seconds > 5) LONGER else CHECKING, minOf(0.95, readings.n / 24.0 + minOf(1.0, readings.move) / 3 + minOf(1.0, seen.size / WANT.toDouble()) / 3), l.box, p)
        }
        return null
    }

    private fun onePerson() {
        if (ui.busy) return sleep(200)
        if (store["host"] == null) return connect()
        val picture = eye.next() ?: return
        val face = vision.faces(picture).firstOrNull()?.box; val part = if (face == null) 0f else face.width / picture.width
        if (part < 0.08f) { ui.waiting(closer = part > 0.05f); return sleep(120) }
        if (now() - failedAt > 60_000) fails = 0
        if (fails >= 4) { for (s in 20 downTo 1) { ui.sorry("Try again in $s seconds", "Too many scans that were not a real face.", sound = s == 20); sleep(1000) }; fails = 0 }

        val s = store.rules(); var there = now()
        val p = person(if (fails >= 2 && s.level == "normal") "strict" else s.level) { if (it.state != Look.State.NONE && it.state != Look.State.FAR) there = now(); ui.busy || now() - there > 1500 } ?: return
        val who = p.numbers?.let { store.match(it, s) }
        if (p.verdict != "real") {
            store.refused(who?.id, p.verdict, p.readings)
            val (title, detail) = SORRY.getValue(p.verdict); ui.sorry(title, detail)
            // Only someone who comes back for another go counts towards the pause, not a poster on the wall.
            if (untilGone(p.numbers, 2500, if (p.verdict == "unsure") 2500 else 12_000) && p.verdict != "unsure") { fails++; failedAt = now() }
            return
        }
        if (who == null) { ui.sorry("Face not recognised", "Not registered yet? Ask at the reception."); untilGone(p.numbers, 2500, 6000); return }
        fails = 0
        if (store.mark(who.id, who.distance, p.readings)) onMark()
        ui.marked(who.name)
        untilGone(p.numbers, 2500, Long.MAX_VALUE)
    }

    /** Before anything else the tablet has to know its computer. The camera reads the code that Admin shows there. */
    private fun connect() {
        val code = store["code"]; val picture = eye.next()
        when {
            code == null -> ui.connect("Connect this tablet", "On your computer, open Admin, then Tablet, and choose Show the code. Hold it in front of this camera.")
            now() - asked < 8000 -> ui.connect("Connecting", "")
            Link.parse(code)?.online == true -> ui.connect("No connection to the internet", "Connect this tablet to a Wi-Fi with internet, or hold a new code in front of this camera.")
            else -> ui.connect("The computer does not answer", "Connect both to the same Wi-Fi, or hold a new code in front of this camera.")
        }
        val text = picture?.code()
        if (text != null && text != code && Link.parse(text) != null) { asked = now(); ui.code(text) }
        sleep(150)
    }

    /** Waits until this person has gone or someone else has stepped in. False if they are still there after most milliseconds. */
    private fun untilGone(numbers: FloatArray?, least: Long, most: Long): Boolean {
        val from = now(); var there = from; val me = Any(); var told = false
        while (running && !ui.busy) {
            val p = eye.next() ?: return true; val l = vision.look(p); val t = now()
            val other = reader.answer()?.takeIf { it.from === me && numbers != null }?.let { it.straight && Vision.distance(it.numbers, numbers!!) > SAME } ?: false
            if (t - from > least && (other || t - there > 1200)) return true
            if (t - from >= most) return false
            if (!told && t - from > 5000) { told = true; ui.waiting(closer = false) }
            if (l.state == Look.State.FACE) { there = t; if (reader.free && l.straight) { val cut = vision.portrait(p, l); reader.ask { Read(me, vision.whose(cut), true, null) } } }
            sleep(if (told) 400 else 80)
        }
        return true
    }

    private companion object {
        /** Looks closer than this show the same person, see public/face.js. A turned face gets a little more. */
        const val SAME = 1.1; const val TURNED = 1.2
        /** This many looks have to show the same person, the deciding one included. */
        const val WANT = 3
        const val PATIENCE = 25.0
        const val LOOK = "Look at the tablet"; const val CHECKING = "One moment"; const val LONGER = "Move and blink as usual"
        val HINTS = mapOf(Look.State.MANY to "One person at a time", Look.State.FAR to "Come closer", Look.State.DARK to "Too dark to see your face")
        val SORRY = mapOf("photo" to ("That is a photo" to "Come to the tablet yourself."), "screen" to ("That is a screen" to "Come to the tablet yourself."), "unsure" to ("Could not confirm a real face" to "Stand in good light and look at the tablet."))
    }
}
