package com.mytinylibrary.app

import junit.framework.TestCase
import java.io.File
import java.nio.file.Files

/** Pure JVM logic, run on the emulator by the platform JUnit 3 runner (no extra libraries). */
class StorageTest : TestCase() {
    private val ext = File("/storage/emulated/0/Android/data/com.mytinylibrary.app/files")
    private val docs = File("/storage/emulated/0/Documents")

    fun testGrantedUsesDocuments() {
        assertEquals(File(docs, "MyTinyLibrary") to false, Storage.notesDir(true, ext, docs))
    }

    fun testRefusedUsesTheAppFolderAndSaysSo() {
        val (dir, fallback) = Storage.notesDir(false, ext, docs)
        assertEquals(File(ext, "MyTinyLibrary"), dir)
        assertTrue(fallback)
    }

    fun testDataDirIsPrivateAndApart() {
        val files = File("/data/user/0/com.mytinylibrary.app/files")
        val data = Storage.dataDir(files)
        assertEquals(File(files, "data"), data)
        assertFalse(Storage.nests(data, File(ext, "MyTinyLibrary")))
        assertTrue(Storage.nests(data, File(data, "notes")))
        assertTrue(Storage.nests(File(data, "notes"), data))
        assertTrue(Storage.nests(data, data))
        assertFalse(Storage.nests(File("/a/data"), File("/a/data2")))
    }

    fun testPrepareMakesTheFolder() {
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

    fun testPdfPathMustStayInsideTheLibrary() {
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

    // ---- moving the notes out of the app's own folder (audit A2) ----

    private fun withDirs(block: (from: File, to: File) -> Unit) {
        val tmp = Files.createTempDirectory("mtl-move").toFile()
        try {
            val from = File(tmp, "app/MyTinyLibrary").apply { mkdirs() }
            val to = File(tmp, "Documents/MyTinyLibrary").apply { mkdirs() }
            block(from, to)
        } finally {
            tmp.deleteRecursively()
        }
    }

    private fun names(dir: File): List<String> =
        dir.walkTopDown().filter { it.isFile }.map { it.relativeTo(dir).path }.sorted().toList()

    fun testMoveKeepsFoldersAndEmptiesTheOldFolder() {
        withDirs { from, to ->
            File(from, "a.md").writeText("A")
            File(from, "sub/deep").mkdirs()
            File(from, "sub/deep/b.pdf").writeBytes(byteArrayOf(1, 2, 3))
            File(from, "empty").mkdirs()
            val old = 1_700_000_000_000L
            File(from, "a.md").setLastModified(old)
            assertTrue(Storage.hasEntries(from))

            val r = Storage.moveNotes(from, to, "휴대폰 이전")

            assertEquals(Storage.MoveResult(moved = 2, renamed = 0, failed = 0), r)
            assertTrue(r.anything)
            assertEquals(listOf("a.md", "sub/deep/b.pdf"), names(to))
            assertEquals("A", File(to, "a.md").readText())
            assertEquals(old / 1000, File(to, "a.md").lastModified() / 1000)
            assertTrue(File(to, "empty").isDirectory)
            assertTrue("the old folder stays, empty", from.isDirectory)
            assertFalse(Storage.hasEntries(from))
            assertTrue("no temp files left", to.walkTopDown().none { it.name.endsWith(".mtl-move.tmp") })
        }
    }

    fun testMoveNeverOverwritesAndKeepsBoth() {
        withDirs { from, to ->
            File(from, "note.md").writeText("phone")
            File(to, "note.md").writeText("documents")
            File(to, "note (휴대폰 이전).md").writeText("an earlier different file")
            File(from, ".hidden").writeText("h1")
            File(to, ".hidden").writeText("h2")

            val r = Storage.moveNotes(from, to, "휴대폰 이전")

            assertEquals(Storage.MoveResult(moved = 2, renamed = 2, failed = 0), r)
            assertEquals("documents", File(to, "note.md").readText())
            assertEquals("an earlier different file", File(to, "note (휴대폰 이전).md").readText())
            assertEquals("phone", File(to, "note (휴대폰 이전 2).md").readText())
            assertEquals("h2", File(to, ".hidden").readText())
            assertEquals("h1", File(to, ".hidden (휴대폰 이전)").readText())
            assertFalse(Storage.hasEntries(from))
        }
    }

    fun testIdenticalCopyIsNotDuplicated() {
        withDirs { from, to ->
            File(from, "시작하기.md").writeText("welcome")
            File(to, "시작하기.md").writeText("welcome")
            // A copy left by an earlier start whose source could not be deleted.
            File(from, "x.md").writeText("mine")
            File(to, "x.md").writeText("theirs")
            File(to, "x (휴대폰 이전).md").writeText("mine")

            val r = Storage.moveNotes(from, to, "휴대폰 이전")

            assertEquals(Storage.MoveResult(moved = 0, renamed = 0, failed = 0), r)
            assertFalse("nothing to tell", r.anything)
            assertEquals(listOf("x (휴대폰 이전).md", "x.md", "시작하기.md"), names(to))
            assertFalse(Storage.hasEntries(from))
        }
    }

    fun testFolderNameTakenByAFileGetsANewName() {
        withDirs { from, to ->
            File(from, "topic").mkdirs()
            File(from, "topic/a.md").writeText("A")
            File(to, "topic").writeText("a file, not a folder")

            val r = Storage.moveNotes(from, to, "휴대폰 이전")

            assertEquals(1, r.moved)
            assertEquals("a file, not a folder", File(to, "topic").readText())
            assertEquals("A", File(to, "topic (휴대폰 이전)/a.md").readText())
        }
    }

    fun testAFileThatCannotBeCopiedStaysWhereItWas() {
        withDirs { from, to ->
            File(from, "ok.md").writeText("ok")
            val sub = File(from, "locked").apply { mkdirs() }
            File(sub, "keep.md").writeText("keep")
            // The target folder exists but cannot be written to.
            val lockedTarget = File(to, "locked").apply { mkdirs() }
            assertTrue(lockedTarget.setWritable(false, false))
            try {
                if (lockedTarget.canWrite()) return@withDirs // running as a user that ignores modes
                val r = Storage.moveNotes(from, to, "휴대폰 이전")
                assertEquals(1, r.moved)
                assertEquals(1, r.failed)
                assertTrue(r.anything)
                assertEquals("keep", File(sub, "keep.md").readText())
                assertFalse(File(from, "ok.md").exists())
            } finally {
                lockedTarget.setWritable(true, false)
            }
        }
    }

    fun testMissingOldFolderIsNothing() {
        withDirs { from, to ->
            val gone = File(from, "nope")
            assertFalse(Storage.hasEntries(gone))
            assertEquals(Storage.MoveResult(0, 0, 0), Storage.moveNotes(gone, to, "x"))
        }
    }

    fun testWantedNameKeepsKnownExtensions() {
        assertEquals("notes.md", Storage.wantedName("notes.md", "application/octet-stream"))
        assertEquals("Paper.PDF", Storage.wantedName("Paper.PDF", null))
        assertEquals("page.htm", Storage.wantedName("dir/page.htm", "text/html"))
        assertEquals("x.html", Storage.wantedName("..\\x.html", null))
    }

    fun testWantedNameAddsAnExtensionFromTheType() {
        assertEquals("1234.pdf", Storage.wantedName("1234", "application/pdf"))
        assertEquals("doc.md", Storage.wantedName("doc", "text/markdown; charset=utf-8"))
        assertEquals("doc.html", Storage.wantedName("doc", "text/html"))
        assertEquals("file.md", Storage.wantedName(null, "text/x-markdown"))
        assertEquals("photo.jpg", Storage.wantedName("photo.jpg", "image/jpeg"))
        assertFalse(Storage.hasLibraryExtension("photo.jpg"))
        assertTrue(Storage.hasLibraryExtension("a.Markdown"))
    }
}
