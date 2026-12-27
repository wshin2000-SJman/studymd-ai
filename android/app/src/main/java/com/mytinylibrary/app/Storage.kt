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

    /** What [moveNotes] did: files moved (of them [renamed] under a new name), [failed] left behind. */
    data class MoveResult(val moved: Int, val renamed: Int, val failed: Int) {
        /** Worth telling the user (a copy already in the new folder is removed quietly). */
        val anything: Boolean get() = moved > 0 || failed > 0
    }

    /** True when [dir] is a folder with something in it. */
    fun hasEntries(dir: File): Boolean = dir.listFiles()?.isNotEmpty() == true

    /**
     * Moves everything in [from] into [to], keeping the folder layout (stability audit A2: the
     * notes kept in the app's own folder before "All files access" was granted). Never overwrites:
     * when a name is taken by a different file, the moved one gets " ([suffix])" (then
     * " ([suffix] 2)", …). A file whose identical copy is already there is just removed from
     * [from]. Each file is copied to a temp name, compared byte for byte, renamed into place, and
     * only then deleted from [from]; a file that fails stays in [from] for the next start.
     * Emptied folders in [from] are removed ([from] itself stays).
     */
    fun moveNotes(from: File, to: File, suffix: String): MoveResult {
        val c = IntArray(3) // moved, renamed, failed
        moveDir(from, to, suffix, c)
        return MoveResult(c[0], c[1], c[2])
    }

    private fun moveDir(from: File, to: File, suffix: String, c: IntArray) {
        val children = from.listFiles() ?: return
        for (src in children.sortedBy { it.name }) {
            if (java.nio.file.Files.isSymbolicLink(src.toPath())) {
                c[2]++ // not followed: it could point anywhere
            } else if (src.isDirectory) {
                var dst = File(to, src.name)
                if (dst.exists() && !dst.isDirectory) dst = freeName(to, src.name, suffix, keepExtension = false)
                if (!dst.isDirectory && !dst.mkdirs()) {
                    c[2] += countFiles(src)
                    continue
                }
                moveDir(src, dst, suffix, c)
                src.delete() // only when it is empty now
            } else if (src.isFile) {
                moveFile(src, to, suffix, c)
            }
        }
    }

    private fun moveFile(src: File, dir: File, suffix: String, c: IntArray) {
        val tmp = File(dir, ".${src.name}.mtl-move.tmp")
        try {
            // A copy left by an earlier start (its source could not be deleted) counts as moved.
            val existing = candidates(dir, src.name, suffix, keepExtension = true)
                .takeWhile { it.exists() }
                .firstOrNull { it.isFile && sameBytes(src, it) }
            if (existing != null) {
                src.delete()
                return
            }
            val dst = freeName(dir, src.name, suffix, keepExtension = true)
            src.inputStream().use { input ->
                java.io.FileOutputStream(tmp).use { out ->
                    input.copyTo(out, 64 * 1024)
                    out.fd.sync()
                }
            }
            if (!sameBytes(src, tmp)) throw java.io.IOException("the copy differs")
            if (dst.exists() || !tmp.renameTo(dst)) throw java.io.IOException("could not rename the copy")
            dst.setLastModified(src.lastModified())
            src.delete()
            c[0]++
            if (dst.name != src.name) c[1]++
        } catch (e: Exception) {
            tmp.delete()
            c[2]++
        }
    }

    /** The name itself, then "name (suffix).ext", "name (suffix 2).ext", … */
    private fun candidates(dir: File, name: String, suffix: String, keepExtension: Boolean): Sequence<File> {
        val dot = if (keepExtension) name.lastIndexOf('.') else -1
        val stem = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        return sequenceOf(File(dir, name)) + generateSequence(1) { it + 1 }.map { n ->
            File(dir, if (n == 1) "$stem ($suffix)$ext" else "$stem ($suffix $n)$ext")
        }
    }

    private fun freeName(dir: File, name: String, suffix: String, keepExtension: Boolean): File =
        candidates(dir, name, suffix, keepExtension).first { !it.exists() }

    private fun countFiles(dir: File): Int = dir.walkTopDown().count { it.isFile }

    private fun sameBytes(a: File, b: File): Boolean {
        if (a.length() != b.length()) return false
        val bufA = ByteArray(64 * 1024)
        val bufB = ByteArray(64 * 1024)
        return a.inputStream().use { x ->
            b.inputStream().use { y ->
                var n = fill(x, bufA)
                while (n > 0) {
                    if (n != fill(y, bufB)) return false
                    for (i in 0 until n) if (bufA[i] != bufB[i]) return false
                    n = fill(x, bufA)
                }
                fill(y, bufB) == 0
            }
        }
    }

    /** Reads until [buf] is full or the stream ends; the number of bytes read. */
    private fun fill(input: java.io.InputStream, buf: ByteArray): Int {
        var total = 0
        while (total < buf.size) {
            val n = input.read(buf, total, buf.size - total)
            if (n < 0) break
            total += n
        }
        return total
    }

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
