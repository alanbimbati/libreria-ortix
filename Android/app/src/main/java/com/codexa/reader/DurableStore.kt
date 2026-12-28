package com.codexa.reader

import android.content.Context
import android.util.AtomicFile
import android.webkit.WebView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.UUID

/**
 * Native copy of the offline data the server does not have yet (public/js/durevole.js).
 * The WebView writes localStorage to disk some time later, so killing the app loses the last
 * changes; each [put] here is on disk when it returns. One folder per server, one file per key.
 *
 * A JavascriptInterface is visible to every page, so callers must pass [key], which only the
 * configured server's pages receive.
 */
class DurableStore(context: Context, private val server: () -> String?) {
    private val root = File(context.noBackupFilesDir, "durevole")
    private val key = UUID.randomUUID().toString()
    private var script: ScriptHandler? = null

    private var loadedFor: String? = null
    private val entries = HashMap<String, Pair<String?, Long>>()
    private var last = 0L

    /** Hands the key to [origin]'s pages; call before loading, and again when the server changes. */
    fun attach(webView: WebView, origin: String?) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
        script?.remove()
        script = null
        if (origin == null) return
        try {
            script = WebViewCompat.addDocumentStartJavaScript(webView, "window.OrtixDurevole='$key';", setOf(origin))
        } catch (e: IllegalArgumentException) {
            // Not a usable web origin: the page keeps working with localStorage alone.
        }
    }

    /** `{"seq": highest, "entries": [{"k", "v" (null = removed), "s"}]}`, or null for a stranger. */
    @Synchronized
    fun all(caller: String): String? {
        if (!open(caller)) return null
        val list = JSONArray()
        entries.forEach { (k, e) ->
            list.put(JSONObject().put("k", k).put("v", e.first ?: JSONObject.NULL).put("s", e.second))
        }
        return JSONObject().put("seq", last).put("entries", list).toString()
    }

    /** Saves (or removes, with a null value) and returns the sequence number; 0 if not saved. */
    @Synchronized
    fun put(caller: String, name: String, value: String?): Long {
        if (!open(caller)) return 0
        val seq = last + 1
        val file = AtomicFile(File(folder(), hash(name)))
        val body = JSONObject().put("k", name).put("v", value ?: JSONObject.NULL).put("s", seq)
        return try {
            val out = file.startWrite()
            try {
                out.write(body.toString().toByteArray())
                file.finishWrite(out)
            } catch (e: Exception) {
                file.failWrite(out)
                throw e
            }
            entries[name] = value to seq
            last = seq
            seq
        } catch (e: Exception) {
            0
        }
    }

    private fun folder() = File(root, hash(loadedFor!!)).apply { mkdirs() }

    private fun open(caller: String): Boolean {
        if (caller != key) return false
        val now = server()?.trimEnd('/') ?: return false
        if (now == loadedFor) return true
        loadedFor = now
        entries.clear()
        last = 0
        folder().listFiles()?.forEach { file ->
            // AtomicFile leaves "*.new" behind when the app dies mid-write; the old file stands.
            if (file.name.contains('.')) return@forEach
            try {
                val o = JSONObject(String(AtomicFile(file).readFully()))
                val s = o.getLong("s")
                entries[o.getString("k")] = (if (o.isNull("v")) null else o.getString("v")) to s
                if (s > last) last = s
            } catch (e: Exception) {
                // An unreadable entry costs that entry only.
            }
        }
        return true
    }

    private fun hash(text: String) = MessageDigest.getInstance("SHA-256")
        .digest(text.toByteArray()).joinToString("") { "%02x".format(it) }.take(32)
}
