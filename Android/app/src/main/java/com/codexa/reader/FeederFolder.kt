package com.codexa.reader

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream

/**
 * The files of the shared folder, reached by path or by document tree. Only files called
 * ortix-feeder-*.json are touched, including the conflict copies Syncthing makes of them.
 */
class FeederFolder(private val context: Context, private val location: String) {
    private val tree: Uri? = if (location.startsWith("content://")) Uri.parse(location) else null

    val name: String
        get() = tree?.let { shownName(it) } ?: File(location).name

    /** Ortix's document ids carry no folder name, so ask for it. */
    private fun shownName(tree: Uri): String {
        val id = DocumentsContract.getTreeDocumentId(tree)
        val asked = try {
            context.contentResolver.query(
                DocumentsContract.buildDocumentUriUsingTree(tree, id),
                arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null
            )?.use { if (it.moveToFirst()) it.getString(0) else null }
        } catch (e: Exception) {
            null
        }
        return asked?.ifEmpty { null }
            ?: id.substringAfterLast('/').substringAfterLast(':').ifEmpty { "Ortix" }
    }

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

    /**
     * Writes this installation's file, only when its content changes: first a temporary file,
     * then a rename, so nobody ever reads half of it. Syncthing never sends files called
     * ".syncthing.*.tmp".
     */
    fun write(name: String, content: String) {
        val bytes = content.toByteArray(Charsets.UTF_8)
        if (bytes.size > MAX_BYTES) throw IOException("too large")
        val temporary = ".syncthing.$name.tmp"
        if (tree == null) {
            val file = File(location, name)
            if (file.isFile && file.readText() == content) return
            val part = File(location, temporary)
            try {
                FileOutputStream(part).use {
                    it.write(bytes)
                    it.fd.sync()
                }
                if (!part.renameTo(file)) throw IOException("rename")
            } finally {
                part.delete()
            }
            return
        }
        val found = children()
        val old = found.firstOrNull { it.first == name }?.second
        if (old != null && text { context.contentResolver.openInputStream(old) } == content) return
        val resolver = context.contentResolver
        found.filter { it.first == temporary }.forEach { DocumentsContract.deleteDocument(resolver, it.second) }
        val parent = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        // This type adds no extension to the name.
        val part = DocumentsContract.createDocument(resolver, parent, "application/octet-stream", temporary)
            ?: throw IOException("create")
        resolver.openOutputStream(part, "wt")?.use { it.write(bytes) } ?: throw IOException("write")
        // A document tree cannot rename over a file: if it stops here, the next write restores it.
        if (old != null && !DocumentsContract.deleteDocument(resolver, old)) throw IOException("replace")
        DocumentsContract.renameDocument(resolver, part, name) ?: throw IOException("rename")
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
