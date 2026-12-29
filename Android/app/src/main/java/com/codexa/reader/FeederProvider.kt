package com.codexa.reader

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Binder
import android.os.Bundle
import android.os.ParcelFileDescriptor
import it.ortix.centro.CentroOrtix
import org.json.JSONArray
import java.io.FileNotFoundException

/**
 * Read-only list for the panel of Ortix Launcher: what was chosen in the Feeder, and nothing
 * else. Exported because the two apps have different signatures, so every query checks that
 * the caller is Ortix Launcher signed with its own certificate.
 *
 * content://<applicationId>.feeder/v1/gruppi    -> gruppo (JSON array of names)
 * content://<applicationId>.feeder/v1/articoli  -> id, titolo, gruppo, letto, salvato, quando,
 *                                                  sito, anteprima, immagine (0/1)
 * content://<applicationId>.feeder/v1/immagine/<id>  -> small JPEG, read only
 * New columns go at the end: Ortix Launcher 0.5.0 reads the first six by position.
 * The cursor extra "attivo" says whether the person turned the list on.
 */
class FeederProvider : ContentProvider() {
    override fun onCreate() = true

    override fun query(
        uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?
    ): Cursor {
        if (!allowedCaller()) throw SecurityException("caller not allowed")
        val list = FeederStore(context!!).published()
        val cursor = when (uri.pathSegments.joinToString("/")) {
            "v1/gruppi" -> MatrixCursor(arrayOf("gruppo")).also { out ->
                val groups = list.optJSONArray("groups") ?: JSONArray()
                for (i in 0 until groups.length()) out.addRow(arrayOf(groups.getJSONArray(i).toString()))
            }
            "v1/articoli" -> MatrixCursor(COLUMNS).also { out ->
                val store = FeederStore(context!!)
                val articles = list.optJSONArray("articles") ?: JSONArray()
                for (i in 0 until articles.length()) {
                    val a = articles.getJSONObject(i)
                    out.addRow(
                        arrayOf<Any>(
                            a.getLong("id"), a.getString("title"), a.getJSONArray("group").toString(),
                            if (a.getBoolean("read")) 1 else 0, if (a.getBoolean("saved")) 1 else 0,
                            a.getLong("published"), a.optString("site"), a.optString("preview"),
                            if (store.picture(a.getLong("id")) != null) 1 else 0
                        )
                    )
                }
            }
            else -> throw IllegalArgumentException("unknown path")
        }
        cursor.extras = Bundle().apply { putBoolean("attivo", list.optBoolean("enabled")) }
        return cursor
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (!allowedCaller()) throw SecurityException("caller not allowed")
        val parts = uri.pathSegments
        val id = parts.takeIf { mode == "r" && it.size == 3 && it[0] == "v1" && it[1] == "immagine" }
            ?.get(2)?.toLongOrNull() ?: throw FileNotFoundException("unknown path")
        val file = FeederStore(context!!).picture(id) ?: throw FileNotFoundException("no picture")
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    private fun allowedCaller(): Boolean {
        val context = context ?: return false
        // callingPackage is checked by the system against the caller's user id.
        val caller = callingPackage ?: return false
        if (context.packageManager.getPackagesForUid(Binder.getCallingUid())?.contains(caller) != true) return false
        val signature = CentroOrtix.impronta(context, caller) ?: return false
        return (caller == LAUNCHER && signature == LAUNCHER_SIGNATURE) ||
                // Test builds: a debug launcher signed by whoever built this debug app.
                (BuildConfig.DEBUG && caller == "$LAUNCHER.debug" &&
                        signature == CentroOrtix.impronta(context, context.packageName))
    }

    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException()
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) =
        throw UnsupportedOperationException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) =
        throw UnsupportedOperationException()

    private companion object {
        val COLUMNS = arrayOf(
            "id", "titolo", "gruppo", "letto", "salvato", "quando", "sito", "anteprima", "immagine"
        )
        const val LAUNCHER = "it.ortix.launcher"
        /** SHA-256 of the certificate of the released Ortix Launcher, as listed by Ortix. */
        const val LAUNCHER_SIGNATURE = "9b5685b6af99f655d943714ac720b15f07964cb448b879beb269658738ee7c0e"
    }
}
