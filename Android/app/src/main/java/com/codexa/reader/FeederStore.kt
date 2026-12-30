package com.codexa.reader

import android.content.Context
import android.util.AtomicFile
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

/**
 * What the Feeder keeps on this phone outside the web page: per account, the shared folder and
 * the name of this installation's file in it; and the list Ortix Launcher may read. Kept in
 * noBackupFilesDir: a restored copy of the app must not write over the original one's file.
 */
class FeederStore(context: Context) {
    private val folders = AtomicFile(File(context.noBackupFilesDir, "feeder-folders.json"))
    private val launcher = AtomicFile(File(context.noBackupFilesDir, "feeder-launcher.json"))
    /** The small pictures of the listed articles, one file per article. */
    private val pictures = File(context.noBackupFilesDir, "feeder-pictures")

    /** A folder path, a document tree address, or "". */
    fun folder(account: String): String = entry(account).optString("folder")

    fun setFolder(account: String, folder: String) = update(account) { put("folder", folder) }

    /** Ortix's folder is proposed once; after that it is in the folder section. */
    fun offered(account: String): Boolean = entry(account).optBoolean("offered")

    fun setOffered(account: String) = update(account) { put("offered", true) }

    /** Random: the shared folder never learns the server or the account. */
    fun fileName(account: String): String {
        val id = entry(account).optString("id").ifEmpty {
            UUID.randomUUID().toString().also { new -> update(account) { put("id", new) } }
        }
        return "ortix-feeder-$id.json"
    }

    private fun entry(account: String): JSONObject = read(folders).optJSONObject(account) ?: JSONObject()

    @Synchronized
    private fun update(account: String, change: JSONObject.() -> Unit) {
        val all = read(folders)
        all.put(account, (all.optJSONObject(account) ?: JSONObject()).apply(change))
        write(folders, all)
    }

    /**
     * Copies only the expected fields of what the page sent, within limits. Returns the articles
     * that have a picture the page still has to send.
     */
    @Synchronized
    fun publish(account: String, list: JSONObject): List<Long> {
        // Article numbers repeat between accounts and servers: never show another one's picture.
        if (published().optString("account") != account) pictures.deleteRecursively()
        val clean = JSONObject().put("enabled", list.optBoolean("enabled")).put("account", account)
        val groups = JSONArray()
        val articles = JSONArray()
        val withPicture = mutableListOf<Long>()
        if (list.optBoolean("enabled")) {
            val sentGroups = list.optJSONArray("groups") ?: JSONArray()
            for (i in 0 until minOf(sentGroups.length(), MAX_GROUPS)) {
                sentGroups.optJSONArray(i)?.let { groups.put(group(it)) }
            }
            val sent = list.optJSONArray("articles") ?: JSONArray()
            for (i in 0 until minOf(sent.length(), MAX_ARTICLES)) {
                val a = sent.optJSONObject(i) ?: continue
                val id = a.optLong("id")
                if (id <= 0) continue
                if (a.optBoolean("image")) withPicture.add(id)
                articles.put(
                    JSONObject()
                        .put("id", id)
                        .put("title", a.optString("title").take(300))
                        .put("group", group(a.optJSONArray("group") ?: JSONArray()))
                        .put("read", a.optBoolean("read"))
                        .put("saved", a.optBoolean("saved"))
                        .put("published", a.optLong("published"))
                        .put("site", a.optString("site").take(120))
                        .put("preview", a.optString("preview").take(200))
                )
            }
        }
        write(launcher, clean.put("groups", groups).put("articles", articles))
        val keep = withPicture.map { "$it.jpg" }.toSet()
        pictures.listFiles()?.filter { it.name !in keep }?.forEach { it.delete() }
        return withPicture.filter { !File(pictures, "$it.jpg").isFile }
    }

    /** Only a small JPEG, and only for an article of the list. */
    @Synchronized
    fun setPicture(account: String, id: Long, base64: String) {
        val list = published()
        if (list.optString("account") != account || base64.length > MAX_PICTURE / 3 * 4 + 4) return
        val articles = list.optJSONArray("articles") ?: return
        if ((0 until articles.length()).none { articles.getJSONObject(it).optLong("id") == id }) return
        val bytes = try {
            Base64.decode(base64, Base64.DEFAULT)
        } catch (e: IllegalArgumentException) {
            return
        }
        if (bytes.size < 4 || bytes.size > MAX_PICTURE || bytes[0] != 0xFF.toByte() || bytes[1] != 0xD8.toByte()) return
        pictures.mkdirs()
        val part = File(pictures, "$id.part")
        part.writeBytes(bytes)
        part.renameTo(File(pictures, "$id.jpg"))
    }

    /** The picture of an article of the list, or null. */
    fun picture(id: Long): File? = File(pictures, "$id.jpg").takeIf { it.isFile }

    fun published(): JSONObject = read(launcher)

    @Synchronized
    fun clearPublished() {
        pictures.deleteRecursively()
        launcher.delete()
    }

    private fun group(path: JSONArray): JSONArray {
        val clean = JSONArray()
        for (i in 0 until minOf(path.length(), 12)) clean.put(path.optString(i).take(200))
        return clean
    }

    private fun read(file: AtomicFile): JSONObject = try {
        JSONObject(String(file.readFully(), Charsets.UTF_8))
    } catch (e: Exception) {
        JSONObject()
    }

    private fun write(file: AtomicFile, value: JSONObject) {
        val out = file.startWrite()
        try {
            out.write(value.toString().toByteArray(Charsets.UTF_8))
            file.finishWrite(out)
        } catch (e: Exception) {
            file.failWrite(out)
            throw e
        }
    }

    private companion object {
        const val MAX_GROUPS = 500
        const val MAX_ARTICLES = 50
        /** With MAX_ARTICLES, at most 5 MB of pictures. */
        const val MAX_PICTURE = 100 * 1024
    }
}
