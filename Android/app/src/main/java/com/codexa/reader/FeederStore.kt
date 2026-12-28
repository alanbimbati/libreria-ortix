package com.codexa.reader

import android.content.Context
import android.util.AtomicFile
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

    /** A folder path, a document tree address, or "". */
    fun folder(account: String): String = entry(account).optString("folder")

    fun setFolder(account: String, folder: String) = update(account) { put("folder", folder) }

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

    /** Copies only the expected fields of what the page sent, within limits. */
    fun publish(list: JSONObject) {
        val clean = JSONObject().put("enabled", list.optBoolean("enabled"))
        val groups = JSONArray()
        val articles = JSONArray()
        if (list.optBoolean("enabled")) {
            val sentGroups = list.optJSONArray("groups") ?: JSONArray()
            for (i in 0 until minOf(sentGroups.length(), MAX_GROUPS)) {
                sentGroups.optJSONArray(i)?.let { groups.put(group(it)) }
            }
            val sent = list.optJSONArray("articles") ?: JSONArray()
            for (i in 0 until minOf(sent.length(), MAX_ARTICLES)) {
                val a = sent.optJSONObject(i) ?: continue
                if (a.optLong("id") <= 0) continue
                articles.put(
                    JSONObject()
                        .put("id", a.optLong("id"))
                        .put("title", a.optString("title").take(300))
                        .put("group", group(a.optJSONArray("group") ?: JSONArray()))
                        .put("read", a.optBoolean("read"))
                        .put("saved", a.optBoolean("saved"))
                        .put("published", a.optLong("published"))
                )
            }
        }
        write(launcher, clean.put("groups", groups).put("articles", articles))
    }

    fun published(): JSONObject = read(launcher)

    fun clearPublished() = launcher.delete()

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
    }
}
