package com.mytinylibrary.app

/**
 * The Rust server in libmtl.so (rust-server/src/android.rs). Every call answers a JSON string and
 * never throws; a null return means the JNI layer could not build the string.
 *  - [start]: `{"port":…,"code":"…"}` or `{"error":"…"}`. Blocks until the port is open: never call
 *    it on the main thread. A second call keeps the first server (and its folders) and gives a
 *    fresh code. Release builds abort the process on a Rust panic.
 *  - [newLaunchCode]: a fresh one-time code, "" before [start].
 *  - [importFile] / [importText]: `{"path":"…"}` (library-relative) or `{"error":"…"}`.
 */
object NativeServer {
    init {
        System.loadLibrary("mtl")
    }

    @JvmStatic
    external fun start(dataDir: String, notesDir: String, notesFallback: Boolean): String?

    @JvmStatic
    external fun newLaunchCode(): String?

    @JvmStatic
    external fun importFile(srcPath: String, wantedName: String): String?

    @JvmStatic
    external fun importText(title: String, text: String): String?
}
