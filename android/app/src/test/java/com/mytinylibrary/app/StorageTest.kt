package com.mytinylibrary.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class StorageTest {
    private val ext = File("/storage/emulated/0/Android/data/com.mytinylibrary.app/files")
    private val docs = File("/storage/emulated/0/Documents")

    @Test
    fun grantedUsesDocuments() {
        assertEquals(File(docs, "MyTinyLibrary") to false, Storage.notesDir(true, ext, docs))
    }

    @Test
    fun refusedUsesTheAppFolderAndSaysSo() {
        val (dir, fallback) = Storage.notesDir(false, ext, docs)
        assertEquals(File(ext, "MyTinyLibrary"), dir)
        assertTrue(fallback)
    }

    @Test
    fun dataDirIsPrivateAndApart() {
        val files = File("/data/user/0/com.mytinylibrary.app/files")
        val data = Storage.dataDir(files)
        assertEquals(File(files, "data"), data)
        assertFalse(Storage.nests(data, File(ext, "MyTinyLibrary")))
        assertTrue(Storage.nests(data, File(data, "notes")))
        assertTrue(Storage.nests(File(data, "notes"), data))
        assertTrue(Storage.nests(data, data))
        assertFalse(Storage.nests(File("/a/data"), File("/a/data2")))
    }

    @Test
    fun prepareMakesTheFolder() {
        val tmp = Files.createTempDirectory("mtl-storage").toFile()
        try {
            val dir = File(tmp, "x/MyTinyLibrary")
            assertTrue(Storage.prepare(dir))
            assertTrue(dir.isDirectory)
            val file = File(tmp, "plain")
            file.writeText("x")
            assertFalse(Storage.prepare(file))
        } finally {
            tmp.deleteRecursively()
        }
    }

    @Test
    fun pdfPathMustStayInsideTheLibrary() {
        val tmp = Files.createTempDirectory("mtl-pdf").toFile()
        try {
            val root = File(tmp, "lib").apply { mkdirs() }
            File(root, "a").mkdirs()
            val inside = File(root, "a/b.pdf").apply { writeText("%PDF") }
            File(tmp, "secret.pdf").writeText("%PDF")
            assertEquals(inside.canonicalFile, Storage.resolvePdf(root, "a/b.pdf"))
            assertNull(Storage.resolvePdf(root, "../secret.pdf"))
            assertNull(Storage.resolvePdf(root, "a/../../secret.pdf"))
            assertNull(Storage.resolvePdf(root, "a/notes.md"))
            assertNull(Storage.resolvePdf(root, ""))
            assertNull(Storage.resolvePdf(root, "."))
            // A link inside the library that points outside it.
            val link = File(root, "out.pdf").toPath()
            try {
                Files.createSymbolicLink(link, File(tmp, "secret.pdf").toPath())
                assertNull(Storage.resolvePdf(root, "out.pdf"))
            } catch (ignored: UnsupportedOperationException) {
            } catch (ignored: java.io.IOException) {
            }
        } finally {
            tmp.deleteRecursively()
        }
    }

    @Test
    fun wantedNameKeepsKnownExtensions() {
        assertEquals("notes.md", Storage.wantedName("notes.md", "application/octet-stream"))
        assertEquals("Paper.PDF", Storage.wantedName("Paper.PDF", null))
        assertEquals("page.htm", Storage.wantedName("dir/page.htm", "text/html"))
        assertEquals("x.html", Storage.wantedName("..\\x.html", null))
    }

    @Test
    fun wantedNameAddsAnExtensionFromTheType() {
        assertEquals("1234.pdf", Storage.wantedName("1234", "application/pdf"))
        assertEquals("doc.md", Storage.wantedName("doc", "text/markdown; charset=utf-8"))
        assertEquals("doc.html", Storage.wantedName("doc", "text/html"))
        assertEquals("file.md", Storage.wantedName(null, "text/x-markdown"))
        assertEquals("photo.jpg", Storage.wantedName("photo.jpg", "image/jpeg"))
        assertFalse(Storage.hasLibraryExtension("photo.jpg"))
        assertTrue(Storage.hasLibraryExtension("a.Markdown"))
    }
}
