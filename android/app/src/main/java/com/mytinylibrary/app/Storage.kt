package com.mytinylibrary.app

import java.io.File

/** Where the notes and the app data live, and file-name rules. Pure (java.io only). */
object Storage {
    const val FOLDER = "MyTinyLibrary"

    private val LIBRARY_EXTENSIONS = setOf("md", "markdown", "html", "htm", "pdf")

    /**
     * (`Documents/MyTinyLibrary`, false) with "All files access", else the app-specific folder and
     * `true` (= fallback; the server's banner explains where the files are).
     */
    fun notesDir(allFilesGranted: Boolean, externalFilesDir: File, documentsDir: File): Pair<File, Boolean> =
        if (allFilesGranted) File(documentsDir, FOLDER) to false
        else File(externalFilesDir, FOLDER) to true

    /** App data (settings, review data, drafts, logs) in app-private storage. */
    fun dataDir(filesDir: File): File = File(filesDir, "data")

    /** True when [a] and [b] are the same folder or one is inside the other. */
    fun nests(a: File, b: File): Boolean {
        val pa = a.canonicalFile.path
        val pb = b.canonicalFile.path
        return pa == pb || pa.startsWith(pb + File.separator) || pb.startsWith(pa + File.separator)
    }

    /** Makes the folder if needed; true when it is a writable folder afterwards. */
    fun prepare(dir: File): Boolean {
        if (!dir.isDirectory) dir.mkdirs()
        return dir.isDirectory && dir.canWrite()
    }

    /**
     * The PDF that a library-relative [rel] path names, or null when it would leave [root] (after
     * resolving `..` and links) or is not a `.pdf`.
     */
    fun resolvePdf(root: File, rel: String): File? {
        if (rel.isEmpty() || '\u0000' in rel) return null
        return try {
            val base = root.canonicalFile
            val target = File(base, rel).canonicalFile
            val inside = target.path.startsWith(base.path + File.separator)
            if (inside && target.name.lowercase().endsWith(".pdf")) target else null
        } catch (ignored: java.io.IOException) {
            null
        }
    }

    fun hasLibraryExtension(name: String): Boolean =
        name.substringAfterLast('.', "").lowercase() in LIBRARY_EXTENSIONS

    /**
     * The name to ask the server for when a file arrives: the sender's display name (last path part
     * only), with an extension from the MIME type when it has none the library knows.
     */
    fun wantedName(displayName: String?, mime: String?): String {
        val base = displayName.orEmpty().substringAfterLast('/').substringAfterLast('\\').trim()
            .ifEmpty { "file" }
        if (hasLibraryExtension(base)) return base
        val ext = when (mime?.substringBefore(';')?.trim()?.lowercase()) {
            "text/markdown", "text/x-markdown" -> ".md"
            "text/html" -> ".html"
            "application/pdf" -> ".pdf"
            else -> ""
        }
        return base + ext
    }
}
