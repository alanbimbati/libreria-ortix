package com.codexa.reader

import android.content.Context
import android.util.Log
import java.io.File

/**
 * Puts offline start back after the phone lost power.
 *
 * The WebView keeps its service worker registrations in a LevelDB folder. A sudden power-off can
 * leave a stretch of zeros in the middle of its log; the WebView keeps appending after it, and at
 * every start everything written after the hole is lost again. The registration then never
 * survives a restart and the app does not open without network, until the app data is cleared.
 *
 * Deleting the registration database and the script cache makes the WebView register the service
 * worker again at the next start with network, this time for good. Downloaded books and the
 * cached pages live in CacheStorage, next to them, and are not touched.
 *
 * Must run before the first WebView of the process exists.
 */
object ServiceWorkerRepair {
    private const val TAG = "ServiceWorkerRepair"
    private const val BLOCK = 32768
    private const val HEADER = 7
    private const val MAX_LOG = 8L * 1024 * 1024
    private var done = false

    fun runOnce(context: Context) {
        if (done) return
        done = true
        try {
            val folder = File(context.getDir("webview", Context.MODE_PRIVATE), "Default/Service Worker")
            val database = File(folder, "Database")
            val logs = database.listFiles { f -> f.name.endsWith(".log") } ?: return
            if (logs.none { it.length() in 1..MAX_LOG && damaged(it.readBytes()) }) return
            val gone = database.deleteRecursively() and File(folder, "ScriptCache").deleteRecursively()
            Log.w(TAG, "registration log damaged, registrations reset: $gone")
        } catch (e: Exception) {
            Log.w(TAG, "check failed", e)
        }
    }

    /**
     * True when the log holds a record LevelDB cannot read. The WebView reuses the log and appends
     * after it, and LevelDB skips the rest of that 32 KB block at every start: what is there is lost.
     */
    fun damaged(log: ByteArray): Boolean {
        var at = 0
        while (at + HEADER <= log.size) {
            val left = BLOCK - at % BLOCK
            if (left < HEADER) { at += left; continue }   // a block ends with padding
            val length = (log[at + 4].toInt() and 0xff) or ((log[at + 5].toInt() and 0xff) shl 8)
            val type = log[at + 6].toInt() and 0xff
            val end = at + HEADER + length
            if (type !in 1..4 || length > left - HEADER || end > log.size ||
                unmask(int(log, at)) != crc32c(log, at + 6, end)
            ) return true
            at = end
        }
        return false
    }

    private fun int(b: ByteArray, at: Int) =
        (b[at].toInt() and 0xff) or ((b[at + 1].toInt() and 0xff) shl 8) or
            ((b[at + 2].toInt() and 0xff) shl 16) or ((b[at + 3].toInt() and 0xff) shl 24)

    private fun unmask(masked: Int): Int {
        val rot = masked - 0xa282ead8.toInt()
        return (rot ushr 17) or (rot shl 15)
    }

    private val table = IntArray(256) { n ->
        var c = n
        repeat(8) { c = if (c and 1 != 0) (c ushr 1) xor 0x82F63B78.toInt() else c ushr 1 }
        c
    }

    private fun crc32c(b: ByteArray, from: Int, to: Int): Int {
        var c = -1
        for (i in from until to) c = table[(c xor b[i].toInt()) and 0xff] xor (c ushr 8)
        return c.inv()
    }
}
