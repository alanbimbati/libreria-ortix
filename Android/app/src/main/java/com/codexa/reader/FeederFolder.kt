package com.codexa.reader

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import java.io.File
import java.io.IOException
import java.io.InputStream

/**
 * The files of the shared folder, reached by path or by document tree. Only files called
 * ortix-feeder-*.json are touched, including the conflict copies Syncthing makes of them.
 */
class FeederFolder(private val context: Context, private val location: String) {
    private val tree: Uri? = if (location.startsWith("content://")) Uri.parse(location) else null

    val name: String
        get() = tree?.let { DocumentsContract.getTreeDocumentId(it).substringAfterLast('/').substringAfterLast(':') }
            ?.ifEmpty { "Ortix" } ?: File(location).name

    /** Name and content of every readable file; too large ones are left out. */
    fun read(): List<Pair<String, String>> {
        val files: List<Pair<String, () -> InputStream?>> = if (tree == null) {
            (File(location).listFiles() ?: throw IOException("folder"))
                .filter { it.isFile }.map { file -> file.name to { file.inputStream() } }
        } else {
            children().map { (name, uri) -> name to { context.contentResolver.openInputStream(uri) } }
        }
        return files.filter { NAME.matches(it.first) }.sortedBy { it.first }.take(MAX_FILES)
            .mapNotNull { (name, open) -> text(open)?.let { name to it } }
    }

    /** Writes this installation's file, only when its content changes. */
    fun write(name: String, content: String) {
        val bytes = content.toByteArray(Charsets.UTF_8)
        if (bytes.size > MAX_BYTES) throw IOException("too large")
        if (tree == null) {
            val file = File(location, name)
            if (file.isFile && file.readText() == content) return
            file.writeBytes(bytes)
            return
        }
        var uri = children().firstOrNull { it.first == name }?.second
        if (uri != null && text { context.contentResolver.openInputStream(uri!!) } == content) return
        if (uri == null) {
            val parent = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
            uri = DocumentsContract.createDocument(context.contentResolver, parent, "application/json", name)
                ?: throw IOException("create")
        }
        // "wt" truncates: without it a shorter content would keep the old tail.
        context.contentResolver.openOutputStream(uri, "wt")?.use { it.write(bytes) } ?: throw IOException("write")
    }

    private fun children(): List<Pair<String, Uri>> {
        val from = DocumentsContract.buildChildDocumentsUriUsingTree(tree!!, DocumentsContract.getTreeDocumentId(tree))
        val columns = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME
        )
        val cursor = context.contentResolver.query(from, columns, null, null, null) ?: throw IOException("folder")
        return cursor.use {
            val found = mutableListOf<Pair<String, Uri>>()
            while (it.moveToNext()) {
                found += it.getString(1).orEmpty() to DocumentsContract.buildDocumentUriUsingTree(tree!!, it.getString(0))
            }
            found
        }
    }

    /** Null if it cannot be read (for instance removed meanwhile) or is too large. */
    private fun text(open: () -> InputStream?): String? = try {
        open()?.use { input ->
            val out = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(64 * 1024)
            while (out.size() <= MAX_BYTES) {
                val n = input.read(buffer)
                if (n < 0) break
                out.write(buffer, 0, n)
            }
            if (out.size() > MAX_BYTES) null else out.toString("UTF-8")
        }
    } catch (e: IOException) {
        null
    }

    private companion object {
        val NAME = Regex("""ortix-feeder-[A-Za-z0-9._ ()-]+\.json""")
        const val MAX_FILES = 20
        const val MAX_BYTES = 2000 * 1024
    }
}
