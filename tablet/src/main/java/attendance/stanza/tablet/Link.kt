package attendance.stanza.tablet

import android.util.Base64
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.net.URL
import java.security.SecureRandom
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.HttpsURLConnection

/**
 * Tells the computer who was marked and learns who is registered. Both ends hold the key from the pairing code and
 * encrypt everything with it, so nobody else on the Wi-Fi can read or change anything. The other end is tablet.js.
 * When the app runs on the internet, its address in the code starts with https://, and the same messages go there.
 */
class Link(private val store: Store, private val about: () -> JSONObject, private val onChange: () -> Unit) : Thread("link") {
    class Code(val hosts: List<String>, val port: Int, val id: ByteArray, val key: ByteArray) { val online get() = hosts[0].startsWith("https://") }

    private val bell = Object(); private var rung = false; private var searched = 0L
    @Volatile private var running = true
    /** Asks for a talk with the computer right now. */
    fun ring() = synchronized(bell) { rung = true; bell.notifyAll() }
    fun finish() { running = false; interrupt() }
    /** One more talk before this tablet leaves. It waits for the answer. */
    fun last() { try { val code = store["code"]?.let(::parse) ?: return; while (talk(code)) Unit } catch (e: Exception) { Log.i("Stanza", "left without telling: ${e.message}") } }

    override fun run() {
        while (running) try {
            var more = true; val pause = if (store["code"]?.let(::parse)?.online == true) ONLINE else EVERY
            while (more) more = try { val code = store["code"]?.let(::parse); code != null && talk(code) } catch (e: IOException) { Log.i("Stanza", "computer not reached: ${e.message}"); false } catch (e: java.security.GeneralSecurityException) { Log.w("Stanza", "answer not readable", e); false } catch (e: org.json.JSONException) { Log.w("Stanza", "answer not understood", e); false }
            synchronized(bell) { if (!rung) bell.wait(pause); rung = false }
        } catch (e: InterruptedException) { return }
    }

    /** One round. True if there is more to tell. */
    private fun talk(code: Code): Boolean {
        val told = store.waiting(); val nonce = hex(ByteArray(16).also(SecureRandom()::nextBytes))
        val ask = JSONObject().put("ask", nonce).put("list", store["list"] ?: "").put("told", JSONArray(told.map { it.second })).put("about", about()).toString().toByteArray()
        val (host, answer) = reach(code, ask)
        if (answer.getString("ask") != nonce) throw IOException("an old answer") // someone may have recorded it earlier
        if (answer.optBoolean("removed")) { store.forget(); onChange(); return false }
        val news = store["host"] == null || answer.has("students")
        store["host"] = host; store["company"] = answer.optString("company")
        store.take(answer, told.map { it.first })
        if (news) onChange()
        return told.size >= 100
    }

    private fun reach(code: Code, ask: ByteArray): Pair<String, JSONObject> {
        var problem = IOException("no address")
        for (host in (listOfNotNull(store["host"]) + code.hosts).distinct()) try { return host to exchange(host, code, ask) } catch (e: IOException) { problem = e }
        // The computer may have a new address. Look for it on this network, but not all the time.
        if (code.online || System.nanoTime() - searched < 60_000_000_000 && searched != 0L) throw problem
        searched = System.nanoTime()
        for (host in neighbours(code.port)) try { return host to exchange(host, code, ask) } catch (e: Exception) { problem = e as? IOException ?: IOException(e) }
        throw problem
    }

    /** The devices on this network that answer on our port. */
    private fun neighbours(port: Int): List<String> {
        val own = NetworkInterface.getNetworkInterfaces().toList().filter { it.isUp && !it.isLoopback }.flatMap { it.inetAddresses.toList() }.filterIsInstance<Inet4Address>().map { it.hostAddress!! }
        val pool = Executors.newFixedThreadPool(32)
        try {
            return pool.invokeAll(own.flatMap { a -> (1..254).map { "${a.substringBeforeLast('.')}.$it" } - a }.distinct().map { host -> Callable { host.takeIf { runCatching { Socket().use { it.connect(InetSocketAddress(host, port), 400) } }.isSuccess } } }).mapNotNull { it.get() }
        } finally { pool.shutdown() }
    }

    /** Both ways: the length, 12 random bytes and the encrypted text. The way there starts with the tablet's id. */
    private fun exchange(host: String, code: Code, ask: ByteArray): JSONObject {
        val key = SecretKeySpec(code.key, "AES"); val start = ByteArray(12).also(SecureRandom()::nextBytes)
        fun cipher(mode: Int, iv: ByteArray, way: String) = Cipher.getInstance("AES/GCM/NoPadding").apply { init(mode, key, GCMParameterSpec(128, iv)); updateAAD(code.id); updateAAD(way.toByteArray()) }
        val sealed = cipher(Cipher.ENCRYPT_MODE, start, "ask").doFinal(ask)
        val question = ByteArrayOutputStream().also { DataOutputStream(it).apply { write(code.id); writeInt(12 + sealed.size); write(start); write(sealed) } }.toByteArray()
        val answer = if (code.online) online(host, question) else nearby(host, code.port, question)
        return JSONObject(String(cipher(Cipher.DECRYPT_MODE, answer.copyOf(12), "answer").doFinal(answer, 12, answer.size - 12)))
    }
    private fun nearby(host: String, port: Int, question: ByteArray) = Socket().use { it.connect(InetSocketAddress(host, port), 3000); it.soTimeout = 15_000; it.getOutputStream().apply { write(question); flush() }; read(it.getInputStream()) }
    private fun online(host: String, question: ByteArray): ByteArray {
        val way = URL("$host/api/tablet").openConnection() as HttpsURLConnection
        way.connectTimeout = 10_000; way.readTimeout = 30_000; way.doOutput = true; way.setFixedLengthStreamingMode(question.size); way.setRequestProperty("Content-Type", "application/octet-stream")
        try { way.outputStream.use { it.write(question) }; if (way.responseCode != 200) throw IOException("the app on the internet says ${way.responseCode}"); return way.inputStream.use(::read) } finally { way.disconnect() }
    }
    private fun read(from: InputStream): ByteArray { val data = DataInputStream(from.buffered()); val size = data.readInt(); if (size !in 28..20_000_000) throw IOException("not our computer"); return ByteArray(size).also(data::readFully) }

    companion object {
        private const val EVERY = 15_000L
        /** On the internet every contact costs a little, and a mark is told at once anyway. */
        private const val ONLINE = 60_000L
        fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }
        /** The pairing code: stanza1 <addresses> <port> <id> <key>. Null for any other text. */
        fun parse(text: String): Code? {
            val p = text.trim().split(' '); if (p.size != 5 || p[0] != "stanza1") return null
            val bytes = { s: String -> Base64.decode(s, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP) }
            return runCatching { Code(p[1].split(','), p[2].toInt(), bytes(p[3]), bytes(p[4])) }.getOrNull()?.takeIf { it.id.size == 8 && it.key.size == 32 }
        }
    }
}
