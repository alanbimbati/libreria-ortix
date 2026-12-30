package com.codexa.reader

import android.content.Context
import android.util.AtomicFile
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * The copy of the Feeder that [FeederScreen] shows at once, before the web page and the server:
 * what the page last had, its pictures, and the marks made on the native screen that the page
 * has not taken yet. In noBackupFilesDir, and forgotten on sign-out or when the server changes.
 */
class FeederLocal(context: Context) {
    private val copy = AtomicFile(File(context.noBackupFilesDir, "feeder-local.json"))
    private val queue = AtomicFile(File(context.noBackupFilesDir, "feeder-local-changes.json"))
    private val pictures = File(context.noBackupFilesDir, "feeder-local-pictures")

    /** The copy of this server's account, with the waiting marks on it, or null. */
    @Synchronized
    fun read(server: String): JSONObject? {
        val data = read(copy) ?: return null
        if (data.optString("server") != server) return null
        val items = data.optJSONArray("items") ?: return null
        val byId = (0 until items.length()).map { items.getJSONObject(it) }.associateBy { it.optLong("id") }
        val waiting = changes(data.optString("account"))
        for (i in 0 until waiting.length()) {
            val change = waiting.getJSONObject(i)
            byId[change.optLong("id")]?.put(change.optString("field"), change.optBoolean("value"))
        }
        return data
    }

    /** Stores what the page sent; returns the pictures of it that are still missing. */
    @Synchronized
    fun keep(server: String, account: String, data: JSONObject): JSONArray {
        val old = read(copy)
        // Article numbers repeat between accounts and servers: never show another one's picture.
        if (old != null && (old.optString("server") != server || old.optString("account") != account)) forget()
        val text = data.put("server", server).put("account", account).toString()
        if (text.length <= MAX_COPY) write(copy, text)
        val wanted = data.optJSONArray("pictures") ?: JSONArray()
        val names = mutableSetOf<String>()
        val missing = JSONArray()
        for (i in 0 until minOf(wanted.length(), MAX_PICTURES)) {
            val pair = wanted.optJSONArray(i) ?: continue
            val name = name(pair.optLong(0), pair.optInt(1))
            names.add(name)
            if (!File(pictures, name).isFile) missing.put(pair)
        }
        pictures.listFiles()?.filter { it.name !in names }?.forEach { it.delete() }
        return missing
    }

    /** Only a JPEG within the size limit. */
    fun setPicture(id: Long, n: Int, base64: String) {
        if (id <= 0 || n !in 0..99 || base64.length > MAX_PICTURE / 3 * 4 + 4) return
        val bytes = try {
            Base64.decode(base64, Base64.DEFAULT)
        } catch (e: IllegalArgumentException) {
            return
        }
        if (bytes.size < 4 || bytes.size > MAX_PICTURE || bytes[0] != 0xFF.toByte() || bytes[1] != 0xD8.toByte()) return
        pictures.mkdirs()
        val part = File(pictures, "${name(id, n)}.part")
        part.writeBytes(bytes)
        part.renameTo(File(pictures, name(id, n)))
    }

    fun picture(id: Long, n: Int): File? = File(pictures, name(id, n)).takeIf { it.isFile }

    /** A mark made on the native screen, until the page says it has it. */
    fun change(account: String, id: Long, field: String, value: Boolean) = change(account, listOf(id), field, value)

    @Synchronized
    fun change(account: String, ids: List<Long>, field: String, value: Boolean) {
        val all = changes(account)
        val now = System.currentTimeMillis()
        for (id in ids) {
            all.put(JSONObject().put("seq", "$now-$id-$field").put("id", id).put("field", field)
                .put("value", value).put("at", now))
        }
        write(queue, JSONObject().put("account", account).put("changes", all).toString())
    }

    @Synchronized
    fun changes(account: String): JSONArray {
        val stored = read(queue)
        return stored?.takeIf { it.optString("account") == account }?.optJSONArray("changes") ?: JSONArray()
    }

    @Synchronized
    fun taken(account: String, done: JSONArray) {
        val ids = (0 until done.length()).map { done.optString(it) }.toSet()
        val all = changes(account)
        val left = JSONArray()
        for (i in 0 until all.length()) {
            if (all.getJSONObject(i).optString("seq") !in ids) left.put(all.getJSONObject(i))
        }
        write(queue, JSONObject().put("account", account).put("changes", left).toString())
    }

    @Synchronized
    fun forget() {
        copy.delete()
        queue.delete()
        pictures.deleteRecursively()
    }

    private fun name(id: Long, n: Int) = "$id-$n.jpg"

    private fun read(file: AtomicFile): JSONObject? = try {
        JSONObject(String(file.readFully(), Charsets.UTF_8))
    } catch (e: Exception) {
        null
    }

    private fun write(file: AtomicFile, text: String) {
        val out = file.startWrite()
        try {
            out.write(text.toByteArray(Charsets.UTF_8))
            file.finishWrite(out)
        } catch (e: Exception) {
            file.failWrite(out)
            throw e
        }
    }

    private companion object {
        const val MAX_COPY = 4 * 1024 * 1024
        const val MAX_PICTURES = 120
        const val MAX_PICTURE = 200 * 1024
    }
}
